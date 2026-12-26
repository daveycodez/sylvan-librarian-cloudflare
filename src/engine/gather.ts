// The two-phase gather (CARD-PARTITIONING §6, plan B5): the phase-1 key-packet
// codec, the k-way bytewise merge, page selection, the pinned-generation check,
// and the orchestration that runs both phases against partition clients.
//
// The Durable Object side (search-engine-do.ts) supplies the clients — its own
// loaded store locally, siblings over RPC — and this module supplies everything
// order-sensitive, precisely because that is the part a wiring mistake would
// corrupt silently rather than fail.
//
// THE COORDINATOR NEVER INTERPRETS A KEY. Sort keys are opaque byte strings the
// engine promises are totally ordered across partitions (globally comparable —
// plan Track A4); this module compares them with memcmp and nothing else.
// Reimplementing any ordering logic in TypeScript is the drift class
// CARD-PARTITIONING §6 forbids. The engine also stamps every key with a leading
// version byte (`sort_key_version`); streams whose versions differ must never
// be merged — memcmp across encodings is meaningless — so the run refuses them
// by partition name.

import {
	apartOf,
	entryAt,
	FEW_KEY_BYTES,
	ISOLATE_KEYS,
	KEY_SAMPLES,
	type KeyBudget,
	type KeyLease,
	type KeySample,
	type KeyWindow,
	type KeyWindowAsk,
	keyBytes,
	PAST_ANY_CORPUS,
	planWindows,
	type SampledKeys,
	sampledBytes,
	wholeBytes,
} from "./deep-page";
import {
	type CarriedPage,
	type CarriedRows,
	type CarryAsk,
	type PageCut as Cut,
	carriedBytes,
	carryBudget,
	type PageCuts,
	takeCarried,
} from "./next-page";
import { decodeReply, REPLY_LZ4, type ReplyEncoding } from "./reply-lz4";
import { type EngineSearchOptions, EngineUnavailableError } from "./types";

/** One phase-1 entry: an opaque sort key and the virtual printing id owning it. */
export interface KeyEntry {
	key: Uint8Array;
	vpid: number;
}

/**
 * The packet layout this codec speaks, pinned against the Rust packer's
 * `KEY_PACKET_VERSION` by tests/engine/gather-wire-fixture.json.
 *
 * Version 1 was keys-only. Version 2 adds the inline-row section — the rows for
 * a prefix of the entries, carried in the SAME reply so the common page needs no
 * phase-2 round trip. Version 3 adds a `flags` word to the header (bit 0: the
 * query ran the widened driver), so the coordinating object learns `widened`
 * from the replies instead of binding the filter a second time on its own store
 * (`query_widens`) to echo `include_multilingual` in `next_page`. The version
 * leads the packet and a decoder refuses anything else, for the same reason the
 * merge refuses mixed `sort_key_version`s: a wire mismatch between a rolling
 * deploy's two builds has to be a loud failure, not a misread offset.
 */
export const KEY_PACKET_VERSION = 3;
/** `flags` bit 0: the query ran the multilingual (widened) driver. */
export const KEY_PACKET_FLAG_WIDENED = 1;
/**
 * `flags` bit 1: an art-less trailer follows the inline rows (see {@link ArtlessCandidate}).
 *
 * A flag on version 3, not a version 4: a packet without a candidate — every query but a
 * `unique=art` one that matches a printing with no illustration id — is byte for byte what
 * version 3 always was, so two builds either side of this change serve side by side during a
 * rolling deploy. A packet WITH one is refused by a build that predates the flag (the trailer is
 * trailing bytes to its decoder), which is the loud failure a version bump exists to produce,
 * confined to the queries whose answer changed.
 */
export const KEY_PACKET_FLAG_ARTLESS = 2;
/**
 * `flags` bit 2: a shared-artwork trailer follows the inline rows and the art-less trailer (see
 * {@link SharedCandidate}).
 *
 * A flag on version 3 for the reason the art-less one is: a packet without a candidate is byte for
 * byte what it was, so two builds serve side by side through a rolling deploy, and a packet with
 * one is refused by a build that cannot merge it — trailing bytes to its decoder — which confines
 * the loud failure to the `unique=art` queries whose answer changed.
 */
export const KEY_PACKET_FLAG_SHARED = 4;

/**
 * One partition's candidate for the ONE row every art-less printing collapses into under
 * `unique=art`.
 *
 * Scryfall answers every printing with no illustration id as a single artwork ACROSS cards
 * (`-is:illustration unique=art` is 1 row of 764 printings, measured 2026-10-09), and the store
 * is cut by oracle id, so those printings lie in every partition and no partition can choose the
 * row alone. Each partition therefore answers the query WITHOUT its art-less printings — its
 * `total` and its entries leave them out — and sends its best one beside them: the sort key it
 * would have had as a row, and a `rank` saying how good a representative it is.
 *
 * The coordinator still never interprets a key: it takes the candidate whose `rank` is bytewise
 * smallest ({@link pickArtless}), merges that one key into the streams by memcmp like any other,
 * and adds one to the total. Which printing wins, and why, is the engine's (card_engine's
 * `artless_rank_key`).
 */
export interface ArtlessCandidate {
	/** Bytewise-comparable across partitions; the smallest represents the group. */
	rank: Uint8Array;
	/** The candidate's sort key, in the same encoding as every entry's. */
	key: Uint8Array;
	vpid: number;
}

/**
 * One partition's candidate for the ONE row an artwork two cards share comes to under
 * `unique=art`.
 *
 * Scryfall answers an artwork once, whichever cards print it — a Jumpstart front card and the card
 * whose painting it borrows, an Alchemy card and its paper original, one token under two oracle
 * ids (410 artworks on 859 cards, measured 2026-10-10) — and two cards are two oracle ids, which
 * the store's cut puts in any two partitions. So a partition answers such an artwork as it answers
 * the art-less group: its `total` and its entries leave the artwork's printings out, and its best
 * one comes beside them, with the artwork's identity.
 *
 * The coordinator keeps, for each identity, the candidate whose `rank` is bytewise smallest
 * ({@link pickShared}), merges those keys into the streams by memcmp and adds one to the total for
 * each. `art` is 16 opaque bytes: equal in every partition that holds a printing of the artwork,
 * and never interpreted. A partition sends EVERY candidate it has, whatever `limit` asked for —
 * an artwork whose row lies past the page still counts, and this is where it is counted.
 */
export interface SharedCandidate extends ArtlessCandidate {
	/** The artwork's identity; candidates with equal bytes are one row. */
	art: Uint8Array;
}

/**
 * One partition's phase-1 keys, in page order, left in the bytes they arrived in: `length` entries
 * of `keylen: u16, key bytes, vpid: u32` from `start`.
 *
 * NOT AN ARRAY OF ENTRIES, and that is the point. A page at an offset past every partition's match
 * count is merged from the query's WHOLE match set — 107k printings for a broad `unique=prints`
 * query — and an object and a view per key came to 26–32MB a gather, held until phase 2 answered.
 * Four such gathers at once are more than an isolate has left beside its store: DeckGen's
 * engine-enam-p9 was reset for memory four times on 2026-12-25 while one query's deep pages were
 * being walked, every one of them coordinated by the object its filter tree hashes to. The merge
 * reads these bytes where they lie and allocates for the page alone.
 */
export class KeyStream {
	readonly view: DataView;

	constructor(
		readonly bytes: Uint8Array,
		readonly start: number,
		readonly length: number,
	) {
		this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	}

	/** `entries` framed as a packet frames them: the candidates' stream, and the tests'. */
	static of(entries: readonly KeyEntry[]): KeyStream {
		const bytes = new Uint8Array(entries.reduce((size, e) => size + entrySize(e), 0));
		writeEntries(entries, bytes, new DataView(bytes.buffer), 0);
		return new KeyStream(bytes, 0, entries.length);
	}

	/** Every entry as an object. For reading a small packet whole; the merge never does. */
	*[Symbol.iterator](): Generator<KeyEntry> {
		let at = this.start;
		for (let i = 0; i < this.length; i++) {
			const end = at + 2 + this.view.getUint16(at, true);
			yield { key: this.bytes.subarray(at + 2, end), vpid: this.view.getUint32(end, true) };
			at = end + 4;
		}
	}
}

const entrySize = (e: KeyEntry): number => 2 + e.key.byteLength + 4;

/** Frame `entries` into `out` from `at`; returns where the next byte goes. */
function writeEntries(entries: readonly KeyEntry[], out: Uint8Array, view: DataView, at: number): number {
	for (const e of entries) {
		view.setUint16(at, e.key.byteLength, true);
		out.set(e.key, at + 2);
		view.setUint32(at + 2 + e.key.byteLength, e.vpid, true);
		at += entrySize(e);
	}
	return at;
}

/** A partition's phase-1 reply, decoded. */
export interface KeyPacket {
	/** The partition's UNPAGINATED match count (total_cards sums these). */
	total: number;
	/** Its keys, still in the packet's bytes. Checked end to end when the packet was decoded. */
	entries: KeyStream;
	/**
	 * Rows for `entries[0 .. inlineRows.length)`, each still ENCODED, in whichever
	 * shape the reply that carried the packet names (`SearchKeysReply.shape`). They
	 * stay as bytes on purpose: most of them lose the cross-partition merge, and
	 * the ones that win are spliced into the page as they are — never parsed.
	 */
	inlineRows: Uint8Array[];
	/** Whether the query ran the widened (multilingual) driver; identical in every partition. */
	widened: boolean;
	/** This partition's candidate for the art-less group's row — in neither `total` nor `entries`. */
	artless?: ArtlessCandidate;
	/** Its candidates for the artworks two cards share, one an artwork — in neither, likewise. */
	shared?: SharedCandidate[];
}

/**
 * Decode the packed phase-1 reply, all LITTLE-ENDIAN:
 *
 * ```text
 * version: u32, total: u32, n: u32, inline: u32, flags: u32
 * n      of: keylen: u16, key bytes, vpid: u32
 * inline of: rowlen: u32, row bytes (row JSON or a card object — the reply says which)
 * with KEY_PACKET_FLAG_ARTLESS: ranklen: u16, rank bytes, keylen: u16, key bytes, vpid: u32
 * with KEY_PACKET_FLAG_SHARED:  count: u16, then count of
 *                               art: 16 bytes, ranklen: u16, rank bytes, keylen: u16, key bytes, vpid: u32
 * ```
 *
 * The layout mirrors the `query_keys` export in engine/wasm (plan A4), and
 * tests/engine/gather-wire-fixture.json holds real bytes off that packer that
 * both sides assert against.
 */
