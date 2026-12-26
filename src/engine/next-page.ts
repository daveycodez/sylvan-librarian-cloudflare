// The page after the one just gathered, without a second round of calls.
//
// A first page asks every partition to send rows along with its keys, because each partition's share
// of it is a prefix of its own order (gather.ts inlineRowBudget). A later page's share starts at a
// rank no partition can know, so that page is gathered in two rounds: keys from all, then rows from
// nearly all. At twelve partitions that is 11 calls and 11 more.
//
// But the gather that cut the page BEFORE it does know: the merge stopped at some rank in each
// partition's keys, and the next page goes on from there. So the coordinator keeps those ranks (a
// cut), and when the very next page of the same query is asked for, each sibling is asked to send the
// rows from its rank on beside the keys it sends anyway. Every page of a query is gathered by the same
// object (partition.ts gatherPartitionOf), so what it kept is there to be found.
//
// A CUT IS A GUESS AT WHICH ROWS TO SEND, NEVER AT WHICH ROWS ARE ON THE PAGE. The keys are asked for
// and merged exactly as without one, and only then is a carried row looked at: it is used when the
// merged page wants that partition's key at that rank and the row is that key's printing. Every other
// row of the page is fetched as it always was. A cut that is wrong costs the rows it brought.
//
// Kept in memory alone, for a bounded number of queries, and lost with the isolate. A page asked for
// out of turn, or of another object, or after its isolate restarted finds no cut and is gathered in
// two rounds.

import type { KeyBudget, KeyLease } from "./deep-page";
import { builtAtOfStoreKey, decodeRowPacket, type MergedRef, type RowShaping } from "./gather";
import { packRows, type ReplyEncoding, unpackRows } from "./reply-lz4";
import type { EngineSearchOptions } from "./types";

/** What a gather asks of every partition it has a cut for. One object for the whole gather, because a
 * split gather sends one ask for a group of partitions (sibling-split.ts). */
export interface CarryAsk {
	/** The build the ranks are of. A partition on any other sends its keys alone. */
	build: string;
	/** The rank to start from, by partition number; -1 for a partition that is to send nothing. */
	from: readonly number[];
	/** At most how many rows. */
	rows: number;
	/** An encoding the asker can undo (reply-lz4.ts). */
	accept?: ReplyEncoding;
}

/** A partition's answer to a CarryAsk, beside its keys. */
export interface CarriedRows {
	/** The rank of the first row in this partition's own order; the others follow it. */
	from: number;
	/** The printing each row is of. */
	vpids: number[];
	/** The rows, as fetchRows packs them, unless `encoding` names something else. */
	packed: Uint8Array;
	encoding?: ReplyEncoding;
}

/** The most rows a partition is asked for: about what fits CARRY_MAX_BYTES. A gather over so few
 * partitions that a share would be more has few calls to save. */
export const CARRY_MAX_ROWS = 40;

/** The most a partition will send for them. What is over it is not sent, so this bounds what a
 * gather's siblings can add to the keys on their way to it. */
export const CARRY_MAX_BYTES = 48 * 1024;

/** The most `siblings` partitions can send for one gather. */
export const carriedBytes = (siblings: number): number => siblings * CARRY_MAX_BYTES;

/**
 * How far over the mean share to ask, in standard deviations. A partition's share of a page is
 * Binomial(rows, 1/N), as in inlineRowBudget. Measured over 356 later pages of a real store at twelve
 * partitions (scripts/bench-next-page.ts), against 21.4 sibling calls a page without: 2 sigmas 12.1,
 * 3 sigmas 11.5 for about the same CPU, 4 sigmas 11.3 for some 2 ms more of the siblings' between them.
 */
export const CARRY_SLACK_SIGMAS = 3;

/** How many rows each of `n` partitions should send for a page of `rows`, or 0 for none. */
export function carryBudget(rows: number, n: number): number {
	if (rows <= 0 || n <= 1) return 0;
	const p = 1 / n;
	const budget = Math.min(rows, Math.ceil(rows * p + CARRY_SLACK_SIGMAS * Math.sqrt(rows * p * (1 - p))));
	return budget > CARRY_MAX_ROWS ? 0 : budget;
}

