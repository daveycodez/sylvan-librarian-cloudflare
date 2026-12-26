// The corpus-global tables a store build carries, and how the partitions' shares of them are merged.
//
// `keyword:`/`kw:` is validated against the keywords the store's cards carry, a set-scoped search asks
// which sets hold extras, and `/get_catalog` answers the counts. Each partition knows its own share
// (SearchEngine.typeAndKeywordCounts); the tables are the sum. One partition object does the summing
// (SearchEngine.catalogTables) and hands the Worker JSON, because rebuilding twelve replies of ~660
// counted names each is what a request paid ~15ms of local CPU for: the calls themselves are cheap.
// The shares that object does not get, the Worker asks for itself and merges in; when the object cannot
// answer at all, that is every share.

import { SIBLING_HEDGE_PEER_FACTOR, SIBLING_HEDGE_QUORUM, SIBLING_HEDGE_WAKING_FLOOR_MS } from "./sibling-hedge";

/** The corpus-global constants a store generation carries: both catalogs and the extras-set table. */
export interface CatalogTables {
	types: Record<string, number>;
	keywords: Record<string, number>;
	setsWithExtras: string[];
}

/** One partition's share of the tables. */
export interface CatalogPart extends CatalogTables {
	/** `store_key` of the build it was read from. Absent from an object still on the code before this. */
	storeKey?: string;
}

/** Merged tables, and what vouches for them. */
export interface MergedCatalog {
	tables: CatalogTables;
	/** The one build every share was read from; null when they disagree or one does not say. */
	storeKey: string | null;
}

/** The merged shares of the `count` neighbouring partitions from `first` on. */
export interface CatalogRun {
	first: number;
	count: number;
	/** Their tables as `encodeCatalogTables` writes them: the bytes a colo entry holds, when the run is all. */
	bytes: Uint8Array;
	storeKey: string | null;
}

/**
 * What a coordinating partition object sends: one run when it got every share, otherwise a run each
 * side of every partition it did not. Merged by run rather than all together because the tables' key
 * order is partition order, and a missing share has to go back in its own place.
 */
export interface CatalogReply {
	/** The partition count it gathered at. */
	partitions: number;
	runs: CatalogRun[];
	/** Per partition in no run, how long its object had been silent (ms); 0 for one that failed. */
	silentMs: Record<number, number>;
}

/**
 * How long the Worker waits on a coordinating object before it asks every partition itself: N more
 * requests, so it sits above a healthy read of a cold region. Of the 129 production requests that made
 * the Worker's own fan-out (13–15 subrequests; daveycodez 2026-11-27 to 12-26, DeckGen 12-25 10:00 to
 * 12-26 10:50 UTC) the median took 0.3s, 4 over 1.5s, 2 over 2s and none 3s, the search that followed
 * included. Waiting longer costs an object that hangs that much more; it is half ENGINE_HEDGE_MS.
 */
export let CATALOG_COORDINATOR_MS = 2_000;

/**
 * How long the object collects, from the call's arrival, before it sends what it has. The rest of the
 * Worker's wait is for what the object's clock does not see: its own start and the trip each way.
 */
export let CATALOG_SHARES_MS = 1_500;

/** The least a share may be out before it is late (`collectShares`): a waking sibling mostly answers sooner. */
export let CATALOG_LATE_MS = SIBLING_HEDGE_WAKING_FLOOR_MS;

/** For tests: other waits, or none to put these back. */
export function setCatalogWaitsForTests(coordinator = 2_000, shares = 1_500, late = SIBLING_HEDGE_WAKING_FLOOR_MS) {
	[CATALOG_COORDINATOR_MS, CATALOG_SHARES_MS, CATALOG_LATE_MS] = [coordinator, shares, late];
}

/**
 * Every partition's share; 0 for one that failed; and for one not worth waiting for, the ms it has been
 * out. Past `deadline` (epoch ms) none is, and before it one is late by the rule a gather hedges by
 * (sibling-hedge.ts): half of the shares are in, and it has been out CATALOG_LATE_MS and four times
 * their median. A region waking all its stores at once is therefore waited for, and a call on a stuck
 * path (3.1–3.4s) is not.
 *
 * `ask` calls `sent` when partition `p`'s call goes out, which may be after a wait for a slot.
 */