export function decodeKeyPacket(packed: Uint8Array): KeyPacket {
	const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
	if (packed.byteLength < 20) throw new Error(`key packet too short: ${packed.byteLength} bytes`);
	const version = view.getUint32(0, true);
	if (version !== KEY_PACKET_VERSION) {
		throw new Error(`key packet version ${version}, expected ${KEY_PACKET_VERSION}; refusing to read it`);
	}
	const total = view.getUint32(4, true);
	const n = view.getUint32(8, true);
	const inlineCount = view.getUint32(12, true);
	const flags = view.getUint32(16, true);
	const widened = (flags & KEY_PACKET_FLAG_WIDENED) !== 0;
	let at = 20;
	for (let i = 0; i < n; i++) {
		if (at + 2 > packed.byteLength) throw new Error(`key packet truncated in entry ${i} header`);
		const keylen = view.getUint16(at, true);
		at += 2;
		if (at + keylen + 4 > packed.byteLength) throw new Error(`key packet truncated in entry ${i} body`);
		at += keylen + 4;
	}
	const entries = new KeyStream(packed, 20, n);
	if (inlineCount > n) throw new Error(`key packet claims ${inlineCount} inline rows for ${n} entries`);
	const inlineRows: Uint8Array[] = [];
	for (let i = 0; i < inlineCount; i++) {
		if (at + 4 > packed.byteLength) throw new Error(`key packet truncated in inline row ${i} header`);
		const rowlen = view.getUint32(at, true);
		at += 4;
		if (at + rowlen > packed.byteLength) throw new Error(`key packet truncated in inline row ${i} body`);
		inlineRows.push(packed.subarray(at, at + rowlen));
		at += rowlen;
	}
	/** One candidate's `ranklen, rank, keylen, key, vpid`, read at the cursor. */
	const candidate = (group: string): ArtlessCandidate => {
		const bytes = (what: string): Uint8Array => {
			if (at + 2 > packed.byteLength) throw new Error(`key packet truncated in the ${group} ${what} length`);
			const len = view.getUint16(at, true);
			at += 2;
			if (at + len > packed.byteLength) throw new Error(`key packet truncated in the ${group} ${what}`);
			at += len;
			return packed.subarray(at - len, at);
		};
		const rank = bytes("rank");
		const key = bytes("key");
		if (at + 4 > packed.byteLength) throw new Error(`key packet truncated in the ${group} vpid`);
		at += 4;
		return { rank, key, vpid: view.getUint32(at - 4, true) };
	};
	const artless = (flags & KEY_PACKET_FLAG_ARTLESS) !== 0 ? candidate("art-less") : undefined;
	let shared: SharedCandidate[] | undefined;
	if ((flags & KEY_PACKET_FLAG_SHARED) !== 0) {
		if (at + 2 > packed.byteLength) throw new Error("key packet truncated in the shared-artwork count");
		const count = view.getUint16(at, true);
		at += 2;
		if (count === 0) throw new Error("key packet flags a shared-artwork trailer and counts no candidate");
		shared = [];
		for (let i = 0; i < count; i++) {
			if (at + 16 > packed.byteLength) throw new Error(`key packet truncated in shared artwork ${i}'s identity`);
			const art = packed.subarray(at, at + 16);
			at += 16;
			shared.push({ art, ...candidate(`shared artwork ${i}'s`) });
		}
	}
	if (at !== packed.byteLength) throw new Error(`key packet has ${packed.byteLength - at} trailing bytes`);
	const packet: KeyPacket = { total, entries, inlineRows, widened };
	if (artless) packet.artless = artless;
	if (shared) packet.shared = shared;
	return packet;
}

/** Encode a packet in the same layout — the test fixtures' generator, and the
 * reference for what the wasm export must emit. */
export function encodeKeyPacket(packet: {
	total: number;
	entries: KeyEntry[];
	inlineRows?: Uint8Array[];
	widened?: boolean;
	artless?: ArtlessCandidate;
	shared?: SharedCandidate[];
}): Uint8Array {
	const inlineRows = packet.inlineRows ?? [];
	const artless = packet.artless;
	const shared = packet.shared ?? [];
	const candidateSize = (c: ArtlessCandidate) => 2 + c.rank.byteLength + 2 + c.key.byteLength + 4;
	const size =
		20 +
		packet.entries.reduce((s, e) => s + entrySize(e), 0) +
		inlineRows.reduce((s, r) => s + 4 + r.byteLength, 0) +
		(artless ? candidateSize(artless) : 0) +
		(shared.length > 0 ? 2 + shared.reduce((s, c) => s + 16 + candidateSize(c), 0) : 0);
	const out = new Uint8Array(size);
	const view = new DataView(out.buffer);
	view.setUint32(0, KEY_PACKET_VERSION, true);
	view.setUint32(4, packet.total, true);
	view.setUint32(8, packet.entries.length, true);
	view.setUint32(12, inlineRows.length, true);
	view.setUint32(
		16,
		(packet.widened ? KEY_PACKET_FLAG_WIDENED : 0) |
			(artless ? KEY_PACKET_FLAG_ARTLESS : 0) |
			(shared.length > 0 ? KEY_PACKET_FLAG_SHARED : 0),
		true,
	);
	let at = writeEntries(packet.entries, out, view, 20);
	for (const row of inlineRows) {
		view.setUint32(at, row.byteLength, true);
		out.set(row, at + 4);
		at += 4 + row.byteLength;
	}
	const put = (c: ArtlessCandidate) => {
		for (const bytes of [c.rank, c.key]) {
			view.setUint16(at, bytes.byteLength, true);
			out.set(bytes, at + 2);
			at += 2 + bytes.byteLength;
		}
		view.setUint32(at, c.vpid, true);
		at += 4;
	};
	if (artless) put(artless);
	if (shared.length > 0) {
		view.setUint16(at, shared.length, true);
		at += 2;
		for (const c of shared) {
			if (c.art.byteLength !== 16) throw new Error(`a shared artwork's identity is 16 bytes, not ${c.art.byteLength}`);
			out.set(c.art, at);
			at += 16;
			put(c);
		}
	}
	return out;
}

/**
 * Decode the phase-2 reply — the `fetch_rows` export's row packet, LITTLE-ENDIAN:
 *
 * ```text
 * n: u32
 * n of: rowlen: u32, row bytes (same framing and shape as a phase-1 inline row)
 * ```
 *
 * Views into `packed`, not copies: the page joins them once (joinJsonArray) and
 * that copy is the only pass the coordinator makes over a row. Pinned against
 * the Rust packer by `rows_packed_hex` in tests/engine/gather-wire-fixture.json.
 */
export function decodeRowPacket(packed: Uint8Array): Uint8Array[] {
	const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
	if (packed.byteLength < 4) throw new Error(`row packet too short: ${packed.byteLength} bytes`);
	const n = view.getUint32(0, true);
	const rows: Uint8Array[] = [];
	let at = 4;
	for (let i = 0; i < n; i++) {
		if (at + 4 > packed.byteLength) throw new Error(`row packet truncated in row ${i} header`);
		const rowlen = view.getUint32(at, true);
		at += 4;
		if (at + rowlen > packed.byteLength) throw new Error(`row packet truncated in row ${i} body`);
		rows.push(packed.subarray(at, at + rowlen));
		at += rowlen;
	}
	if (at !== packed.byteLength) throw new Error(`row packet has ${packed.byteLength - at} trailing bytes`);
	return rows;
}

/** Encode a row packet in the same layout — the test fixtures' generator, and
 * the reference for what the wasm export must emit. */
export function encodeRowPacket(rows: readonly Uint8Array[]): Uint8Array {
	const out = new Uint8Array(4 + rows.reduce((s, r) => s + 4 + r.byteLength, 0));
	const view = new DataView(out.buffer);
	view.setUint32(0, rows.length, true);
	let at = 4;
	for (const row of rows) {
		view.setUint32(at, row.byteLength, true);
		out.set(row, at + 4);
		at += 4 + row.byteLength;
	}
	return out;
}

const OPEN_BRACKET = 0x5b;
const COMMA = 0x2c;
const CLOSE_BRACKET = 0x5d;

/**
 * `[` slot `,` slot … `]` — a JSON array assembled from already-serialized
 * elements in ONE allocation and one memcpy per element. This is the whole of
 * what the coordinator does to a page's rows: the Durable Object's CPU is a
 * function of bytes handled (~15us/KB per pass), so a page that is joined once
 * costs a quarter of one that is decoded, parsed, rebuilt and re-encoded.
 */
export function joinJsonArray(slots: readonly Uint8Array[]): Uint8Array {
	let size = 2;
	for (const slot of slots) size += slot.byteLength;
	if (slots.length > 1) size += slots.length - 1;
	const out = new Uint8Array(size);
	out[0] = OPEN_BRACKET;
	let at = 1;
	for (let i = 0; i < slots.length; i++) {
		if (i > 0) out[at++] = COMMA;
		out.set(slots[i] as Uint8Array, at);
		at += (slots[i] as Uint8Array).byteLength;
	}
	out[at] = CLOSE_BRACKET;
	return out;
}

/**
 * memcmp. Shorter-is-prefix compares LESS, matching how the engine's key
 * encoding terminates variable-length segments — but this module does not rely
 * on that detail; it only promises bytewise order.
 */
export function compareKeys(a: Uint8Array, b: Uint8Array): number {
	const n = Math.min(a.byteLength, b.byteLength);
	for (let i = 0; i < n; i++) {
		const d = (a[i] as number) - (b[i] as number);
		if (d !== 0) return d;
	}
	return a.byteLength - b.byteLength;
}

/** One row of the merged order: which partition owns it, its vpid there, and
 * its LOCAL POSITION in that partition's phase-1 stream.
 *
 * The local index is what makes the inline-row optimisation exact. A partition
 * carries rows for a PREFIX of its own stream, so "did phase 1 already send this
 * row?" is the single comparison `index < inlineRows.length` — no key matching,
 * no vpid lookup table, and nothing that could quietly pair a page slot with the
 * wrong row. */