// ── The partition's half ───────────────────────────────────────────────────────

/** The printings at ranks `[from, from + count)` of a key packet (gather.ts decodeKeyPacket). */
export function vpidsAt(packed: Uint8Array, from: number, count: number): number[] {
	const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
	const end = Math.min(view.getUint32(8, true), from + count);
	const vpids: number[] = [];
	let at = 20;
	for (let i = 0; i < end; i++) {
		at += 2 + view.getUint16(at, true);
		if (i >= from) vpids.push(view.getUint32(at, true));
		at += 4;
	}
	return vpids;
}

/** The rows `ask` wants of `partition`, whose keys for the same page are `keys`; undefined for none. */
export function carryRows(
	ask: CarryAsk,
	partition: number | undefined,
	storeKey: string,
	keys: Uint8Array,
	fetchRows: (vpids: number[]) => Uint8Array,
	encode: (packet: Uint8Array) => Uint8Array,
): CarriedRows | undefined {
	const from = ask.from[partition ?? -1] ?? -1;
	if (from < 0 || builtAtOfStoreKey(storeKey) !== ask.build) return undefined;
	const vpids = vpidsAt(keys, from, Math.min(ask.rows, CARRY_MAX_ROWS));
	if (vpids.length === 0) return undefined;
	const sent = packRows(fetchRows(vpids), ask.accept, encode);
	return sent.packed.byteLength > CARRY_MAX_BYTES ? undefined : { from, vpids, ...sent };
}

// ── The room for them ──────────────────────────────────────────────────────────

/** `shaping`, asking for no rows ahead. */
export function keysAlone({ carry: _, ...rest }: RowShaping): RowShaping {
	return rest;
}

/**
 * The calls one sibling (or one group of `siblings`, asked by one call) is sent for rows ahead. The
 * gather's own room is for one answer of each. A hedge, or a retry of a call that was given up on, goes
 * out while the first may still answer, and both answers can then be here at once: such a call is given
 * room of its own before it is sent, or asks for keys alone.
 */
export class CarryCalls {
	private out = 0;
	private extra: KeyLease[] = [];

	constructor(
		private readonly budget: KeyBudget,
		private readonly siblings = 1,
	) {}

	send<T>(shaping: RowShaping, call: (shaping: RowShaping) => Promise<T>): Promise<T> {
		if (shaping.carry === undefined) return call(shaping);
		const lease = this.out > 0 ? this.budget.spare(carriedBytes(this.siblings)) : undefined;
		if (lease === null) return call(keysAlone(shaping));
		let sent: Promise<T>;
		try {
			sent = call(shaping);
		} catch (err) {
			lease?.release();
			throw err;
		}
		if (lease) this.extra.push(lease);
		this.out += 1;
		sent.then(this.landed, this.landed);
		return sent;
	}

	/** Once none is out, one answer at most is kept. */
	private readonly landed = () => {
		this.out -= 1;
		if (this.out > 0) return;
		for (const lease of this.extra) lease.release();
		this.extra = [];
	};
}

// ── The gather's half ──────────────────────────────────────────────────────────

/** Where one page of a query ended, which is where its next one starts. */
export interface PageCut {
	/** The next page's offset. */
	next: number;
	build: string;
	/** What the page was asked with, and what it turned out to be: `next_page` spells the second out. */
	multilingual: boolean;
	widened: boolean;
	/** The partitions gathered, and how many of each one's keys the pages so far have used. */
	partitions: readonly number[];
	taken: readonly number[];
	/** Rows of the query from `next` on. */
	left: number;
}

/** Queries kept, and cuts of each: a few walks of one query can be at different pages. */
export const CUT_QUERIES = 32;
export const CUTS_PER_QUERY = 4;
/** A longer filter tree is not kept. With CUT_QUERIES it bounds the whole at about 0.3 MB. */
export const CUT_TREE_MAX = 4_096;

const sameNumbers = (a: readonly number[], b: readonly number[]): boolean =>
	a.length === b.length && a.every((n, i) => n === b[i]);

