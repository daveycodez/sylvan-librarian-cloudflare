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

/**
 * Samples per partition. A gather's sample is `N x SAMPLES` keys and its windows up to about
 * `2 (N + 1) step` more than the page, `step` being a partition's keys over this: at twelve
 * partitions 0.3 MB and 0.5 MB for every printing in every language, the largest there is.
 */
export const KEY_SAMPLES = 256;

/**
 * How many keys a sampling partition has its engine write at once. The engine's memory never
 * shrinks, and writing one partition's 50,000 multilingual keys in one packet grew it by 12 MB for
 * good; in pieces of this size, 3 MB. Every printing of a partition (10,000) is still one piece.
 */
export const SAMPLE_CHUNK = 16_384;

const HEADER_BYTES = 20;

/**
 * A partition's half: its keys at ranks 0, `step`, 2 `step`, ... below `ask.keys`, as a key packet
 * with the true total and every art-less and shared candidate. `query(offset, limit)` is the
 * engine's own packet for that stretch of the partition's order.
 */
export function sampleKeys(
	query: (offset: number, limit: number) => Uint8Array,
	{ keys, samples }: KeySample,
): { packed: Uint8Array; sampled: { step: number } } {
	const first = query(0, Math.min(keys, SAMPLE_CHUNK));
	const header = new DataView(first.buffer, first.byteOffset, first.byteLength);
	const reach = Math.min(header.getUint32(4, true), keys);
	const step = Math.max(1, Math.ceil(reach / samples));
	if (step === 1) return { packed: first, sampled: { step } };

	const kept: Uint8Array[] = [];
	/** Copies the sampled entries out of one packet; returns how many entries it held and their end. */
	const take = (packet: Uint8Array, rank: number): { count: number; end: number } => {
		const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
		const count = view.getUint32(8, true);
		let at = HEADER_BYTES;
		for (let i = 0; i < count; i++) {
			const end = at + 2 + view.getUint16(at, true) + 4;
			// A copy: a view would hold the whole packet.
			if ((rank + i) % step === 0) kept.push(packet.slice(at, end));
			at = end;
		}
		return { count, end: at };
	};
	const { count, end } = take(first, 0);
	// What follows the keys (no rows were asked for): the candidates, whole in every packet.
	const tail = first.subarray(end);
	for (let rank = count; rank < reach; ) {
		const more = take(query(rank, Math.min(reach - rank, SAMPLE_CHUNK)), rank).count;
		if (more === 0) throw new Error(`key sample: the engine stopped at ${rank} of ${reach} keys`);
		rank += more;
	}

	const packed = new Uint8Array(HEADER_BYTES + kept.reduce((sum, k) => sum + k.byteLength, 0) + tail.byteLength);
	packed.set(first.subarray(0, HEADER_BYTES));
	new DataView(packed.buffer).setUint32(8, kept.length, true);
	let at = HEADER_BYTES;
	for (const entry of kept) {
		packed.set(entry, at);
		at += entry.byteLength;
	}
	packed.set(tail, at);
	return { packed, sampled: { step } };
}

/** One partition's sample, as the gather reads it. */
export interface SampledKeys {
	packet: KeyPacket;
	step: number;
}

/** The ranks `[from, to)` of one partition's own order. `whole`: the sample is all of its keys. */
export interface KeyWindow {
	from: number;
	to: number;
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

// ── Pages between the two ──────────────────────────────────────────────────────

/** About what one key takes in a packet: 94 bytes by name, 103 by release date. */
const KEY_BYTES = 100;

/** Below this a page's keys are no more than a sample and its windows would be. */
const KEYS_WORTH_COUNTING = 2_000_000;

/**
 * What the keys of all the pages an ISOLATE is gathering in full may come to. One page at the
 * deepest offset asked for in full is 12 MB at twelve partitions, so one always fits; an isolate has
 * some 50 MB over a p9 at the top of its normal range, and less with a second store beside it.
 */
export const KEY_BUDGET_BYTES = 16_000_000;

/**
 * How long a page may hold its share. Its `finally` gives it back; this is for the gather that never
 * reaches one, because its object was reset while another in the isolate lived on. Past any gather
 * the Worker still waits for (REQUEST_DEADLINE_MS, 40 s).
 */
export const KEY_LEASE_MS = 60_000;

/**
 * The bytes of keys the isolate's gathers hold between them. A page that does not fit is not made to
 * wait: it is gathered by sample, which costs it a round of calls and next to no memory.
 */
export class KeyBudget {
	private readonly leases = new Set<{ bytes: number; at: number }>();

	constructor(
		private readonly limit = KEY_BUDGET_BYTES,
		private readonly now: () => number = Date.now,
	) {}

	get held(): number {
		let sum = 0;
		for (const lease of this.leases) sum += lease.bytes;
		return sum;
	}

	/** Room for `keys` keys from each of `partitions`: what gives it back, or null when there is none. */
	take(keys: number, partitions: number): (() => void) | null {
		const bytes = keys * partitions * KEY_BYTES;
		if (bytes < KEYS_WORTH_COUNTING) return () => {};
		const at = this.now();
		for (const lease of this.leases) if (at - lease.at >= KEY_LEASE_MS) this.leases.delete(lease);
		if (this.held + bytes > this.limit) return null;
		const lease = { bytes, at };
		this.leases.add(lease);
		return () => {
			this.leases.delete(lease);
		};
	}
}

/** The isolate's own: module state, so every SearchEngine object sharing the isolate shares it. */
export const ISOLATE_KEYS = new KeyBudget();