export interface MergedRef {
	partition: number;
	vpid: number;
	index: number;
}

/** The rows `[from, to)` of the merged order: what a merge is asked to return. */
export interface MergeWindow {
	from: number;
	to: number;
}

const WHOLE: MergeWindow = { from: 0, to: Number.POSITIVE_INFINITY };

/**
 * K-way merge of per-partition key streams into the global order, returning the refs of `window`.
 *
 * Each partition's entries arrive ALREADY SORTED by the engine (its own page of
 * `offset + limit` best keys); the merge interleaves them by memcmp. A byte-equal
 * tie — which the key encoding makes unreachable for real keys, since a total
 * order over scryfall_id rides in the suffix — breaks deterministically by
 * (vpid, partition), so the differential test's synthetic streams have one
 * defined answer too.
 *
 * It walks the packets' own bytes and stops at the end of the window: an entry before it costs its
 * comparisons and nothing on the heap (see KeyStream).
 *
 * `taken`, when given, is told how many entries of each stream lie before the end of the window: where
 * the next page starts in each (next-page.ts).
 *
 * The streams with an entry left are kept sorted by their head entry, so the next row is always the
 * first of them, and its stream's next entry finds its place by binary search: about four
 * comparisons a row at twelve partitions, where scanning every head took eleven.
 */
export function mergeKeyStreams(
	streams: readonly KeyStream[],
	{ from, to }: MergeWindow = WHOLE,
	taken?: number[],
): MergedRef[] {
	/** Per stream, its head entry: the key's bounds in the stream's bytes, its vpid, its local index. */
	const keyAt = streams.map(() => 0);
	const keyEnd = streams.map(() => 0);
	const vpid = streams.map(() => 0);
	const index = streams.map(() => 0);
	const readHead = (p: number, at: number): void => {
		const { view } = streams[p] as KeyStream;
		const end = at + 2 + view.getUint16(at, true);
		keyAt[p] = at + 2;
		keyEnd[p] = end;
		vpid[p] = view.getUint32(end, true);
	};
	/** Whether stream `a`'s head comes before stream `b`'s. Total: `a !== b`. */
	const before = (a: number, b: number): boolean => {
		const aBytes = (streams[a] as KeyStream).bytes;
		const bBytes = (streams[b] as KeyStream).bytes;
		let i = keyAt[a] as number;
		let j = keyAt[b] as number;
		const aLength = (keyEnd[a] as number) - i;
		const bLength = (keyEnd[b] as number) - j;
		for (const end = i + Math.min(aLength, bLength); i < end; i++, j++) {
			const d = (aBytes[i] as number) - (bBytes[j] as number);
			if (d !== 0) return d < 0;
		}
		if (aLength !== bLength) return aLength < bLength;
		const d = (vpid[a] as number) - (vpid[b] as number);
		return d !== 0 ? d < 0 : a < b;
	};
	/** The streams with an entry left, LAST first, so that taking the next row is a pop. */
	const order: number[] = [];
	const place = (p: number): void => {
		let low = 0;
		let high = order.length;
		while (low < high) {
			const mid = (low + high) >> 1;
			if (before(p, order[mid] as number)) low = mid + 1;
			else high = mid;
		}
		// Shifted by hand: a splice returns an array of what it removed, an empty one for every key.
		for (let i = order.length; i > low; i--) order[i] = order[i - 1] as number;
		order[low] = p;
	};
	for (let p = 0; p < streams.length; p++) {
		const { length, start } = streams[p] as KeyStream;
		if (length === 0) continue;
		readHead(p, start);
		place(p);
	}
	const out: MergedRef[] = [];
	for (let rank = 0; rank < to; rank++) {
		const p = order.pop();
		if (p === undefined) break;
		const at = index[p] as number;
		if (rank >= from) out.push({ partition: p, vpid: vpid[p] as number, index: at });
		index[p] = at + 1;
		if (at + 1 === (streams[p] as KeyStream).length) continue;
		readHead(p, (keyEnd[p] as number) + 4);
		place(p);
	}
	taken?.push(...index);
	return out;
}

/**
 * A `MergedRef.index` no inline prefix reaches: the row was not in its partition's key stream, so
 * phase 1 cannot have carried it and phase 2 fetches it. The art-less group's row is the one such.
 */
export const NOT_INLINE = 0xffff_ffff;

/**
 * Which partition's candidate represents the art-less group: the bytewise smallest `rank`, the
 * lower partition on a tie (unreachable for real ranks, which end in a Scryfall id). `undefined`
 * when no partition sent one — every query but a `unique=art` one matching an art-less printing.
 */
export function pickArtless(candidates: readonly (ArtlessCandidate | undefined)[]): number | undefined {
	let best: number | undefined;
	for (let p = 0; p < candidates.length; p++) {
		const candidate = candidates[p];
		if (candidate === undefined) continue;
		if (best === undefined || compareKeys(candidate.rank, (candidates[best] as ArtlessCandidate).rank) < 0) best = p;
	}
	return best;
}

/**
 * {@link mergeKeyStreams}, with the art-less group's one row merged in by its own key.
 *
 * The streams already leave every art-less printing out, so nothing is removed: the chosen
 * candidate joins the merge as a one-entry stream of its own and comes out owned by the partition
 * that sent it, at {@link NOT_INLINE}. `artless` is 1 when there is such a row and 0 when there is
 * not, which is what the gather adds to the summed total.
 *
 * WHY THE PAGE IS STILL EXACT. Each partition sent its best `offset + limit` keys from zero, so
 * the first `offset + limit` of the merge are the query's best without the group. A candidate
 * that merges in among them is in its true place, since a row a partition did NOT send sorts
 * after everything that partition did send; one that merges in later is past the window, where
 * the order was never claimed.
 */
export function mergeWithArtless(
	streams: readonly KeyStream[],
	candidates: readonly (ArtlessCandidate | undefined)[],
): { merged: MergedRef[]; artless: 0 | 1 } {
	const owner = pickArtless(candidates);
	if (owner === undefined) return { merged: mergeKeyStreams(streams), artless: 0 };
	const { key, vpid } = candidates[owner] as ArtlessCandidate;
	const merged = mergeKeyStreams([...streams, KeyStream.of([{ key, vpid }])]);
	for (let i = 0; i < merged.length; i++) {
		if ((merged[i] as MergedRef).partition === streams.length) {
			merged[i] = { partition: owner, vpid, index: NOT_INLINE };
			break;
		}
	}
	return { merged, artless: 1 };
}

/**
 * Which candidate represents each artwork two cards share: for every identity any partition sent,
 * the bytewise smallest `rank`, the lower partition on a tie (unreachable for real ranks, which
 * end in a Scryfall id). In first-seen order, which nothing reads — each row is placed by its key.
 * Empty when no partition sent one: every query but a `unique=art` one matching such a printing.
 */
export function pickShared(
	candidates: readonly (readonly SharedCandidate[] | undefined)[],
): { partition: number; candidate: SharedCandidate }[] {
	const best = new Map<string, { partition: number; candidate: SharedCandidate }>();
	for (let p = 0; p < candidates.length; p++) {
		for (const candidate of candidates[p] ?? []) {
			// The identity as a map key: 16 bytes, one char each.
			const art = String.fromCharCode(...candidate.art);
			const held = best.get(art);
			if (held === undefined || compareKeys(candidate.rank, held.candidate.rank) < 0) {
				best.set(art, { partition: p, candidate });
			}
		}
	}
	return [...best.values()];
}

/**
 * {@link mergeKeyStreams}, with every row a `unique=art` answer keeps apart merged in by its own
 * key: the art-less group's one, and one for each artwork two cards share. `apart` is how many
 * there are, in `window` or not, which is what the gather adds to the summed total.
 *
 * The chosen candidates join the merge as ONE more stream, sorted by key — however many there are
 * (a query matching every card with extras has a few hundred), the merge stays one comparison a
 * head — and each comes out owned by the partition that sent it, at {@link NOT_INLINE}. The page
 * is exact for the reason {@link mergeWithArtless} gives, once a candidate: the streams leave
 * these printings out, so a candidate among the first `offset + limit` is in its true place and
 * one after them is past the window. `taken` is told of an answer with no such row alone.
 */
export function mergeApart(
	streams: readonly KeyStream[],
	artless: readonly (ArtlessCandidate | undefined)[],
	shared: readonly (readonly SharedCandidate[] | undefined)[],
	window: MergeWindow = WHOLE,
	taken?: number[],
): { merged: MergedRef[]; apart: number } {
	const chosen: { partition: number; candidate: ArtlessCandidate }[] = pickShared(shared);
	const owner = pickArtless(artless);
	if (owner !== undefined) chosen.push({ partition: owner, candidate: artless[owner] as ArtlessCandidate });
	if (chosen.length === 0) return { merged: mergeKeyStreams(streams, window, taken), apart: 0 };
	chosen.sort((a, b) => compareKeys(a.candidate.key, b.candidate.key) || a.partition - b.partition);
	// The extra stream's "vpid" is the candidate's place in `chosen`, so the merge's tiebreak on
	// equal keys is that order and each ref leads back to its candidate.
	const candidates = KeyStream.of(chosen.map((c, i) => ({ key: c.candidate.key, vpid: i })));
	const merged = mergeKeyStreams([...streams, candidates], window);
	for (let i = 0; i < merged.length; i++) {
		const ref = merged[i] as MergedRef;
		if (ref.partition !== streams.length) continue;
		const { partition, candidate } = chosen[ref.vpid] as (typeof chosen)[number];
		merged[i] = { partition, vpid: candidate.vpid, index: NOT_INLINE };
	}
	return { merged, apart: chosen.length };
}

/**
 * The phase-2 shopping list: the page's rows grouped by owning partition, in
 * merged order, so the splice can put each fetched row back where it belongs.
 *
 * `carried` says how many rows each partition already sent inline. A page row
 * whose local index falls inside its partition's carried prefix is NOT in the
 * shopping list — that is the whole saving — and a partition that owes nothing
 * does not appear in the map at all, so it is never called.
 */
export function owedRows(page: readonly MergedRef[], carried: readonly number[] = []): Map<number, number[]> {
	const byPartition = new Map<number, number[]>();
	for (const ref of page) {
		if (ref.index < (carried[ref.partition] ?? 0)) continue;
		const list = byPartition.get(ref.partition);
		if (list) list.push(ref.vpid);
		else byPartition.set(ref.partition, [ref.vpid]);
	}
	return byPartition;
}