/** The cuts an isolate keeps, least recently used first. Never logged, stored or sent. */
export class PageCuts {
	private readonly queries = new Map<string, PageCut[]>();

	/** Everything that decides a query's order and its pages, but for what PageCut holds itself. */
	private static queryOf(opts: EngineSearchOptions): string | null {
		if (opts.filterTreeJson.length > CUT_TREE_MAX) return null;
		return [opts.unique, opts.prefer, opts.orderby, opts.direction, opts.limit, opts.filterTreeJson].join("\n");
	}

	/** Queries kept. */
	get size(): number {
		return this.queries.size;
	}

	/** The cut the page `opts` asks for starts at, when the page before it left one. */
	find(opts: EngineSearchOptions, partitions: readonly number[]): PageCut | undefined {
		const query = PageCuts.queryOf(opts);
		const cuts = query === null ? undefined : this.queries.get(query);
		if (query === null || cuts === undefined) return undefined;
		this.queries.delete(query);
		this.queries.set(query, cuts);
		const multilingual = opts.includeMultilingual === true;
		return cuts.findLast(
			(cut) =>
				cut.next === opts.offset &&
				(cut.multilingual === multilingual || (multilingual && cut.widened)) &&
				sameNumbers(cut.partitions, partitions),
		);
	}

	keep(opts: EngineSearchOptions, cut: PageCut): void {
		const query = PageCuts.queryOf(opts);
		if (query === null) return;
		const cuts = (this.queries.get(query) ?? []).filter(
			(held) => held.next !== cut.next || held.multilingual !== cut.multilingual,
		);
		this.queries.delete(query);
		this.queries.set(query, [...cuts, cut].slice(-CUTS_PER_QUERY));
		if (this.queries.size > CUT_QUERIES) this.queries.delete(this.queries.keys().next().value as string);
	}
}

/** The isolate's own. Engines sharing an isolate share it: a cut names its build and partitions. */
export const ISOLATE_CUTS = new PageCuts();

/** The rows of `page` that `carried` holds, by partition and rank, each in bytes of its own, and what
 * it all came to. */
export interface CarriedPage {
	rows: Uint8Array[][];
	/** Rows sent, and the bytes they took on the wire. */
	sent: number;
	sentBytes: number;
}

/**
 * The page's rows among those its partitions carried. A row is taken for the key at its rank and only
 * when it is that key's printing; one section is decoded at a time, and only if the page wants a row of
 * it. A section that cannot be read is left out, so its rows are fetched like any others.
 */
export function takeCarried(
	page: readonly MergedRef[],
	carried: readonly (CarriedRows | undefined)[],
	accepted: ReplyEncoding | undefined,
	decode: ((frame: Uint8Array) => Uint8Array) | undefined,
): CarriedPage {
	const rows = carried.map((): Uint8Array[] => []);
	let sent = 0;
	let sentBytes = 0;
	const wanted = carried.map((): MergedRef[] => []);
	for (const ref of page) {
		const section = carried[ref.partition];
		if (section?.vpids[ref.index - section.from] === ref.vpid) (wanted[ref.partition] as MergedRef[]).push(ref);
	}
	for (const [p, section] of carried.entries()) {
		if (section === undefined) continue;
		sent += section.vpids.length;
		sentBytes += section.packed.byteLength;
		const refs = wanted[p] as MergedRef[];
		if (refs.length === 0) continue;
		try {
			const frames = decodeRowPacket(unpackRows(section, accepted, decode));
			if (frames.length !== section.vpids.length) {
				throw new Error(`${frames.length} rows for ${section.vpids.length} printings`);
			}
			// Copies: a view would keep the whole section for as long as the page is held.
			for (const { index } of refs) {
				(rows[p] as Uint8Array[])[index] = (frames[index - section.from] as Uint8Array).slice();
			}
		} catch (err) {
			rows[p] = [];
			console.warn(`gather: the rows partition ${p} sent ahead cannot be read (${err}); fetching them`);
		}
	}
	return { rows, sent, sentBytes };
}
