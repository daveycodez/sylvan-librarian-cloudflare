// A deep page without the keys in front of it.
//
// The page at `offset` is the global rows [offset, offset+limit), and no partition can say alone
// which of its own rows those are, so phase 1 used to ask every partition for its first
// `offset + limit` keys and count past them: 10 MB for a page near the end of every printing, 50 MB
// with every language in, held by ONE coordinator — every page of a query is gathered by the same
// object (partition.ts gatherPartitionOf) — for as many of those pages as were asked at once.
//
// Now a deep page asks twice for little. First a SAMPLE: every partition's every `step`-th key, with
// its exact total. The merged samples bound how many keys lie before any sampled one, so they say
// which stretch of each partition's keys can hold the page. Then only those WINDOWS. The sample
// rides on the one-key probe a deep page already sent for its total, so it costs no call.
//
// BOTH ANSWERS ARE CUT FROM ONE ORDER, that of the partition's first `offset + limit` rows, which is
// also the order an unsampled gather merges. Asking the engine for a page at some other offset is a
// different question: it stands a plain printing in for some rows of the page it cut and puts those
// rows back in order (prefer_plain_sibling_rep), so what it cut decides where they are.
//
// Nothing waits for memory here: there is no queue to overflow, to deadlock, or to push a gather past
// the Worker's four-second hedge. A page either fits what the isolate has free (KeyBudget) or takes
// the road that needs next to none.

import { type KeyEntry, type KeyPacket, type KeyStream, mergeKeyStreams, pickArtless, pickShared } from "./gather";

/** What a gather asks of a partition that is to sample its keys. */
export interface KeySample {
	/** How many of the partition's first keys the page could reach: `offset + limit`. */
	keys: number;
	/** At most how many of those to send. */
	samples: number;
}

/** The ranks `[from, to)` of a partition's own order. */
export interface KeyRanks {
	from: number;
	to: number;
}

/** What a gather asks of a partition for a window: ranks of the order its first `keys` keys are in. */
export interface KeyWindowAsk extends KeyRanks {
	/** The sample's own (KeySample.keys). It is here and not in the options, so that a build which
	 * ignores all this answers one key and not the `keys` in front of the page. */
	keys: number;
}

/**
 * Samples per partition. A gather's sample is `N x SAMPLES` keys and its windows up to about
 * `2 (N + 1) step` more than the page, `step` being a partition's keys over this: at twelve
 * partitions 0.3 MB and 0.5 MB for every printing in every language, the largest there is.
 */
export const KEY_SAMPLES = 256;

/**
 * An offset no page of any query reaches: a corpus has 543,000 rows, every language counted
 * (2026-09). A page from here on is asked for its total alone, as it is past the end. Were the corpus
 * ever to outgrow this, such a page would cost one more round and still be right.
 */
export const PAST_ANY_CORPUS = 1_000_000;

/** The engine's ranked keys (engine/wasm query_key_ranks): ranks `from`, `from + step`, ... below `to`. */
type RankedQuery = (limit: number, ranks: KeyRanks, samples: number) => Uint8Array;

const EVERY_RANK = 0xffff_ffff;

/**
 * A partition's half: its keys at ranks 0, `step`, 2 `step`, ... below `ask.keys`, as a key packet
 * with the true total and every art-less and shared candidate. One run of the query, whose engine
 * writes none of the keys between.
 */
export function sampleKeys(
	query: RankedQuery,
	{ keys, samples }: KeySample,
): { packed: Uint8Array; sampled: { step: number } } {
	const packed = query(keys, { from: 0, to: EVERY_RANK }, samples);
	const header = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
	const reach = Math.min(header.getUint32(4, true), keys);
	// The engine's own arithmetic, held to by the count of what it sent.
	const step = Math.max(1, Math.ceil(reach / samples));
	const count = header.getUint32(8, true);
	if (count !== Math.ceil(reach / step)) {
		throw new Error(`key sample: ${count} keys for every ${step}-th of ${reach}`);
	}
	return { packed, sampled: { step } };
}

/** One partition's sample, as the gather reads it. */
export interface SampledKeys {
	packet: KeyPacket;
	step: number;
}

/** The stretch of one partition's keys to ask for. `whole`: the sample is all of them already. */
export interface KeyWindow extends KeyRanks {
	whole: boolean;
}