/**
 * How many rows each partition should carry inline with its phase-1 keys.
 *
 * OFFSET 0 ONLY. The global page is then the global top `limit`, so each
 * partition's contribution is a PREFIX of its own stream and a prefix budget can
 * cover it. Past page 1 a partition's contribution starts at a local rank nobody
 * can predict before the merge, so the budget is zero and the deep page pays for
 * phase 2 exactly as it always did — which is also where the wasted bytes would
 * be worst, since `offset + limit` keys are already in flight.
 *
 * THE SIZE is `limit/N` — the mean contribution — plus four standard deviations
 * of slack. A partition's share of the page is Binomial(limit, 1/N): at N=9 and
 * Scryfall's 175-row page that is mean 19.4, sd 4.16, so the budget is 20 + 17
 * and the chance that ANY of the nine overflows is ~2e-4 per request. The slack
 * is DERIVED rather than a constant because the sd shrinks as N grows (as
 * sqrt(1/N)) while a flat term would not: the first version pinned 16 for N=9,
 * which over-provisioned further with every partition added — the bytes shipped
 * inline grow as N x slack, and the round trip they buy is worth the same at
 * every N. Four sigma of the actual distribution keeps the overflow guarantee
 * identical while the per-partition slack falls from 17 at N=9 to 10 at N=32.
 * Small limits stay safe for the same reason: at limit 20 the budget is 9
 * against a mean of 2.2. An overflow is not an error — it costs one phase-2
 * call for the rows past the prefix, which is the protocol this replaced.
 *
 * The measured cost of the slack is bytes: 9 x 37 rows shipped where ~175 are
 * used. Twinned in engine/builder/examples/g2.rs's `inline_row_budget` so the G2
 * differential exercises the shape production runs.
 */
export const INLINE_SLACK_SIGMAS = 4;

/** Four standard deviations of one partition's Binomial(limit, 1/N) share, rounded up. */
export function inlineSlack(limit: number, partitionCount: number): number {
	const p = 1 / partitionCount;
	return Math.ceil(INLINE_SLACK_SIGMAS * Math.sqrt(limit * p * (1 - p)));
}

export function inlineRowBudget(offset: number, limit: number, partitionCount: number): number {
	if (offset > 0 || partitionCount <= 0 || limit <= 0) return 0;
	return Math.min(limit, Math.ceil(limit / partitionCount) + inlineSlack(limit, partitionCount));
}

/** What a phase-1 reply says about its generation: the partition archive it answered from. */
export interface GenerationReply {
	partition: number;
	storeKey: string;
}

/**
 * The pinned-generation check (plan B5): every phase-1 reply must have answered
 * from the SAME build. Swaps are monotonic — prepare/commit makes the mixed
 * window sub-second, and an old generation cannot be re-asked-for once its
 * chunks are retired — so on a mismatch the gather pins to the NEWEST build (by
 * the `built_at` embedded in the chunk-family key) and re-issues phase 1 to the
 * partitions that answered from an older one.
 */
export function builtAtOfStoreKey(storeKey: string): string {
	const m = /-v\d+-(\d+)(?:-p\d+)?\.store$/.exec(storeKey);
	if (!m?.[1]) throw new Error(`phase-1 reply names an unparseable store key: ${storeKey}`);
	return m[1];
}

export function pinGeneration(replies: GenerationReply[]): { pinnedBuiltAt: string; stragglers: number[] } {
	const builtAtOf = builtAtOfStoreKey;
	// built_at is numeric (see generationsPresent, which sorts builds the same way);
	// compare as numbers so a length change in the stamp cannot reorder builds.
	let pinned = "";
	for (const r of replies) {
		const at = builtAtOf(r.storeKey);
		if (pinned === "" || Number(at) > Number(pinned)) pinned = at;
	}
	return {
		pinnedBuiltAt: pinned,
		stragglers: replies.filter((r) => builtAtOf(r.storeKey) !== pinned).map((r) => r.partition),
	};
}

// ── The run itself ─────────────────────────────────────────────────────────────

/**
 * What each row's bytes ARE on the wire: the engine row's JSON, or the Scryfall
 * card object the engine builds from it (`write_scryfall_card`, the same writer
 * the single-store `scryfall_search` runs over a whole page).
 *
 * The shape is named per request and echoed per reply, never assumed: a page of
 * card objects spliced from rows would be well-formed JSON with the wrong
 * schema, which no parser downstream would catch.
 *
 * `"columns"` is one row's values alone, JavaScript-spelled, for the columnar
 * /search page (columnar.ts's `assembleColumnar`). It is the first shape a
 * sibling on the previous build REFUSES rather than ignores — that build passes
 * the shape to its engine, which rejects a name it does not know — so a gather
 * asking for it runs its clients through `tolerateUnknownShape`.
 */
export type RowShape = "rows" | "cards" | "columns";

/** The shape a gather asks for; `baseUrl` only matters for `"cards"` (image and API URIs). */
export interface RowShaping {
	shape: RowShape;
	baseUrl: string;
	/** An encoding the asker can undo, should the partition care to use it (reply-lz4.ts). A build
	 * without it ignores the field and answers raw. */
	accept?: ReplyEncoding;
	/** Phase 1 of a deep page: answer with every `step`-th of the first `keys` keys, whatever the
	 * options' own offset and limit (deep-page.ts). A build without it ignores the field and answers
	 * those options, which ask for the one key that carries the total. */
	sample?: KeySample;
	/** Phase 1 of a deep page, its second round: answer with the keys at these ranks, whatever the
	 * options' own offset and limit. A build without it ignores the field and answers those options,
	 * which ask for one key; the reply of one that knows it says `ranked`. */
	ranks?: KeyWindowAsk;
	/** Phase 1 of a page whose predecessor this gather's object cut: send these rows beside the keys
	 * (next-page.ts). A build without it ignores the field and sends the keys alone. */
	carry?: CarryAsk;
}

export const ROWS_SHAPING: RowShaping = { shape: "rows", baseUrl: "" };

/** One partition's phase-1 answer, as the RPC carries it. */
export interface SearchKeysReply {
	/** encodeKeyPacket layout — the wasm export's bytes, forwarded opaquely — unless `encoding`
	 * names something else. Always the bytes that crossed the wire: nothing decodes them in place. */
	packed: Uint8Array;
	/** How `packed` is encoded; absent for a plain packet. Only ever what the ask's `accept` named. */
	encoding?: ReplyEncoding;
	/** The archive that answered — the pinned-generation check's input. */
	storeKey: string;
	/** Leading version byte of every key in `packed`. */
	sortKeyVersion: number;
	/**
	 * The shape of the inline rows in `packed`. ABSENT on a build predating
	 * shaping (a rolling deploy's other half): those rows are row JSON, and the
	 * gather reshapes exactly the ones the page keeps. Present and DIFFERENT from
	 * the ask is a bug in this build, and the gather refuses it.
	 */
	shape?: RowShape;
	/** Set on the answer to `RowShaping.sample`: `packed` holds this partition's keys at ranks 0,
	 * `step`, 2 `step`, ... and nothing between. */
	sampled?: { step: number };
	/** Set on the answer to `RowShaping.ranks`: `packed` holds the keys at those ranks. */
	ranked?: true;
	/** The rows `RowShaping.carry` asked for, in `shape`, beside a `packed` that is the same without
	 * them. Absent when there are none to send. */
	carried?: CarriedRows;
	/**
	 * How long THIS partition spent acquiring its store before answering, in ms — nonzero only
	 * when the call woke it. Absent from a build predating the field, which reads as 0.
	 *
	 * Carried so the gather can report a wake anywhere in the fan-out, not only its own: a
	 * sibling that woke inflates the whole page's wall time, and a coordinator that reported
	 * `acquireMs: 0` over it handed the autoscaler a multi-second "warm" latency sample.
	 */
	acquireMs?: number;
	/**
	 * Whether this partition held its store BEFORE the call acquired it. Sent only when the gather is
	 * measured (`EngineSearchOptions.measureGather`), and not the same as `acquireMs === 0`: a store
	 * reloaded from the object's own SQLite takes no I/O, so its wake reports 0 as well.
	 */
	warm?: boolean;
}

/** What a phase-1 reply takes: its keys, and the rows beside them. */
export const replyBytes = ({ packed, carried }: SearchKeysReply): number =>
	packed.byteLength + (carried?.packed.byteLength ?? 0);

/** One partition's phase-2 answer. */
export interface FetchRowsReply {
	rowsBytes: Uint8Array;
	/**
	 * Present iff `rowsBytes` is the framed row packet (decodeRowPacket) in this
	 * shape. Absent means the previous build's single JSON array of row objects.
	 */
	shape?: RowShape;
	/** What acquiring the store took and found, as in SearchKeysReply. Only a measured gather's rows say. */
	acquireMs?: number;
	warm?: boolean;
}

/**
 * What the gather needs from each partition — its own engine locally, siblings
 * over Durable Object RPC. Index in the array IS the partition number.
 */
export interface PartitionClient {
	/** `inlineRows` asks this partition to carry the rows for the first N entries
	 * of its own answer, in `shaping.shape`, so the page needs no phase-2 call for them.
	 *
	 * `sent` is told of everything sent for this ask that may outlive its answer. */
	searchKeys(
		opts: EngineSearchOptions,
		inlineRows: number,
		shaping: RowShaping,
		sent?: SentObserver,
	): Promise<SearchKeysReply>;
	/** Rows for these vpids in CALLER order, framed in `shaping.shape`. `storeKey`
	 * pins the generation: a partition that has swapped must error loudly, not
	 * answer from different rows. */
	fetchRows(vpids: number[], fields: string[], storeKey: string, shaping: RowShaping): Promise<FetchRowsReply>;
	/** Converge this partition on the manifest KV holds NOW — prefetch and swap if it differs
	 * from what it serves. The gather's remedy for a straggler that no publish told; optional
	 * only so an older sibling build without it still answers a gather. */
	refresh?(): Promise<void>;
	/** The gather is over, with its page or without: start nothing more for it, neither calls still
	 * waiting for a slot nor hedges and retries of those already out. */
	abandon?(): void;
	/** Which partition this is, and whether it is served in this object. Read by the measurements alone. */
	readonly who?: { partition: number; local: boolean };
}