export function collectShares(
	count: number,
	ask: (p: number, sent: () => void) => Promise<CatalogPart>,
	deadline: number,
): Promise<(CatalogPart | number)[]> {
	return new Promise((resolve) => {
		const shares = new Array<CatalogPart | number>(count).fill(0);
		const waiting = new Map<number, number>();
		const took: number[] = [];
		let timer: ReturnType<typeof setTimeout> | undefined;
		const look = () => {
			clearTimeout(timer);
			const now = Date.now();
			let until = deadline;
			if (took.length >= count * SIBLING_HEDGE_QUORUM) {
				const median = [...took].sort((a, b) => a - b)[took.length >> 1] as number;
				const late = Math.max(CATALOG_LATE_MS, SIBLING_HEDGE_PEER_FACTOR * median);
				until = Math.min(deadline, Math.max(...waiting.values()) + late);
			}
			if (waiting.size > 0 && now < until) {
				timer = setTimeout(look, until - now);
				return;
			}
			// One still waiting for a slot was never asked: `sent` is then Infinity.
			for (const [p, sent] of waiting) shares[p] = Math.max(0, now - sent);
			resolve([...shares]);
		};
		for (let p = 0; p < count; p++) waiting.set(p, Number.POSITIVE_INFINITY);
		for (let p = 0; p < count; p++) {
			ask(p, () => waiting.set(p, Date.now())).then(
				(share) => {
					shares[p] = share;
					took.push(Date.now() - (waiting.get(p) as number));
					waiting.delete(p);
					look();
				},
				(err) => {
					console.warn(`catalog tables: no share from partition ${p}: ${err}`);
					waiting.delete(p);
					look();
				},
			);
		}
		look();
	});
}

/** Sum per-partition histograms key-wise (catalog types/keywords). */
export function sumCounts(parts: Record<string, number>[]): Record<string, number> {
	const out: Record<string, number> = {};
	for (const part of parts) {
		for (const [k, v] of Object.entries(part)) out[k] = (out[k] ?? 0) + v;
	}
	return out;
}

/** Every partition's share, or runs of them merged, in partition order (which fixes the tables' key order). */
export function mergeCatalogParts(parts: CatalogPart[]): MergedCatalog {
	const storeKey = parts[0]?.storeKey || null;
	return {
		tables: {
			types: sumCounts(parts.map((p) => p.types)),
			keywords: sumCounts(parts.map((p) => p.keywords)),
			setsWithExtras: [...new Set(parts.flatMap((p) => p.setsWithExtras))].sort(),
		},
		storeKey: parts.every((p) => p.storeKey === storeKey) ? storeKey : null,
	};
}

/** `shares` as a coordinating object sends them. */
export function catalogReply(shares: (CatalogPart | number)[]): CatalogReply {
	const runs: CatalogRun[] = [];
	const silentMs = Object.fromEntries(shares.flatMap((s, p) => (typeof s === "number" ? [[p, s]] : [])));
	for (let first = 0; first < shares.length; first++) {
		const parts: CatalogPart[] = [];
		for (let share = shares[first]; typeof share === "object"; share = shares[first + parts.length]) parts.push(share);
		if (parts.length === 0) continue;
		const { tables, storeKey } = mergeCatalogParts(parts);
		runs.push({ first, count: parts.length, bytes: encodeCatalogTables(tables), storeKey });
		first += parts.length;
	}
	return { partitions: shares.length, runs, silentMs };
}

/**
 * A reply's runs as shares at the first partition of each, and the partitions no run covers with how
 * long each has been silent. Throws for a reply that is not `count` partitions' worth of whole, ordered
 * runs: none of it is then used.
 */
export function readCatalogReply(
	reply: CatalogReply,
	count: number,
): { held: Map<number, CatalogPart>; missing: Map<number, number> } {
	if (reply.partitions !== count) throw new Error(`summed ${reply.partitions} partitions, not ${count}`);
	const held = new Map<number, CatalogPart>();
	const missing = new Map<number, number>();
	const miss = (p: number) => {
		const ms = reply.silentMs?.[p] ?? 0;
		// The Worker waits no longer than this on the object, so nothing the object asked is out longer.
		missing.set(p, ms > 0 && ms <= CATALOG_COORDINATOR_MS ? ms : 0);
	};
	let next = 0;
	for (const run of reply.runs) {
		const tables = parseCatalogTables(run.bytes);
		const whole = Number.isInteger(run.first) && Number.isInteger(run.count) && run.count > 0;
		if (tables === null || !whole || run.first < next || run.first + run.count > count) {
			throw new Error("answered something that is not the tables");
		}
		while (next < run.first) miss(next++);
		held.set(run.first, run.storeKey ? { ...tables, storeKey: run.storeKey } : tables);
		next += run.count;
	}
	while (next < count) miss(next++);
	return { held, missing };
}

const text = { decoder: new TextDecoder(), encoder: new TextEncoder() };

export function encodeCatalogTables(tables: CatalogTables): Uint8Array {
	return text.encoder.encode(JSON.stringify(tables));
}

/** `encodeCatalogTables`'s bytes as tables, or null for anything that is not that shape. */
export function parseCatalogTables(bytes: Uint8Array): CatalogTables | null {
	try {
		const parsed = JSON.parse(text.decoder.decode(bytes)) as Partial<CatalogTables> | null;
		if (!parsed || typeof parsed !== "object") return null;
		if (!parsed.types || !parsed.keywords || !Array.isArray(parsed.setsWithExtras)) return null;
		return { types: parsed.types, keywords: parsed.keywords, setsWithExtras: parsed.setsWithExtras };
	} catch {
		return null;
	}
}