/** How many rows a gather merges in beside the streams (gather.ts mergeApart), whatever the window. */
export function apartOf(packets: readonly KeyPacket[]): number {
	return (
		(pickArtless(packets.map((p) => p.artless)) === undefined ? 0 : 1) + pickShared(packets.map((p) => p.shared)).length
	);
}

/**
 * The gather's half: the stretch of each partition's keys that the page at `offset` can need.
 *
 * Once `c` of a partition's samples are at or before some key K, it has between `(c-1) step + 1` and
 * `c step` keys there. Summed, that brackets K's rank. So everything before the last sample that
 * cannot rank past `offset` is before the page, and everything after the first sample that must rank
 * past its end is after it.
 *
 * The rows kept apart (`apart` of them) are in no stream, and each moves the keys after it one rank
 * on. Up to all of them may precede the page, so the low bound allows for every one; the high bound
 * needs nothing, since they only push keys off the page's end.
 */
export function planWindows(
	sampled: readonly SampledKeys[],
	offset: number,
	limit: number,
	apart: number,
): KeyWindow[] {
	const seen = sampled.map(() => 0);
	const atLeast = (p: number, c: number) => (c === 0 ? 0 : (c - 1) * (sampled[p] as SampledKeys).step + 1);
	const atMost = (p: number, c: number) => {
		const { packet, step } = sampled[p] as SampledKeys;
		if (c === 0) return 0;
		return c === packet.entries.length ? packet.total : Math.min(c * step, packet.total);
	};
	const starts = () => seen.map((c, p) => (c === 0 ? 0 : (c - 1) * (sampled[p] as SampledKeys).step));
	let from: number[] | null = null;
	let to: number[] | null = null;
	let low = 0;
	let high = 0;
	for (const { partition: p } of mergeKeyStreams(sampled.map((s) => s.packet.entries))) {
		const c = seen[p] as number;
		high += atMost(p, c + 1) - atMost(p, c);
		low += atLeast(p, c + 1) - atLeast(p, c);
		if (from === null && high > offset - apart) from = starts();
		seen[p] = c + 1;
		if (low >= offset + limit) {
			to = seen.map((n, q) => atMost(q, n));
			break;
		}
	}
	from ??= starts();
	return sampled.map(({ packet, step }, p) => {
		if (step === 1) return { from: 0, to: packet.entries.length, whole: true };
		// None of a partition's keys past its first `offset + limit` can be on the page.
		const end = Math.min(to?.[p] ?? packet.total, offset + limit);
		const start = (from as number[])[p] as number;
		return { from: start, to: Math.max(start, end), whole: false };
	});
}

/** The entry at `index` of `stream`. */
export function entryAt(stream: KeyStream, index: number): KeyEntry | undefined {
	let i = 0;
	for (const entry of stream) if (i++ === index) return entry;
	return undefined;
}

// ── The isolate's room for keys ────────────────────────────────────────────────

/** About what one key takes in a packet: 94 bytes by name, 103 by release date. */
const KEY_BYTES = 100;

/**
 * Keys so few that no other road would hold less, and refusing them would save nothing. They are
 * counted all the same: twenty early pages of one query at once are one coordinator's too.
 */
export const FEW_KEY_BYTES = 1_000_000;

/** What `keys` keys take. */
export const keyBytes = (keys: number): number => keys * KEY_BYTES;

/** The most keys one partition can answer an ask with. */
export function keysAsked(
	{ offset, limit }: { offset: number; limit: number },
	{ sample, ranks }: { sample?: KeySample; ranks?: KeyWindowAsk },
): number {
	if (sample) return Math.min(sample.keys, sample.samples);
	return ranks ? ranks.to - ranks.from : offset + limit;
}

/** What asking every partition for its first `reach` keys can bring. */
export const wholeBytes = (reach: number, partitions: number): number => keyBytes(reach * partitions);

/** What the sampled road can bring instead: the samples, and windows of the page and two steps a stream. */
export function sampledBytes(reach: number, limit: number, partitions: number): number {
	const step = Math.ceil(reach / KEY_SAMPLES);
	return keyBytes(partitions * Math.min(reach, KEY_SAMPLES) + limit + 2 * (partitions + 1) * step);
}

/**
 * What the keys of all the pages an ISOLATE is gathering may come to. One page at the deepest offset
 * asked for in full is 12 MB at twelve partitions, so one always fits; an isolate has some 50 MB over
 * a p9 at the top of its normal range, and less with a second store beside it.
 */
export const KEY_BUDGET_BYTES = 16_000_000;