/**
 * Hears of a call as it is sent, with what settles when it does. A client's own promise says when the
 * gather has its answer, which is not when nothing is out: a hedge that won leaves the call it went
 * around, and a deadline the one it gave up on (sibling-hedge.ts, remote-engine.ts withDeadline).
 * Neither can be cancelled, and each may still bring its keys.
 */
export type SentObserver = (call: Promise<unknown>) => void;

/** `call`, as it was, with `sent` told of it. */
export function tellSent<T>(call: Promise<T>, sent: SentObserver | undefined): Promise<T> {
	sent?.(call);
	return call;
}

/** The parts of a run a GatherObserver times: the deep page's probe, phase 1, the page cut, phase 2. */
export type GatherPhase = "probe" | "keys" | "page" | "rows" | "done";

/** Watches a run without taking part in it — see gather-telemetry.ts, its one implementation. */
export interface GatherObserver {
	/** The run's clients, each wrapped to note its replies as they arrive, still packed. */
	observe(clients: PartitionClient[]): PartitionClient[];
	/** `phase` begins and the one before it ends. */
	phase(phase: GatherPhase): void;
	/** The page as cut, and the inline rows each client's keys carried. */
	page(page: readonly MergedRef[], inlineRows: readonly (readonly Uint8Array[])[], locals: readonly boolean[]): void;
	/** Before `page`, for a later page that rows could have been sent ahead for (next-page.ts): whether
	 * the page before it left a cut, and what came of asking, or null when there was no asking. */
	followed?(known: boolean, carried: CarriedPage | null): void;
}

/** How long to let stragglers finish their commit before phase 1 is re-asked.
 * The prepare→commit publish makes the mixed window sub-second, so one short
 * pause covers the case this exists for. */
export const GATHER_REISSUE_BACKOFF_MS = 250;

const decoder = new TextDecoder();
const encoder = new TextEncoder();

/**
 * The shape a gather runs in, plus the one thing the gather itself cannot do
 * in bytes: re-encoding a row that arrived UNshaped from a partition still on
 * the previous build. `reshape` runs only for those rows — on a fleet that has
 * finished deploying it is never called, and tests/engine/gather-passes.test.ts
 * holds the run to that.
 */
export interface GatherShaping extends RowShaping {
	reshape: (row: Record<string, unknown>) => Uint8Array;
	/** Set on a gather that asks its siblings for LZ4 replies, and what undoes one (reply-lz4.ts). It
	 * never leaves this object: runTwoPhase asks with `accept`. */
	decodeLz4?: (frame: Uint8Array) => Uint8Array;
	/** The one build the caller can use a page from: a gather over partitions chosen by that build's
	 * index. Phase 1 answered from any other comes back as an empty page naming that build
	 * (`GatheredPage.builtAt`), with no reply decoded and no phase 2, for the caller to throw away.
	 * Read here, never sent. */
	onlyBuild?: string;
	/** Asked once by a gather that offered LZ4, when its replies are final and before one is decoded:
	 * false, and the page comes back `discarded`. For a caller that learns only from its own load
	 * whether it asked the right partitions (search-engine-do.ts `gatherPasses`): a frame it was going
	 * to throw away must not be able to fail the gather that replaces it. Read here, never sent. */
	stillWanted?: () => Promise<boolean>;
	/** Where to keep how far each page reads into its partitions, and to look for how far the page
	 * before this one did (next-page.ts). Absent, and no later page has rows sent ahead. Read here,
	 * never sent. */
	cuts?: PageCuts;
}

/** Row JSON in, row JSON out: the shaping /search's row and columnar transports run in. */
export const ROWS_GATHER: GatherShaping = {
	...ROWS_SHAPING,
	reshape: (row) => encoder.encode(JSON.stringify(row)),
};

/**
 * Whether `err` is a partition refusing `shape` as a name it does not know — the previous build,
 * whose engine answers `unknown row shape "columns": expected "rows" or "cards"` (engine/wasm
 * `parse_shape`). The message crosses the sibling RPC intact.
 */
export function isUnknownRowShape(err: unknown, shape: RowShape): boolean {
	const message = err instanceof Error ? err.message : String(err);
	return message.includes(`unknown row shape "${shape}"`);
}

/**
 * `client`, asked for `shape` — and, when it turns out to run a build that refuses the shape, asked
 * again for plain rows and answered AS THE PREVIOUS BUILD: a phase-1 reply with no `shape`, a
 * phase-2 reply as one JSON array. Those are exactly the forms `runTwoPhase` already reshapes, row
 * by kept row, so a sibling that has not taken the deploy costs the page a reshape instead of a 500.
 *
 * WHY NOT DETECT THE BUILD UP FRONT. Nothing a sibling says before it is asked tells the builds
 * apart, and every shape before `"columns"` rolled out without needing to: a build predating
 * shaping ignored the argument and answered rows, which the absent `shape` reveals. `"columns"` is
 * the first shape an older build receives and REJECTS (it hands the name to its engine), so the
 * rejection is the signal. It is paid once per sibling per gather, only while a deploy is rolling:
 * after the first refusal the wrapper asks that sibling for rows directly.
 */
export function tolerateUnknownShape(client: PartitionClient, shape: RowShape): PartitionClient {
	if (shape === "rows") return client;
	let legacy = false;
	const fallBack = (err: unknown, what: string): void => {
		if (!isUnknownRowShape(err, shape)) throw err;
		legacy = true;
		console.warn(`gather: a partition refused ${shape} rows in ${what} (${err}); asking it for rows instead`);
	};
	return {
		async searchKeys(opts, inlineRows, shaping, sent) {
			if (!legacy) {
				try {
					return await client.searchKeys(opts, inlineRows, shaping, sent);
				} catch (err) {
					fallBack(err, "searchKeys");
				}
			}
			const reply = await client.searchKeys(opts, inlineRows, ROWS_SHAPING, sent);
			return {
				// Asked for plain bytes: a reply that names an encoding is refused, not passed on unnamed.
				packed: decodeReply(reply, undefined, undefined),
				storeKey: reply.storeKey,
				sortKeyVersion: reply.sortKeyVersion,
				...(reply.acquireMs === undefined ? {} : { acquireMs: reply.acquireMs }),
			};
		},
		async fetchRows(vpids, fields, storeKey, shaping) {
			if (!legacy) {
				try {
					return await client.fetchRows(vpids, fields, storeKey, shaping);
				} catch (err) {
					fallBack(err, "fetchRows");
				}
			}
			const reply = await client.fetchRows(vpids, fields, storeKey, ROWS_SHAPING);
			// A build that frames its rows (every one that can refuse a shape) answers the row packet;
			// the previous-build form is the JSON array, which is one join away.
			return {
				rowsBytes: reply.shape === undefined ? reply.rowsBytes : joinJsonArray(decodeRowPacket(reply.rowsBytes)),
			};
		},
		...(client.refresh ? { refresh: client.refresh.bind(client) } : {}),
	};
}

/** A gathered page: the exact unpaginated total, and the page's rows as bytes in merged order. */
export interface GatheredPage {
	total: number;
	/**
	 * One serialized row per page slot, each in the shape the run asked for. Views
	 * into the replies' buffers — join them (joinJsonArray) or parse the few a
	 * route needs as values; never hand a view over RPC.
	 */
	slots: Uint8Array[];
	/** The longest store acquisition any partition reported in phase 1 (see SearchKeysReply.acquireMs). */
	acquireMs: number;
	/** Whether the query ran the widened (multilingual) driver — off the phase-1 packets, which all agree. */
	widened: boolean;
	/**
	 * The build every phase-1 reply answered from (`built_at`, pinned — see pinGeneration), or "" when
	 * no partition was asked. A gather over the partitions a names index named checks it against the
	 * index's build (search-engine-do.ts `gatherRun`).
	 */
	builtAt: string;
	/** `GatherShaping.stillWanted` said no: nothing was decoded or fetched, and this is not a page. */
	discarded?: true;
}

/** Parse the slots a route needs as VALUES — the objects path, and columnar. */
export function parseSlots(slots: readonly Uint8Array[]): Record<string, unknown>[] {
	return slots.map((slot) => JSON.parse(decoder.decode(slot)) as Record<string, unknown>);
}

/**
 * The offset from which a page is always gathered by sample (deep-page.ts): one
 * round for every partition's total and a sample of its keys, one for the keys
 * around the page. Page 58 of Scryfall's 175-row pages. A legitimate page this
 * deep pays the extra round trip, and a page past the end of a query is
 * answered from the totals alone. An earlier page is gathered by sample only
 * when the isolate's other gathers hold too many keys already (KeyBudget).
 */
export const DEEP_OFFSET_PROBE = 10_000;

/** Phase 1 is over, by failure or by its deadline: what its calls still bring is nobody's. */
class PhaseOneOverError extends Error {
	constructor() {
		super("gather: phase 1 is over");
		this.name = "PhaseOneOverError";
	}
}

/**
 * The searchKeys calls of one try at a gather's phase 1, and the room their replies take.
 *
 * A gather fails with its FIRST failed call, while the others are still out. A `Promise.all` over
 * them would then keep every reply that has come, and take in every one that does, until the last
 * has settled, for a gather that has long answered. So the replies go into arrays this can empty,
 * what arrives late is dropped, and the leases are given back when everything sent has settled
 * (SentObserver): until then its packet may still be on its way into this isolate.
 *
 * One TRY, not the whole phase: a sampled page that is declined and asked for again holds nothing of
 * the first try but what is still out.
 */
export class PhaseOneCalls {
	/** Calls issued, and what was sent for them, that have not settled. */
	private open = 0;
	private over = false;
	private readonly collected: SearchKeysReply[][] = [];
	private readonly leases: KeyLease[] = [];

	/** Somewhere to put replies that is emptied when phase 1 is over. */
	collector(): SearchKeysReply[] {
		const replies: SearchKeysReply[] = [];
		this.collected.push(replies);
		return replies;
	}

	/** One call, its reply put `at` its place in `into`. Settles when the call does, with nothing. */
	issue(call: (sent: SentObserver) => Promise<SearchKeysReply>, into: SearchKeysReply[], at: number): Promise<void> {
		if (this.over) return Promise.reject(new PhaseOneOverError());
		this.open += 1;
		return call(this.sent).then(
			(reply) => {
				if (!this.over) into[at] = reply;
				this.landed();
			},
			(err) => {
				this.landed();
				throw err;
			},
		);
	}

	/** How much of what was sent is still out. */
	get out(): number {
		return this.open;
	}

	private readonly sent: SentObserver = (call) => {
		this.open += 1;
		const landed = () => this.landed();
		call.then(landed, landed);
	};

	/** `step`, and nothing after it once phase 1 is over: its replies are gone. */
	async wait<T>(step: Promise<T>): Promise<T> {
		const value = await step;
		if (this.over) throw new PhaseOneOverError();
		return value;
	}

	charge(lease: KeyLease): void {
		this.leases.push(lease);
	}

	/** This try has its answer or never will. */
	end(): void {
		this.over = true;
		for (const replies of this.collected) replies.length = 0;
		this.giveBack();
	}

	private landed(): void {
		this.open -= 1;
		if (this.over) this.giveBack();
	}

	private giveBack(): void {
		if (this.open > 0) return;
		for (const lease of this.leases) lease.release();
		this.leases.length = 0;
	}
}

/** What every road through phase 1 is given. */
interface PhaseOne {
	clients: PartitionClient[];
	opts: EngineSearchOptions;
	shaping: GatherShaping;
	sleep: (ms: number) => Promise<void>;
	observer: GatherObserver | null;
	/** Which clients answer in this object, for the observer: a wrapped client no longer says. */
	locals: readonly boolean[];
	/** Which partition each client is. */
	partitions: readonly number[];
	calls: PhaseOneCalls;
	keyBudget: KeyBudget;
	/** Whose room it is, the same for every try (KeyBudget.admit). */
	gather: object;
}

/**
 * Room for keys that must be held to answer at all. A few are only counted. More are refused when
 * the isolate is already over its budget for another page: a 503 for one page, where going on is a
 * reset for every search the isolate is answering.
 */
function roomFor(bytes: number, { calls, keyBudget, gather }: PhaseOne): void {
	const lease = bytes <= FEW_KEY_BYTES ? keyBudget.hold(bytes) : keyBudget.admit(bytes, gather);
	if (lease === null) {
		throw new EngineUnavailableError("Too many large result pages are being gathered at once, please try again.");
	}
	calls.charge(lease);
}

/**
 * Phase 1, issued and PINNED: every partition's keys for `phase1`, all from one
 * generation. Stragglers mid-commit are asked again after a short pause;
 * stragglers no publish ever told are told to converge on KV's manifest and
 * asked once more; a fleet still mixed after that is refused.
 */
async function askKeys(
	calls: PhaseOneCalls,
	clients: PartitionClient[],
	phase1: EngineSearchOptions,
	budget: number,
	/** How to answer: the same of every partition, or (a deep page's windows) each its own. */
	shaping: RowShaping | ((index: number) => RowShaping),
	sleep: (ms: number) => Promise<void>,
): Promise<SearchKeysReply[]> {
	const shapingOf = typeof shaping === "function" ? shaping : () => shaping;
	const replies = calls.collector();
	const ask = (partitions: number[]) =>
		calls.wait(
			Promise.all(
				partitions.map((p) =>
					calls.issue(
						(sent) => (clients[p] as PartitionClient).searchKeys(phase1, budget, shapingOf(p), sent),
						replies,
						p,
					),
				),
			),
		);
	await ask(clients.map((_, p) => p));
	// Stragglers are re-asked together, as phase 1 asked them: several partitions mid-commit is
	// the common case of a publish fan-out, and asking them in turn cost a full RPC per straggler.
	const reissue = ask;
	// The rows a straggler sent ahead are of a build that is not the page's, and it may send more.
	const letGo = (partitions: number[]) => {
		for (const p of partitions) delete replies[p]?.carried;
	};

	// Pinned generation: every partition must have answered from ONE build.
	// Swaps are monotonic, so on a mismatch the newest build wins and the
	// stragglers — mid-commit for a sub-second window — are asked again once.
	let pin = pinGeneration(replies.map((r, partition) => ({ partition, storeKey: r.storeKey })));
	if (pin.stragglers.length > 0) {
		await calls.wait(sleep(GATHER_REISSUE_BACKOFF_MS));
		letGo(pin.stragglers);
		await reissue(pin.stragglers);
		pin = pinGeneration(replies.map((r, partition) => ({ partition, storeKey: r.storeKey })));
	}
	// STILL MIXED AFTER THE PAUSE: this is no longer a commit window, it is a partition that no
	// publish ever told. The deploy's native import writes a new store to KV and NOTIFIES NOBODY —
	// a cold object reconciles against KV when it loads, a WARM one keeps serving what it loaded
	// until something tells it otherwise, and under steady traffic a partition never goes cold.
	// Measured 2026-09-02 after two deploys in one evening: 6 of 10 partitions on one account and
	// 1 of 10 on the other answered from the previous build for over half an hour, and every
	// search on both was a 500 because this threw. Tell the stragglers to converge on KV's
	// manifest, once, and ask again; a fleet that will not converge even then is the bug the
	// throw below has always been for.
	if (pin.stragglers.length > 0) {
		await calls.wait(Promise.all(pin.stragglers.map((p) => (clients[p] as PartitionClient).refresh?.())));
		letGo(pin.stragglers);
		await reissue(pin.stragglers);
		pin = pinGeneration(replies.map((r, partition) => ({ partition, storeKey: r.storeKey })));
		if (pin.stragglers.length > 0) {
			throw new Error(
				`gather: partitions ${pin.stragglers.join(",")} still answer from another generation ` +
					`after re-issue and refresh (pinned built_at ${pin.pinnedBuiltAt})`,
			);
		}
	}
	return replies;
}

/** What phase 1 leaves for phase 2: the page's refs, who owes which of its rows, and nothing else. */
interface PageCut extends Omit<GatheredPage, "slots"> {
	page: MergedRef[];
	byPartition: Map<number, number[]>;
	/** Per partition: the rows its keys carried, whether they are a previous build's, and the archive
	 * they are of. */
	inlineRows: Uint8Array[][];
	legacy: boolean[];
	storeKeys: string[];
}

const NO_PAGE = {
	total: 0,
	widened: false,
	page: [] as MergedRef[],
	byPartition: new Map<number, number[]>(),
	inlineRows: [] as Uint8Array[][],
	legacy: [] as boolean[],
	storeKeys: [] as string[],
};

/**
 * What a round of phase-1 replies must agree on before a key of one is compared with a key of
 * another. Returns which of them came from a build that does not name its rows' shape.
 */
function gateReplies(replies: readonly SearchKeysReply[], asked: RowShape): boolean[] {
	// Version gate BEFORE any merge: memcmp across key encodings is meaningless.
	const version = (replies[0] as SearchKeysReply).sortKeyVersion;
	for (let p = 1; p < replies.length; p++) {
		if ((replies[p] as SearchKeysReply).sortKeyVersion !== version) {
			throw new Error(
				`gather: partition ${p} emits sort-key version ${(replies[p] as SearchKeysReply).sortKeyVersion} ` +
					`against partition 0's ${version}; refusing to merge streams from different encodings`,
			);
		}
	}

	// Shape gate, beside the version gate and for the same reason: a reply that
	// names a shape other than the one asked for is THIS build answering wrongly,
	// and splicing its rows would produce well-formed JSON with the wrong schema.
	// A reply that names NO shape is the previous build — row JSON — and is
	// reshaped below, row by kept row, so a rolling deploy degrades to the old
	// cost for a partition rather than to an error for the page.
	const legacy = replies.map((r) => r.shape === undefined);
	for (let p = 0; p < replies.length; p++) {
		const shape = (replies[p] as SearchKeysReply).shape;
		if (shape !== undefined && shape !== asked) {
			throw new Error(`gather: partition ${p} carried ${shape} rows where ${asked} was asked`);
		}
	}
	if (legacy.some(Boolean) && asked !== "rows") {
		const which = legacy.flatMap((is, p) => (is ? [p] : []));
		console.warn(
			`gather: partition(s) ${which.join(",")} answered from a build without row shaping; ` +
				`reshaping their page rows here (expected only during a rolling deploy)`,
		);
	}
	return legacy;
}

/**
 * Phase 1 and the page cut. A FUNCTION OF ITS OWN so that the replies die with it: past page 1 they
 * are megabytes of keys (up to 12MB just short of DEEP_OFFSET_PROBE) of which the page needs its own
 * refs, and as locals of runTwoPhase they lived until phase 2 had answered. Whatever is
 * returned here is held across that wait, so nothing returned may view a key packet, but for the
 * inline rows of a first page of few keys, which are the page itself.
 */