/**
 * How long phase 1 may take before the gather is given up. Past what the Worker waits for
 * (REQUEST_DEADLINE_MS, 40 s), and short enough of KEY_LEASE_MS that no gather holds keys its lease
 * no longer counts.
 */
export const PHASE_ONE_DEADLINE_MS = 45_000;

/**
 * How long a lease counts. A gather gives its own back; this is for the one that never can, because
 * its object was reset while another in the isolate lived on. Longer than PHASE_ONE_DEADLINE_MS and
 * SIBLING_CALL_DEADLINE_MS together: the last call a gather can send has been given up by then.
 */
export const KEY_LEASE_MS = 75_000;

/**
 * What the rows sent ahead of the isolate's pages (next-page.ts) may come to: three gathers' at twelve
 * partitions. A page that finds this taken is gathered without them.
 *
 * They are asked for only where they fit beside the keys, under KEY_BUDGET_BYTES. But they save calls
 * and nothing more, so no page is refused its keys for them: one that comes while they are out is given
 * the room it would have had without them. That is how the two together can pass KEY_BUDGET_BYTES, and
 * by no more than this.
 */
export const AHEAD_BUDGET_BYTES = 1_700_000;

/** A gather's share of the isolate's room. */
export interface KeyLease {
	release(): void;
}

/**
 * The bytes of keys the isolate's gathers hold between them. No page is made to wait for room: one
 * that finds none is gathered by sample, which holds next to nothing. Only a page that is large
 * whichever way it is gathered can be refused, and then only while another such page is over the
 * limit already. So what is held stays under the limit, one page, the small pages' few keys, and
 * AHEAD_BUDGET_BYTES.
 */
export class KeyBudget {
	private readonly leases = new Set<{ bytes: number; at: number; over: object | null; ahead: boolean }>();

	constructor(
		private readonly limit = KEY_BUDGET_BYTES,
		private readonly now: () => number = Date.now,
		/** PHASE_ONE_DEADLINE_MS, but for a test. */
		readonly deadlineMs = PHASE_ONE_DEADLINE_MS,
	) {}

	/** Everything held. */
	get held(): number {
		return this.keys + this.ahead;
	}

	get keys(): number {
		return this.bytesOf(false);
	}

	/** Rows sent ahead: never over AHEAD_BUDGET_BYTES, as only `spare` adds to them. */
	get ahead(): number {
		return this.bytesOf(true);
	}

	private bytesOf(ahead: boolean): number {
		const now = this.now();
		let sum = 0;
		for (const lease of this.leases) {
			if (now - lease.at >= KEY_LEASE_MS) this.leases.delete(lease);
			else if (lease.ahead === ahead) sum += lease.bytes;
		}
		return sum;
	}

	/**
	 * Room to gather a page whole that could be gathered by sample for `sampled` bytes: null when it
	 * should be. Few keys, and no more than twice the sample's, are not worth its extra round. Rows sent
	 * ahead of other pages do not count against it, here or in `admit`.
	 */
	take(bytes: number, sampled: number): KeyLease | null {
		const few = bytes <= FEW_KEY_BYTES && bytes <= 2 * sampled;
		return !few && this.keys + bytes > this.limit ? null : this.hold(bytes);
	}

	/**
	 * Room for a page that has none: it may be the one page over the limit, and null when there is
	 * another. `gather` says whose it is: one that starts again while a late call of its first try is
	 * still out is not another page.
	 */
	admit(bytes: number, gather: object = {}): KeyLease | null {
		if (this.keys + bytes <= this.limit) return this.hold(bytes);
		for (const { over } of this.leases) if (over !== null && over !== gather) return null;
		return this.hold(bytes, gather);
	}

	/** Room for rows nobody needs sent ahead: null rather than over either limit, and the page fetches them. */
	spare(bytes: number): KeyLease | null {
		if (this.held + bytes > this.limit || this.ahead + bytes > AHEAD_BUDGET_BYTES) return null;
		return this.hold(bytes, null, true);
	}

	/** Counts bytes that will be held whatever the answer: a small page's, or a sample's. `ahead` is for
	 * `spare`, and for what is left of a lease it gave. */
	hold(bytes: number, over: object | null = null, ahead = false): KeyLease {
		const lease = { bytes, at: this.now(), over, ahead };
		this.leases.add(lease);
		return { release: () => void this.leases.delete(lease) };
	}
}

/** The isolate's own: module state, so every SearchEngine object sharing the isolate shares it. */
export const ISOLATE_KEYS = new KeyBudget();