async function cutPage(
	one: PhaseOne,
	probedMs: number,
	/** Set on a page gathered whole because it is early and there is room: it may use the cut the page
	 * before it left. Any page this cuts leaves one. */
	early = false,
): Promise<PageCut> {
	const { clients, opts, shaping: gathering, sleep, observer, locals, partitions, calls } = one;
	const { decodeLz4, onlyBuild, stillWanted, cuts, ...shaping } = gathering;
	// Clamped to u32 as a safety net: `QueryOptions` deserializes `limit` as a
	// 32-bit usize on wasm32, and an offset that overflowed it was a 500 where
	// Scryfall answers 422. No real page reaches it: a deep one is probed first.
	const phase1: EngineSearchOptions = { ...opts, offset: 0, limit: Math.min(opts.offset + opts.limit, 0xffff_ffff) };
	// Phase 2 folded into phase 1 for the page-1 case: every partition carries the
	// rows for a prefix of its own keys, and a page covered by those prefixes costs
	// no second round trip at all — 1 isolate RPC + (N-1) sibling RPCs instead of up
	// to 1 + (N-1) + (N-1). The budget is a HINT: a partition that under-delivers
	// (or a build that ignores the argument) simply leaves rows for phase 2 to
	// fetch, so nothing about the answer depends on it. See inlineRowBudget.
	const budget = inlineRowBudget(opts.offset, opts.limit, clients.length);
	// Only this ask may be answered compressed: it is the one whose replies carry whole cards.
	const accept = decodeLz4 !== undefined && budget > 0 && shaping.shape === "cards" ? REPLY_LZ4 : undefined;
	const following = early && cuts !== undefined && opts.offset > 0;
	const before = following ? cuts.find(opts, partitions) : undefined;
	const carry = before && carryAsk(one, before);
	const extra: Partial<RowShaping> | undefined = accept !== undefined ? { accept } : carry && { carry };
	const asked: RowShaping =
		extra === undefined ? shaping : { shape: shaping.shape, baseUrl: shaping.baseUrl, ...extra };
	observer?.phase("keys");
	const replies = await askKeys(calls, clients, phase1, budget, asked, sleep);
	observer?.phase("page");

	const acquireMs = replies.reduce((max, r) => Math.max(max, r.acquireMs ?? 0), probedMs);

	const builtAt = pinnedBuild(replies);
	if (onlyBuild !== undefined && builtAt !== onlyBuild) {
		return { ...NO_PAGE, acquireMs, builtAt };
	}

	const legacy = gateReplies(replies, shaping.shape);

	// Asked wherever a reply may be a frame, whichever ask offered it: the keys' own or the rows' beside them.
	const framed = accept ?? carry?.accept;
	if (framed !== undefined && stillWanted !== undefined && !(await calls.wait(stillWanted()))) {
		return { ...NO_PAGE, acquireMs, builtAt, discarded: true };
	}

	// The replies are final here — one build, one key encoding, the shape asked — so a compressed one
	// is undone exactly once, into bytes of its own: `replies` keeps what crossed the wire.
	const packets = replies.map((r) => decodeKeyPacket(decodeReply(r, accept, decodeLz4)));
	// The widening decision is a pure function of the options and the bound filter, so every
	// partition answers the same; the first packet speaks for the fleet.
	const widened = packets[0]?.widened ?? false;
	// `unique=art` only, and only when the query matches a printing with no illustration id or
	// one whose artwork another card carries: one row for all the former, one for each such
	// artwork, chosen among the partitions' candidates, merged in and counted once each.
	const next = opts.offset + opts.limit;
	const taken: number[] = [];
	const { merged: window, apart } = mergeApart(
		packets.map((p) => p.entries),
		packets.map((p) => p.artless),
		packets.map((p) => p.shared),
		{ from: opts.offset, to: next },
		taken,
	);
	const total = packets.reduce((s, p) => s + p.total, 0) + apart;
	// Where the next page starts, if there is one and it will be gathered this way. Rows kept apart are
	// in no stream, so an answer that has them leaves no cut.
	if (cuts !== undefined && apart === 0 && next < total && next < DEEP_OFFSET_PROBE) {
		const multilingual = opts.includeMultilingual === true;
		cuts.keep(opts, { next, build: builtAt, multilingual, widened, partitions, taken, left: total - next });
	}
	let inlineRows = packets.map((p) => p.inlineRows);
	const prefixes = inlineRows.map((rows) => rows.length);
	const ahead = carry
		? takeCarried(
				window,
				// A build that does not name its rows' shape cannot have been asked for any.
				replies.map((r) => (r.shape === undefined ? undefined : r.carried)),
				carry.accept,
				decodeLz4,
			)
		: null;
	const isAhead = ({ partition, index }: MergedRef) => ahead?.rows[partition]?.[index] !== undefined;
	const byPartition = owedRows(ahead ? window.filter((ref) => !isAhead(ref)) : window, prefixes);
	if (following) observer?.followed?.(before !== undefined, ahead);
	observer?.page(window, inlineRows, locals);
	// Each inline row is a view of its whole packet, and lives as long as the page. A long page's keys
	// are megabytes no lease counts by then, so it keeps copies of its own rows and lets the packets go.
	if (wholeBytes(phase1.limit, clients.length) > FEW_KEY_BYTES) {
		const own = inlineRows.map((): Uint8Array[] => []);
		for (const { partition, index } of window) {
			const row = inlineRows[partition]?.[index];
			if (row !== undefined) (own[partition] as Uint8Array[])[index] = row.slice();
		}
		inlineRows = own;
	}
	if (ahead) inlineRows = inlineRows.map((rows, p) => Object.assign([...rows], ahead.rows[p]));
	const storeKeys = replies.map((r) => r.storeKey);
	return { page: window, byPartition, inlineRows, legacy, storeKeys, total, acquireMs, widened, builtAt };
}

/**
 * The rows to have sent along with the keys of the page that starts at `cut`, or undefined for none: too
 * few partitions to save a call worth having, or no room for the rows beside the isolate's keys.
 */
function carryAsk(
	{ clients, opts, shaping, locals, partitions, calls, keyBudget }: PhaseOne,
	cut: Cut,
): CarryAsk | undefined {
	const rows = carryBudget(Math.min(opts.limit, cut.left), clients.length);
	const lease = rows > 0 ? keyBudget.spare(carriedBytes(locals.filter((local) => !local).length)) : null;
	if (lease === null) return undefined;
	calls.charge(lease);
	const from: number[] = [];
	for (const [i, p] of partitions.entries()) {
		while (from.length <= p) from.push(-1);
		if (!locals[i]) from[p] = cut.taken[i] as number;
	}
	return { build: cut.build, from, rows, ...(shaping.decodeLz4 === undefined ? {} : { accept: REPLY_LZ4 }) };
}

/** What one key from each partition, or a sample of them, says of the query. */
interface Probe {
	replies: SearchKeysReply[];
	packets: KeyPacket[];
	/** Rows merged in beside the streams. In no partition's total: see ArtlessCandidate. */
	apart: number;
	/** Set when that is the whole answer: past the end, no rows asked for, or another build. */
	answer?: PageCut;
}

/** Ask every partition for its exact total, and with `sample` for a sample of its keys along with it. */
async function probe(
	one: PhaseOne,
	sample: KeySample | undefined,
	ranMs: number,
): Promise<Probe & { acquireMs: number }> {
	const { clients, opts, sleep, observer, calls } = one;
	const { decodeLz4: _d, stillWanted: _w, reshape: _r, cuts: _c, onlyBuild, ...shaping } = one.shaping;
	observer?.phase("probe");
	// The options are the plain probe's, which is what a build that knows no `sample` answers: one key
	// and the exact total. `limit: 1` rather than 0 because upstream gives `limit=0` a meaning.
	const asked: RowShaping = sample === undefined ? shaping : { ...shaping, sample };
	const replies = await askKeys(calls, clients, { ...opts, offset: 0, limit: 1 }, 0, asked, sleep);
	observer?.phase("page");
	const acquireMs = replies.reduce((max, r) => Math.max(max, r.acquireMs ?? 0), ranMs);
	const builtAt = pinnedBuild(replies);
	if (onlyBuild !== undefined && builtAt !== onlyBuild) {
		return { replies, packets: [], apart: 0, acquireMs, answer: { ...NO_PAGE, acquireMs, builtAt } };
	}
	const packets = replies.map((r) => decodeKeyPacket(decodeReply(r, undefined, undefined)));
	const apart = apartOf(packets);
	const total = packets.reduce((sum, p) => sum + p.total, 0) + apart;
	if (opts.limit > 0 && opts.offset < total) return { replies, packets, apart, acquireMs };
	const widened = packets[0]?.widened ?? false;
	return { replies, packets, apart, acquireMs, answer: { ...NO_PAGE, total, widened, acquireMs, builtAt } };
}

/**
 * Phase 1 by sample: a few of every partition's keys, then only the stretch of each that can hold the
 * page (deep-page.ts).
 *
 * The page is the same page, byte for byte, or this declines and the caller asks for every key:
 * `cut` is null when a partition does not know how to sample (a build before this one, whose answer
 * still carries its total) or, by the second round, what a window is, or when the windows are not of
 * the order the samples were taken from.
 * `moved` says that was because a new build was published between the two rounds. `whole` is then what
 * every key would take.
 */
async function cutSampledPage(
	one: PhaseOne,
	ranMs: number,
): Promise<{ cut: PageCut } | { cut: null; acquireMs: number; whole: number; moved: boolean }> {
	const { clients, opts, sleep, observer, locals, calls, keyBudget } = one;
	const { decodeLz4: _d, stillWanted: _w, reshape: _r, cuts: _c, onlyBuild: _o, ...shaping } = one.shaping;
	const reach = Math.min(opts.offset + opts.limit, 0xffff_ffff);
	calls.charge(keyBudget.hold(keyBytes(clients.length * Math.min(reach, KEY_SAMPLES))));
	const probed = await probe(one, { keys: reach, samples: KEY_SAMPLES }, ranMs);
	if (probed.answer) return { cut: probed.answer };
	const { packets, apart, replies: samples } = probed;
	const whole = keyBytes(packets.reduce((sum, p) => sum + Math.min(p.total, reach), 0));
	const declined = (acquireMs: number, moved = false) => ({ cut: null, acquireMs, whole, moved });
	const sampled = packets.map((packet, p): SampledKeys => ({ packet, step: samples[p]?.sampled?.step ?? 0 }));
	if (sampled.some((s) => s.step < 1)) return declined(probed.acquireMs);
	gateReplies(samples, shaping.shape);

	const windows = planWindows(sampled, opts.offset, opts.limit, apart);
	const asked = windows.flatMap((w, p) => (!w.whole && w.to > w.from ? [p] : []));
	const windowOf = (i: number) => windows[asked[i] as number] as KeyWindow;
	// About the page and two steps a stream, unless the page itself is large.
	roomFor(keyBytes(asked.reduce((sum, _, i) => sum + windowOf(i).to - windowOf(i).from, 0)), one);
	observer?.phase("keys");
	const replies = await askKeys(
		calls,
		asked.map((p) => clients[p] as PartitionClient),
		// The probe's options once more, for a sibling that knows no `ranks`: it answers one key.
		{ ...opts, offset: 0, limit: 1 },
		0,
		// The sample's own order: every window is cut from the first `reach` rows.
		(i) => ({ ...shaping, ranks: { from: windowOf(i).from, to: windowOf(i).to, keys: reach } }),
		sleep,
	);
	observer?.phase("page");
	const acquireMs = replies.reduce((max, r) => Math.max(max, r.acquireMs ?? 0), probed.acquireMs);
	const builtAt = pinnedBuild(samples);
	// A publish between the two rounds: ranks in one build's order say nothing about another's.
	if (replies.length > 0 && pinnedBuild(replies) !== builtAt) return declined(acquireMs, true);
	// A build before windows answered for a sibling that had sampled.
	if (replies.some((r) => r.ranked !== true)) return declined(acquireMs);
	gateReplies([samples[0] as SearchKeysReply, ...replies], shaping.shape);

	const empty = KeyStream.of([]);
	const streams = sampled.map(({ packet, step }) => (step === 1 ? packet.entries : empty));
	for (const [i, reply] of replies.entries()) {
		const p = asked[i] as number;
		const { packet, step } = sampled[p] as SampledKeys;
		const { from, to } = windowOf(i);
		const { entries, total: again } = decodeKeyPacket(decodeReply(reply, undefined, undefined));
		// Every window begins at a sampled key. A partition that sent something else is not in the order
		// it sampled.
		const [was, is] = [entryAt(packet.entries, from / step), entryAt(entries, 0)];
		if (entries.length !== to - from || again !== packet.total || !was || !is || compareKeys(was.key, is.key) !== 0) {
			console.warn(`gather: partition ${p}'s keys ${from}..${to} are not of the order it sampled; asking for them all`);
			return declined(acquireMs);
		}
		streams[p] = entries;
	}
	// What the windows left out in front, which is all of it before the page (planWindows).
	const skipped = windows.reduce((sum, w) => sum + w.from, 0);
	const { merged: page } = mergeApart(
		streams,
		packets.map((p) => p.artless),
		packets.map((p) => p.shared),
		{ from: opts.offset - skipped, to: opts.offset - skipped + opts.limit },
	);
	const inlineRows = clients.map((): Uint8Array[] => []);
	observer?.page(page, inlineRows, locals);
	return {
		cut: {
			page,
			byPartition: owedRows(page),
			inlineRows,
			legacy: clients.map(() => false),
			storeKeys: samples.map((r) => r.storeKey),
			total: packets.reduce((sum, p) => sum + p.total, 0) + apart,
			acquireMs,
			widened: packets[0]?.widened ?? false,
			builtAt,
		},
	};
}

/**
 * Phase 1, by whichever road the page's depth and the isolate's memory allow.
 *
 * An early page asks every partition for its best `offset + limit` keys FROM ZERO, never for its own
 * page at `offset`. The global rows [offset, offset+limit) are a subset of the union of the
 * per-partition rows [0, offset+limit), and of NOTHING smaller that can be named without looking: a
 * partition's own [offset, offset+limit) window can miss every row the global page wanted from it,
 * and once `offset` passes a partition's match count that partition contributes nothing at all.
 * Asking with the caller's offset made page 1 right (offset 0 is the same request) and every later
 * page silently wrong, or a 404 when the merge came back empty. The merge's window applies the
 * caller's offset ONCE, to the merged order, which is the only place it means anything.
 *
 * A deep page looks first (cutSampledPage). So does an earlier or a longer one that finds the
 * isolate's other gathers holding what memory there is for keys: it is never made to wait for them.
 * A page whose keys are few either way is asked for whole: sampling it would save nothing.
 */
async function road(trying: Trying): Promise<PageCut> {
	const { clients, opts, keyBudget } = trying.gather;
	let ranMs = 0;
	// Nothing but the total can come of these, or almost certainly will not: ask for no more.
	if (opts.limit === 0 || opts.offset >= PAST_ANY_CORPUS) {
		const { answer, acquireMs } = await trying.once((one) => probe(one, undefined, 0));
		if (answer) return answer;
		ranMs = acquireMs;
	} else if (opts.offset < DEEP_OFFSET_PROBE) {
		const reach = opts.offset + opts.limit;
		const n = clients.length;
		const lease = keyBudget.take(wholeBytes(reach, n), sampledBytes(reach, opts.limit, n));
		if (lease !== null) {
			return trying.once((one) => {
				one.calls.charge(lease);
				return cutPage(one, 0, true);
			});
		}
	}
	const sample = (ranMs: number) => trying.once((one) => cutSampledPage(one, ranMs));
	let sampled = await sample(ranMs);
	if (sampled.cut === null && sampled.moved) sampled = await sample(sampled.acquireMs);
	if (sampled.cut !== null) return sampled.cut;
	const { whole, acquireMs } = sampled;
	return trying.once((one) => {
		// Every key after all. No lease was found for them, or none was asked for: this is that asking.
		roomFor(whole, one);
		return cutPage(one, acquireMs);
	});
}

/** The tries of one gather's phase 1, one after another, each with its own calls and room. */
class Trying {
	private calls: PhaseOneCalls | null = null;
	private over = false;

	constructor(readonly gather: Omit<PhaseOne, "calls" | "gather">) {}

	/** One try. However it ends, its replies are gone when it has, and its room once its calls are. */
	async once<T>(attempt: (one: PhaseOne) => Promise<T>): Promise<T> {
		const calls = new PhaseOneCalls();
		if (this.over) calls.end();
		this.calls = calls;
		try {
			return await attempt({ ...this.gather, calls, gather: this });
		} finally {
			calls.end();
		}
	}

	/** Phase 1 is over, whatever is being tried. */
	end(): void {
		this.over = true;
		this.calls?.end();
	}
}

/** {@link road}, for as long as KeyBudget.deadlineMs, leaving nothing behind however it ends. */
async function phaseOne(gather: Trying["gather"]): Promise<PageCut> {
	const { keyBudget } = gather;
	const trying = new Trying(gather);
	const { promise: late, reject } = Promise.withResolvers<never>();
	const timer = setTimeout(
		() => reject(new Error(`gather: phase 1 was not over after ${keyBudget.deadlineMs}ms`)),
		keyBudget.deadlineMs,
	);
	try {
		return await Promise.race([road(trying), late]);
	} finally {
		clearTimeout(timer);
		trying.end();
	}
}

/**
 * Both phases, start to finish: keys from every partition on ONE pinned
 * generation, merged bytewise, cut to the page, rows fetched from their owners
 * and reassembled in merged order.
 *
 * Returns the page's rows as BYTES in the requested shape. Nothing here parses
 * a row: the card-object page is `joinJsonArray(slots)` and that is the whole
 * cost the coordinator pays per row. The one exception is a partition still on
 * a build that predates row shaping, whose rows arrive as row JSON and are
 * reshaped here — and only the rows the page kept.
 */
export async function runTwoPhase(...args: Parameters<typeof bothPhases>): Promise<GatheredPage> {
	try {
		return await bothPhases(...args);
	} finally {
		// Over with a page too: a call that lost to its hedge may still be out, and is not to be retried.
		for (const client of args[0]) client.abandon?.();
	}
}

async function bothPhases(
	partitionClients: PartitionClient[],
	opts: EngineSearchOptions,
	gatherShaping: GatherShaping,
	sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	observer: GatherObserver | null = null,
	/** What bounds the keys this isolate's gathers hold between them: its own, but for a test. */
	keyBudget: KeyBudget = ISOLATE_KEYS,
): Promise<GatheredPage> {
	const { decodeLz4: _d, onlyBuild: _o, stillWanted: _w, cuts: _c, ...shaping } = gatherShaping;
	// A sibling on the previous build may refuse the shape outright rather than ignore it; see
	// tolerateUnknownShape, which turns that refusal into the legacy replies reshaped below.
	const clients = (observer?.observe(partitionClients) ?? partitionClients).map((c) =>
		tolerateUnknownShape(c, shaping.shape),
	);
	const locals = partitionClients.map((c) => c.who?.local === true);
	const partitions = partitionClients.map((c, i) => c.who?.partition ?? i);
	const cut = await phaseOne({ clients, opts, shaping: gatherShaping, sleep, observer, locals, partitions, keyBudget });
	const { page, byPartition, inlineRows, legacy, storeKeys, ...answer } = cut;
	if (page.length === 0) return { ...answer, slots: [] };

	// The previous build's rows, reshaped: parse, rebuild, encode. Only ever runs
	// for a legacy partition, and only over the rows the page kept.
	const reshapeLegacy = (bytes: Uint8Array): Uint8Array =>
		shaping.shape === "rows" ? bytes : shaping.reshape(JSON.parse(decoder.decode(bytes)) as Record<string, unknown>);

	// Phase 2, only to the partitions that STILL owe rows after the inline prefixes
	// are accounted for, in parallel, pinned. On the common page this map is empty
	// and the whole block is skipped.
	const fetched = new Map<number, Uint8Array[]>();
	observer?.phase("rows");
	await Promise.all(
		[...byPartition.entries()].map(async ([partition, vpids]) => {
			const reply = await (clients[partition] as PartitionClient).fetchRows(
				vpids,
				opts.fields,
				storeKeys[partition] as string,
				shaping,
			);
			let frames: Uint8Array[];
			if (reply.shape === undefined) {
				// The previous build: one JSON array of row objects.
				const rows = JSON.parse(decoder.decode(reply.rowsBytes)) as Record<string, unknown>[];
				frames = rows.map((row) =>
					shaping.shape === "rows" ? encoder.encode(JSON.stringify(row)) : shaping.reshape(row),
				);
			} else if (reply.shape !== shaping.shape) {
				throw new Error(`gather: partition ${partition} fetched ${reply.shape} rows where ${shaping.shape} was asked`);
			} else {
				frames = decodeRowPacket(reply.rowsBytes);
			}
			if (frames.length !== vpids.length) {
				throw new Error(`gather: partition ${partition} returned ${frames.length} rows for ${vpids.length} vpids`);
			}
			fetched.set(partition, frames);
		}),
	);
	observer?.phase("done");

	// Reassemble. A page slot takes its row from the partition's inline prefix when
	// its local index falls inside it, and otherwise from that partition's fetched
	// queue — which came back in caller (= merged) order, so the splice is a queue
	// walk and never a key comparison. The slots are views: the inline rows that
	// lost the merge are never touched, and the ones that won are never decoded.
	const cursors = new Map<number, number>();
	const slots = page.map((ref) => {
		const inline = (inlineRows[ref.partition] as Uint8Array[])[ref.index];
		if (inline !== undefined) return legacy[ref.partition] ? reshapeLegacy(inline) : inline;
		const at = cursors.get(ref.partition) ?? 0;
		cursors.set(ref.partition, at + 1);
		return (fetched.get(ref.partition) as Uint8Array[])[at] as Uint8Array;
	});
	return { ...answer, slots };
}

/** The build pinned phase-1 replies answered from (askKeys has made them agree), or "" for none. */
function pinnedBuild(replies: SearchKeysReply[]): string {
	const first = replies[0];
	return first === undefined ? "" : builtAtOfStoreKey(first.storeKey);
}
