// next-page.ts: a later page whose siblings send its rows beside their keys, from where the page before
// it stopped. What is pinned: the page is the page two rounds give, whatever the cut said and whatever
// came back for it; a cut serves the one page it was left for; a sibling that has never heard of the ask
// costs a second round and nothing else; and what an isolate keeps and holds for all this is bounded.
// The object's own wiring (its own partition, hedges, retries, the relay) is in rendezvous.test.ts.

import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { AHEAD_BUDGET_BYTES, KEY_BUDGET_BYTES, KeyBudget, type KeyLease, keyBytes } from "../../src/engine/deep-page";
import {
	type ArtlessCandidate,
	decodeKeyPacket,
	encodeKeyPacket,
	encodeRowPacket,
	type GatherShaping,
	type KeyEntry,
	KeyStream,
	mergeKeyStreams,
	type PartitionClient,
	type RowShaping,
	runTwoPhase,
	type SearchKeysReply,
} from "../../src/engine/gather";
import {
	CARRY_MAX_BYTES,
	CARRY_MAX_ROWS,
	type CarriedPage,
	type CarriedRows,
	type CarryAsk,
	CarryCalls,
	CUT_QUERIES,
	CUT_TREE_MAX,
	CUTS_PER_QUERY,
	carriedBytes,
	carryBudget,
	carryRows,
	keysAlone,
	type PageCut,
	PageCuts,
	vpidsAt,
} from "../../src/engine/next-page";
import { REPLY_LZ4 } from "../../src/engine/reply-lz4";
import { splitClients } from "../../src/engine/sibling-split";
import type { EngineSearchOptions } from "../../src/engine/types";
import { newEngine } from "./wasm-engine";

const engine = newEngine();
interface Lz4Glue {
	reply_lz4_encode(packet: Uint8Array): Uint8Array;
	reply_lz4_decode(frame: Uint8Array): Uint8Array;
}
const encode = (packet: Uint8Array) => engine.use((g) => (g as unknown as Lz4Glue).reply_lz4_encode(packet));
const decode = (frame: Uint8Array) => engine.use((g) => (g as unknown as Lz4Glue).reply_lz4_decode(frame));

const N = 12;
const OWN = 9;
const LIMIT = 175;
const OPTS: EngineSearchOptions = {
	filterTreeJson: '{"t":"creature"}',
	unique: "card",
	prefer: "default",
	orderby: "name",
	direction: "asc",
	limit: LIMIT,
	offset: 0,
	fields: ["name"],
};
const noSleep = async () => {};

/** Numbers in [0, 1), the same ones every run. */
function random(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state * 1_103_515_245 + 12_345) & 0x7fff_ffff;
		return state / 0x8000_0000;
	};
}

const keyOf = (rank: number) => {
	const key = new Uint8Array(20);
	new DataView(key.buffer).setUint32(12, rank);
	return key;
};

/** A query of `total` rows, each in a partition drawn at random. Row `r`'s printing is `r` scrambled,
 * so that a rank taken for a printing, or one partition's for another's, shows. */
function corpus(total: number, seed: number, rowBytes = 40, partitionOf?: (rank: number) => number) {
	const draw = random(seed);
	const deal = partitionOf ?? (() => Math.floor(draw() * N));
	const parts = Array.from({ length: N }, (): number[] => []);
	for (let r = 0; r < total; r++) (parts[deal(r)] as number[]).push(r);
	const vpid = (r: number) => (r * 7_919 + 13) % 1_000_003;
	const rankOf = new Map(Array.from({ length: total }, (_, r) => [vpid(r), r]));
	const row = (r: number) => new TextEncoder().encode(`{"rank":${r},"text":"${"lorem ipsum ".repeat(rowBytes / 12)}"}`);
	return {
		total,
		entries: (p: number): KeyEntry[] => (parts[p] as number[]).map((r) => ({ key: keyOf(r), vpid: vpid(r) })),
		rows: (p: number, vpids: number[]) =>
			encodeRowPacket(
				vpids.map((v) => {
					const r = rankOf.get(v) as number;
					if (!(parts[p] as number[]).includes(r)) throw new Error(`partition ${p} holds no printing ${v}`);
					return row(r);
				}),
			),
		page: (offset: number) =>
			Array.from({ length: Math.max(0, Math.min(LIMIT, total - offset)) }, (_, i) => offset + i),
	};
}
type Corpus = ReturnType<typeof corpus>;

interface Part {
	/** On the build before this one: it has never heard of `carry`. */
	old?: boolean;
	/** Which archive it has loaded, call by call; the last one from then on. */
	builds?: number[];
	/** What it makes of the rows it was going to send. */
	spoil?: (carried: CarriedRows) => CarriedRows;
	artless?: ArtlessCandidate;
	widened?: boolean;
}

/** The partitions of `held`, and what they were asked. */
function region(held: Corpus, part: (p: number) => Part = () => ({}), own = OWN) {
	const seen = { keys: 0, rows: 0, rowsAsked: 0, asks: [] as (CarryAsk | undefined)[], carried: 0 };
	const loaded = new Map<number, number>();
	const clients = Array.from({ length: N }, (_, p): PartitionClient => {
		const { old, builds = [100], spoil, artless, widened } = part(p);
		const local = p === own;
		return {
			who: { partition: p, local },
			async searchKeys(opts, _inline, shaping): Promise<SearchKeysReply> {
				const call = loaded.get(p) ?? 0;
				loaded.set(p, call + 1);
				const build = builds[Math.min(call, builds.length - 1)] as number;
				if (!local) {
					seen.keys++;
					seen.asks.push(shaping.carry);
				}
				const every = held.entries(p);
				const packed = encodeKeyPacket({
					total: every.length,
					entries: every.slice(0, opts.limit),
					...(artless && { artless }),
					...(widened && { widened }),
				});
				const storeKey = `card-store-v1-${build}-p${p}.store`;
				const reply = { packed, storeKey, sortKeyVersion: 1, shape: shaping.shape };
				if (old || shaping.carry === undefined) return reply;
				// As the RPC does: what cannot be cloned cannot be asked.
				const ask = structuredClone(shaping).carry as CarryAsk;
				const carried = carryRows(ask, p, storeKey, packed, (vpids) => held.rows(p, vpids), encode);
				if (carried === undefined) return reply;
				seen.carried++;
				return { ...reply, carried: spoil ? spoil(carried) : carried };
			},
			async fetchRows(vpids, _fields, _storeKey, shaping) {
				if (!local) {
					seen.rows++;
					seen.rowsAsked += vpids.length;
				}
				return { rowsBytes: held.rows(p, vpids), shape: shaping.shape };
			},
		};
	});
	return { clients, seen };
}

const shapingWith = (cuts: PageCuts | undefined): GatherShaping => ({
	shape: "cards",
	baseUrl: "https://x",
	reshape: () => {
		throw new Error("no partition here is on an older build");
	},
	decodeLz4: decode,
	...(cuts && { cuts }),
});

/** One page: the ranks on it, and what it took. */
async function page(
	held: Corpus,
	cuts: PageCuts | undefined,
	offset: number,
	{
		part,
		opts,
		budget = new KeyBudget(),
	}: { part?: (p: number) => Part; opts?: Partial<EngineSearchOptions>; budget?: KeyBudget } = {},
) {
	const { clients, seen } = region(held, part);
	const followed: { known: boolean; carried: CarriedPage | null }[] = [];
	const observer = {
		observe: (c: PartitionClient[]) => c,
		phase() {},
		page() {},
		followed: (known: boolean, carried: CarriedPage | null) => void followed.push({ known, carried }),
	};
	const got = await runTwoPhase(clients, { ...OPTS, ...opts, offset }, shapingWith(cuts), noSleep, observer, budget);
	expect(got.total).toBe(held.total);
	expect(budget.held).toBe(0);
	const ranks = got.slots.map((s) => (JSON.parse(new TextDecoder().decode(s)) as { rank: number }).rank);
	const asked = seen.asks.filter((a) => a !== undefined).length;
	return { ranks, slots: got.slots, seen, asked, followed: followed.at(-1) };
}

test("the merge says how far it read into each stream, ties and exhausted streams included", () => {
	const draw = random(3);
	for (let round = 0; round < 200; round++) {
		const lists = Array.from({ length: 1 + Math.floor(draw() * 6) }, () =>
			Array.from({ length: Math.floor(draw() * 30) }, () => ({
				key: keyOf(Math.floor(draw() * 25)),
				vpid: Math.floor(draw() * 9),
			})).sort((a, b) => Buffer.compare(a.key, b.key) || a.vpid - b.vpid),
		);
		const streams = lists.map((l) => KeyStream.of(l));
		const to = Math.floor(draw() * 120);
		const taken: number[] = [];
		const merged = mergeKeyStreams(streams, { from: Math.floor(draw() * (to + 1)), to }, taken);
		const before = mergeKeyStreams(streams, { from: 0, to });
		expect(taken).toEqual(lists.map((_, p) => before.filter((r) => r.partition === p).length));
		// And the window is the one it returns without being asked.
		expect(merged).toEqual(before.slice(before.length - merged.length));
	}
});

describe("a walk through a query", () => {
	test("every page is its two rounds' page, and most of its rows come with the keys", async () => {
		for (const seed of [1, 2, 3]) {
			const held = corpus(1_900, seed);
			const cuts = new PageCuts();
			let calls = 0;
			let without = 0;
			for (let offset = 0; offset < held.total; offset += LIMIT) {
				const plain = await page(held, undefined, offset);
				const got = await page(held, cuts, offset);
				expect(got.ranks).toEqual(held.page(offset));
				expect(got.slots).toEqual(plain.slots);
				// One ask of each sibling, as ever, and the ask is the same object for all of them.
				expect(got.seen.keys).toBe(N - 1);
				expect(new Set(got.seen.asks).size).toBe(1);
				expect(got.followed).toEqual(offset === 0 ? undefined : { known: true, carried: expect.anything() as never });
				if (offset === 0) continue;
				calls += got.seen.keys + got.seen.rows;
				without += plain.seen.keys + plain.seen.rows;
			}
			expect(without).toBeGreaterThan(20 * 10);
			expect(calls).toBeLessThan(14 * 10);
		}
	});

	test("the coordinator's own partition is asked for nothing, and the rest from where the page ended", async () => {
		const held = corpus(900, 5);
		const cuts = new PageCuts();
		await page(held, cuts, 0);
		const { seen } = await page(held, cuts, LIMIT);
		const ask = seen.asks[0] as CarryAsk;
		const first = held.page(0);
		expect(ask.from).toEqual(
			Array.from({ length: N }, (_, p) =>
				p === OWN ? -1 : held.entries(p).filter((e) => new DataView(e.key.buffer).getUint32(12) < first.length).length,
			),
		);
		expect(ask).toMatchObject({ build: "100", rows: carryBudget(LIMIT, N), accept: REPLY_LZ4 });
	});

	test("a last page of a few rows asks for a few", async () => {
		const held = corpus(LIMIT + 20, 6);
		const cuts = new PageCuts();
		await page(held, cuts, 0);
		const got = await page(held, cuts, LIMIT);
		expect(got.ranks).toEqual(held.page(LIMIT));
		expect((got.seen.asks[0] as CarryAsk).rows).toBe(6);
		// And leaves no cut: there is no page after it.
		expect((await page(held, cuts, 2 * LIMIT)).followed).toEqual({ known: false, carried: null });
	});

	test("rows large enough to be framed cross as a frame and come out as they were", async () => {
		const held = corpus(1_000, 7, 4_800);
		const cuts = new PageCuts();
		await page(held, cuts, 0);
		const got = await page(held, cuts, LIMIT);
		expect(got.slots).toEqual((await page(held, undefined, LIMIT)).slots);
		const { sent = 0, sentBytes = 0 } = got.followed?.carried ?? {};
		expect(sent).toBeGreaterThan(LIMIT);
		expect(sentBytes).toBeLessThan(sent * 1_000);
	});

	test("a page nobody wants any more is said to be, before a frame is undone, a cut kept or a row fetched", async () => {
		const held = corpus(1_000, 7, 4_800);
		const cuts = new PageCuts();
		await page(held, cuts, 0);
		const gather = async (offset: number, wanted: boolean) => {
			// One sibling sends no rows ahead, so that a page that goes on has some to fetch.
			const { clients, seen } = region(held, (p) => ({ old: p === 3 }));
			let undone = 0;
			let asked = 0;
			const shaping: GatherShaping = {
				...shapingWith(cuts),
				decodeLz4: (frame) => {
					undone++;
					return decode(frame);
				},
				stillWanted: async () => {
					asked++;
					return wanted;
				},
			};
			const got = await runTwoPhase(clients, { ...OPTS, offset }, shaping, noSleep, null, new KeyBudget());
			return {
				undone,
				asked,
				carried: seen.carried,
				fetches: seen.rows,
				discarded: got.discarded,
				rows: got.slots.length,
			};
		};
		const dropped = { undone: 0, asked: 1, carried: N - 2, fetches: 0, discarded: true as const, rows: 0 };
		expect(await gather(LIMIT, false)).toEqual(dropped);
		expect(cuts.find({ ...OPTS, offset: 2 * LIMIT }, [...Array(N).keys()])).toBeUndefined();
		expect(await gather(LIMIT, true)).toMatchObject({ undone: N - 2, asked: 1, fetches: 1, rows: LIMIT });
		expect(cuts.find({ ...OPTS, offset: 2 * LIMIT }, [...Array(N).keys()])).toBeDefined();
	});

	test("no row on the page keeps the section it came in", async () => {
		const held = corpus(1_000, 8, 480);
		const cuts = new PageCuts();
		await page(held, cuts, 0);
		const { followed } = await page(held, cuts, LIMIT);
		const rows = (followed?.carried?.rows ?? []).flatMap((ofOne) => Object.values(ofOne));
		expect(rows.length).toBeGreaterThan(100);
		for (const row of rows) expect(row.buffer.byteLength).toBe(row.byteLength);
	});
});

describe("a cut that is wrong, or whose rows are", () => {
	let quiet: ReturnType<typeof spyOn>;
	beforeEach(() => {
		quiet = spyOn(console, "warn").mockImplementation(() => {});
		return () => quiet.mockRestore();
	});

	/** The cut the page at `offset` finds is what `bend` makes of the right one. */
	const bent = (bend: (cut: PageCut) => PageCut) => {
		class Bent extends PageCuts {
			override find(opts: EngineSearchOptions, partitions: readonly number[]) {
				const cut = super.find(opts, partitions);
				return cut && bend(cut);
			}
		}
		return new Bent();
	};

	test("wherever it points, the page is the page and the rows that did not come are fetched", async () => {
		const draw = random(11);
		const held = corpus(1_400, 9);
		const bends: ((cut: PageCut) => PageCut)[] = [
			(cut) => ({ ...cut, taken: cut.taken.map(() => 0) }),
			(cut) => ({ ...cut, taken: cut.taken.map(() => 1_000_000) }),
			(cut) => ({ ...cut, taken: cut.taken.map((n) => Math.max(0, n - 40)) }),
			(cut) => ({ ...cut, taken: [...cut.taken].reverse() }),
			(cut) => ({ ...cut, taken: [] }),
			(cut) => ({ ...cut, left: 3 }),
			...Array.from({ length: 30 }, () => (cut: PageCut) => ({
				...cut,
				taken: cut.taken.map((n) => Math.max(0, n + Math.floor(draw() * 40) - 20)),
			})),
		];
		for (const bend of bends) {
			const cuts = bent(bend);
			for (const offset of [0, LIMIT, 2 * LIMIT]) {
				const got = await page(held, cuts, offset);
				expect(got.ranks).toEqual(held.page(offset));
				// Never more than the two rounds.
				expect(got.seen.keys + got.seen.rows).toBeLessThanOrEqual(2 * (N - 1));
			}
		}
	});

	test("a query whose order moved between two pages is answered in the order it is in now", async () => {
		const [was, is] = [corpus(1_400, 21), corpus(1_400, 22)];
		const cuts = new PageCuts();
		await page(was, cuts, 0);
		const got = await page(is, cuts, LIMIT);
		expect(got.asked).toBe(N - 1);
		expect(got.ranks).toEqual(is.page(LIMIT));
	});

	const spoils: [string, (c: CarriedRows) => CarriedRows][] = [
		["names other printings", (c) => ({ ...c, vpids: c.vpids.map((v) => v + 1) })],
		["starts elsewhere", (c) => ({ ...c, from: c.from + 1 })],
		["has fewer rows than printings", (c) => ({ ...c, packed: encodeRowPacket([new Uint8Array([123, 125])]) })],
		["is cut short", (c) => ({ ...c, packed: c.packed.slice(0, c.packed.byteLength - 3) })],
		["is empty", (c) => ({ ...c, packed: new Uint8Array() })],
		["says it is a frame and is not", (c) => ({ ...c, encoding: REPLY_LZ4 })],
		["is encoded in a way nobody asked for", (c) => ({ ...c, encoding: "zstd" as never })],
	];
	for (const [what, spoil] of spoils) {
		test(`rows that cannot be used are fetched: a section that ${what}`, async () => {
			const held = corpus(1_400, 10);
			for (const which of [(p: number) => p === 4, () => true]) {
				const cuts = new PageCuts();
				await page(held, cuts, 0);
				const got = await page(held, cuts, LIMIT, { part: (p) => (which(p) ? { spoil } : {}) });
				expect(got.ranks).toEqual(held.page(LIMIT));
				if (which(0)) expect(got.seen.rows).toBe(N - 1);
			}
		});
	}
	test("a frame that was damaged on the way is fetched too", async () => {
		const held = corpus(1_400, 10, 4_800);
		const cuts = new PageCuts();
		await page(held, cuts, 0);
		const spoil = (c: CarriedRows) => {
			expect(c.encoding).toBe(REPLY_LZ4);
			const packed = c.packed.slice();
			packed[packed.length >> 1] = (packed[packed.length >> 1] as number) ^ 0x55;
			return { ...c, packed };
		};
		const got = await page(held, cuts, LIMIT, { part: () => ({ spoil }) });
		expect(got.ranks).toEqual(held.page(LIMIT));
		expect(got.seen.rows).toBe(N - 1);
	});
});

describe("other builds", () => {
	test("siblings from before this answer with their keys, and their rows are fetched", async () => {
		const held = corpus(1_400, 12);
		for (const old of [(p: number) => p === 3, (p: number) => p % 2 === 0, () => true]) {
			const cuts = new PageCuts();
			for (const offset of [0, LIMIT, 2 * LIMIT]) {
				const got = await page(held, cuts, offset, { part: (p) => ({ old: old(p) }) });
				expect(got.ranks).toEqual(held.page(offset));
				expect(got.seen.rows).toBeLessThanOrEqual(N - 1);
			}
		}
	});

	test("a reply that does not name its rows' shape has nothing taken from it but keys", async () => {
		const held = corpus(1_400, 12);
		const cuts = new PageCuts();
		await page(held, cuts, 0);
		const { clients } = region(held);
		const reshaped: unknown[] = [];
		const quiet = spyOn(console, "warn").mockImplementation(() => {});
		const unnamed = clients.map((client, p) =>
			p !== 3
				? client
				: {
						...client,
						searchKeys: async (...args: Parameters<PartitionClient["searchKeys"]>) => {
							const { shape: _, ...reply } = await client.searchKeys(...args);
							expect(reply.carried).toBeDefined();
							return reply;
						},
					},
		);
		const shaping = {
			...shapingWith(cuts),
			reshape: (row: unknown) => {
				reshaped.push(row);
				return new Uint8Array();
			},
		};
		const got = await runTwoPhase(unnamed, { ...OPTS, offset: LIMIT }, shaping, noSleep, null, new KeyBudget());
		quiet.mockRestore();
		expect(got.slots.map((s) => JSON.parse(new TextDecoder().decode(s)).rank)).toEqual(held.page(LIMIT));
		expect(reshaped).toEqual([]);
	});

	test("after a publish the old build's cut brings no rows, and the page leaves one of the new", async () => {
		const [was, is] = [corpus(1_400, 13), corpus(1_400, 14)];
		const cuts = new PageCuts();
		await page(was, cuts, 0);
		const published = () => ({ builds: [200] });
		const got = await page(is, cuts, LIMIT, { part: published });
		expect(got.ranks).toEqual(is.page(LIMIT));
		expect([got.asked, got.seen.carried]).toEqual([N - 1, 0]);
		const after = await page(is, cuts, 2 * LIMIT, { part: published });
		expect(after.ranks).toEqual(is.page(2 * LIMIT));
		expect(after.seen.carried).toBe(N - 1);
	});

	test("a straggler asked again has its first answer's rows thrown away with it", async () => {
		const held = corpus(1_400, 15);
		const cuts = new PageCuts();
		await page(held, cuts, 0);
		// Partition 3 answers from the cut's build, with rows; the rest are on the next one.
		const spoil = (c: CarriedRows) => ({ ...c, packed: encodeRowPacket(c.vpids.map(() => new Uint8Array([110]))) });
		const got = await page(held, cuts, LIMIT, { part: (p) => ({ builds: p === 3 ? [100, 200] : [200], spoil }) });
		expect(got.seen.carried).toBe(1);
		expect(got.ranks).toEqual(held.page(LIMIT));
	});
});

describe("which page a cut is for", () => {
	const held = corpus(3_000, 16);
	const asks = async (cuts: PageCuts, offset: number, opts?: Partial<EngineSearchOptions>) => {
		const got = await page(held, cuts, offset, { opts });
		const limit = opts?.limit ?? LIMIT;
		expect(got.ranks).toEqual(Array.from({ length: limit }, (_, i) => offset + i));
		return got.asked > 0;
	};

	test("the next one of the same query, however often it is asked for, and no other", async () => {
		const cuts = new PageCuts();
		expect(await asks(cuts, 0)).toBe(false);
		expect(await asks(cuts, 2 * LIMIT)).toBe(false); // a page skipped
		expect(await asks(cuts, LIMIT)).toBe(true);
		expect(await asks(cuts, LIMIT)).toBe(true); // a retry
		expect(await asks(cuts, LIMIT + 1)).toBe(false);
		expect(await asks(cuts, 3 * LIMIT)).toBe(true); // left by the page that was skipped to
		expect(await asks(cuts, 0)).toBe(false); // back to the start
		for (const other of [
			{ filterTreeJson: '{"t":"Creature"}' },
			{ unique: "printing" },
			{ orderby: "cmc" },
			{ direction: "desc" },
			{ prefer: "oldest" },
			{ includeMultilingual: true },
			{ limit: 100 },
		]) {
			expect(await asks(cuts, LIMIT, other)).toBe(false);
		}
		expect(await asks(cuts, LIMIT, { fields: ["name", "cmc"], vouchedBuild: "100", measureGather: true })).toBe(true);
	});

	test("a query that widened by itself is followed by the next_page it was given", async () => {
		const wide = { part: () => ({ widened: true }) };
		const cuts = new PageCuts();
		await page(held, cuts, 0, wide);
		expect((await page(held, cuts, LIMIT, { ...wide, opts: { includeMultilingual: true } })).asked).toBe(N - 1);
		expect((await page(held, cuts, 2 * LIMIT, { ...wide, opts: { includeMultilingual: true } })).asked).toBe(N - 1);
		// The other way round nothing says the query widens without being told to.
		expect((await page(held, cuts, 3 * LIMIT, wide)).asked).toBe(0);
	});

	test("whichever object coordinates, of those sharing the isolate", async () => {
		const cuts = new PageCuts();
		await page(held, cuts, 0);
		const { clients, seen } = region(held, undefined, 3);
		const got = await runTwoPhase(
			clients,
			{ ...OPTS, offset: LIMIT },
			shapingWith(cuts),
			noSleep,
			null,
			new KeyBudget(),
		);
		expect(got.slots.map((s) => JSON.parse(new TextDecoder().decode(s)).rank)).toEqual(held.page(LIMIT));
		expect((seen.asks[0] as CarryAsk).from.map((from) => from < 0)).toEqual(
			Array.from({ length: N }, (_, p) => p === 3),
		);
		expect(seen.rows).toBeLessThan(4);
	});

	test("not of a gather over other partitions", async () => {
		const cuts = new PageCuts();
		const over = (n: number, offset: number) => {
			const { clients, seen } = region(held);
			const some = clients.slice(0, n);
			return runTwoPhase(some, { ...OPTS, offset }, shapingWith(cuts), noSleep, null, new KeyBudget()).then(
				() => seen.asks.filter(Boolean).length,
			);
		};
		await over(8, 0);
		expect(await over(7, LIMIT)).toBe(0);
		expect(await over(8, LIMIT)).toBe(8);
	});

	test("not where rows are merged in beside the streams", async () => {
		const cuts = new PageCuts();
		const artless = { rank: new Uint8Array([1]), key: keyOf(2_999), vpid: 0 };
		const { clients } = region(held, (p) => (p === 2 ? { artless } : {}));
		await runTwoPhase(clients, { ...OPTS, unique: "artwork" }, shapingWith(cuts), noSleep, null, new KeyBudget());
		expect(cuts.size).toBe(0);
	});

	test("not without somewhere to keep it: the rows and CSV shapes ask as they did", async () => {
		await page(held, undefined, 0);
		const got = await page(held, undefined, LIMIT);
		expect([got.asked, got.followed]).toEqual([0, undefined]);
	});

	test("not from the offset pages are sampled at, nor of a page sampled for want of room", async () => {
		const deep = corpus(10_700, 17);
		const cuts = new PageCuts();
		const quiet = spyOn(console, "warn").mockImplementation(() => {});
		await page(deep, cuts, 9_800);
		expect((await page(deep, cuts, 9_975)).asked).toBe(N - 1);
		// These partitions cannot sample, so the page past the offset falls back to every key: no cut
		// was left for it and it is not asked for rows.
		const past = await page(deep, cuts, 10_150);
		expect(past.ranks).toEqual(deep.page(10_150));
		expect([past.asked, past.followed]).toEqual([0, undefined]);
		class NoRoom extends KeyBudget {
			override take() {
				return null;
			}
		}
		await page(held, cuts, 0);
		const crowded = await page(held, cuts, LIMIT, { budget: new NoRoom() });
		expect(crowded.ranks).toEqual(held.page(LIMIT));
		expect(crowded.asked).toBe(0);
		quiet.mockRestore();
	});
});

describe("what it may keep and hold", () => {
	const cutAt = (next: number): PageCut => ({
		next,
		build: "1",
		multilingual: false,
		widened: false,
		partitions: [0, 1],
		taken: [next, 0],
		left: 9,
	});
	const query = (i: number, offset = 0) => ({ ...OPTS, filterTreeJson: `q${i}`, offset });

	test("so many queries, the least recently used of them dropped first", () => {
		const cuts = new PageCuts();
		for (let i = 0; i < CUT_QUERIES; i++) cuts.keep(query(i), cutAt(175));
		expect(cuts.find(query(0, 175), [0, 1])?.next).toBe(175);
		for (let i = 0; i < 5; i++) cuts.keep(query(100 + i), cutAt(175));
		expect(cuts.size).toBe(CUT_QUERIES);
		expect(cuts.find(query(0, 175), [0, 1])).toBeDefined();
		for (let i = 1; i <= 5; i++) expect(cuts.find(query(i, 175), [0, 1])).toBeUndefined();
		expect(cuts.find(query(6, 175), [0, 1])).toBeDefined();
	});

	test("so many cuts of one query, so that a few walks of it do not lose each other's place", () => {
		const cuts = new PageCuts();
		for (let i = 1; i <= CUTS_PER_QUERY + 2; i++) cuts.keep(query(0), cutAt(i * 175));
		const found = Array.from({ length: CUTS_PER_QUERY + 2 }, (_, i) => cuts.find(query(0, (i + 1) * 175), [0, 1]));
		expect(found.map((c) => c !== undefined)).toEqual([false, false, true, true, true, true]);
		// The same page cut again takes the place of its own cut.
		for (let i = 0; i < 9; i++) cuts.keep(query(0), { ...cutAt(1_050), left: i });
		expect(cuts.find(query(0, 1_050), [0, 1])?.left).toBe(8);
		expect(cuts.find(query(0, 525), [0, 1])).toBeDefined();
	});

	test("nothing of a query longer than a bound", () => {
		const cuts = new PageCuts();
		cuts.keep({ ...OPTS, filterTreeJson: "x".repeat(CUT_TREE_MAX) }, cutAt(175));
		cuts.keep({ ...OPTS, filterTreeJson: "x".repeat(CUT_TREE_MAX + 1) }, cutAt(175));
		expect(cuts.size).toBe(1);
	});

	test("room for the rows is asked for beside the keys, under a bound of its own", () => {
		const one = carriedBytes(N - 1);
		const budget = new KeyBudget();
		const leases = Array.from({ length: 40 }, () => budget.spare(one));
		const fit = Math.floor(AHEAD_BUDGET_BYTES / one);
		expect(leases.filter((l) => l !== null)).toHaveLength(fit);
		expect(budget.held).toBe(fit * one);
		for (const lease of leases) lease?.release();
		expect(budget.held).toBe(0);
		const full = new KeyBudget(1_000_000);
		full.hold(1_000_000 - one + 1);
		expect(full.spare(one)).toBeNull();
	});

	test("no page's keys are refused for rows sent ahead: with or without them, every answer is the same", () => {
		const draw = random(44);
		const [plain, beside] = [new KeyBudget(), new KeyBudget()];
		const leases: [KeyLease | null, KeyLease | null][] = [];
		const ahead: (KeyLease | null)[] = [];
		const answers = { taken: 0, refused: 0, displaced: 0 };
		let most = 0;
		for (let i = 0; i < 4_000; i++) {
			const [what, bytes] = [draw(), Math.floor(draw() * 9_000_000)];
			if (what < 0.3) ahead.push(beside.spare(carriedBytes(N - 1)));
			else if (what < 0.45) ahead.splice(Math.floor(draw() * ahead.length), 1)[0]?.release();
			else if (what < 0.7)
				for (const lease of leases.splice(Math.floor(draw() * leases.length), 1)[0] ?? []) lease?.release();
			else {
				const ask = (budget: KeyBudget) => (what < 0.95 ? budget.take(bytes, 1) : budget.admit(bytes));
				const full = plain.held + bytes <= 16_000_000 && beside.held + bytes > 16_000_000;
				const both: [KeyLease | null, KeyLease | null] = [ask(plain), ask(beside)];
				expect(both[1] === null).toBe(both[0] === null);
				answers[both[0] === null ? "refused" : "taken"]++;
				if (full) answers.displaced++;
				leases.push(both);
			}
			// Beyond what the keys come to alone, the rows and no more.
			expect(beside.held - plain.held).toBeLessThanOrEqual(AHEAD_BUDGET_BYTES);
			most = Math.max(most, beside.held - plain.held);
		}
		expect(most).toBeGreaterThan(AHEAD_BUDGET_BYTES - carriedBytes(N - 1));
		// Each of these happened, the last being where counting the rows would have answered otherwise.
		for (const times of Object.values(answers)) expect(times).toBeGreaterThan(20);
	});

	test("a second call to a sibling that has not answered has room of its own, or asks for keys alone", async () => {
		const budget = new KeyBudget();
		const calls = new CarryCalls(budget);
		const shaping: RowShaping = { shape: "cards", baseUrl: "", carry: { build: "1", from: [0], rows: 9 } };
		const asked: boolean[] = [];
		const send = (as = shaping) => {
			const { promise, resolve, reject } = Promise.withResolvers<void>();
			const sent = calls.send(as, (ask) => {
				asked.push(ask.carry !== undefined);
				return promise;
			});
			sent.catch(() => {});
			const settle = (how: () => void) => {
				how();
				return new Promise((done) => setTimeout(done, 0));
			};
			return { land: () => settle(resolve), fail: () => settle(() => reject(new Error("lost"))) };
		};
		// The first is the gather's own to make room for, and so is a retry of one that failed.
		await send().fail();
		const first = send();
		expect(budget.ahead).toBe(0);
		const hedge = send();
		expect(budget.ahead).toBe(carriedBytes(1));
		await hedge.land();
		expect(budget.ahead).toBe(carriedBytes(1)); // the first is still to come
		const rest = budget.spare(AHEAD_BUDGET_BYTES - carriedBytes(1));
		const another = send();
		expect(budget.ahead).toBe(AHEAD_BUDGET_BYTES);
		await another.land();
		await first.land();
		expect(budget.ahead).toBe(AHEAD_BUDGET_BYTES - carriedBytes(1));
		rest?.release();
		await send(keysAlone(shaping)).land();
		expect(budget.held).toBe(0);
		expect(asked).toEqual([true, true, true, false, false]);
	});

	test("a call that throws before it is sent leaves nothing behind", async () => {
		const budget = new KeyBudget();
		const calls = new CarryCalls(budget);
		const shaping: RowShaping = { shape: "cards", baseUrl: "", carry: { build: "1", from: [0], rows: 9 } };
		const broken = () => {
			throw new Error("no stub");
		};
		// Alone it is not counted as out, so the next call is still the first.
		expect(() => calls.send(shaping, broken)).toThrow("no stub");
		const { promise, resolve } = Promise.withResolvers<void>();
		const first = calls.send(shaping, () => promise);
		expect(budget.ahead).toBe(0);
		// As a hedge it gives its own room back at once, and no other's.
		const hedge = calls.send(shaping, () => promise);
		expect(() => calls.send(shaping, broken)).toThrow("no stub");
		expect(budget.ahead).toBe(carriedBytes(1));
		resolve();
		await Promise.all([first, hedge]);
		expect(budget.held).toBe(0);
	});

	test("a group given up on but still out, and a sibling of it a build behind: no second ask for its rows", async () => {
		const held = corpus(1_400, 19);
		const cuts = new PageCuts();
		await page(held, cuts, 0);
		const budget = new KeyBudget();
		// All the room there is but the gather's own.
		const others = budget.spare(AHEAD_BUDGET_BYTES - carriedBytes(N - 1));
		const { clients, seen } = region(held, (p) => (p === 7 ? { builds: [99, 100] } : {}));
		const { promise: pending, resolve: land } = Promise.withResolvers<void>();
		const split = splitClients(
			clients,
			[5, 6, 7, 8, 10, 11],
			(_opts, _inline, _shaping, sent) => {
				sent?.(pending);
				return Promise.reject(new Error("no answer in time"));
			},
			() => {},
		);
		const run = runTwoPhase(split, { ...OPTS, offset: LIMIT }, shapingWith(cuts), noSleep, null, budget);
		expect(budget.spare(1)).toBeNull();
		const ranks = (await run).slots.map((s) => JSON.parse(new TextDecoder().decode(s)).rank as number);
		expect(ranks).toEqual(held.page(LIMIT));
		// Eleven siblings and partition 7 again; rows of the five the group was not asked for.
		expect(seen.keys).toBe(N);
		expect(seen.asks.filter(Boolean)).toHaveLength(5);
		expect(seen.carried).toBe(5);
		// The group's rows may still come, to the room the gather has for them.
		expect(budget.ahead).toBe(AHEAD_BUDGET_BYTES);
		land();
		await new Promise((resolve) => setTimeout(resolve, 0));
		others?.release();
		expect(budget.held).toBe(0);
	});

	describe("a page that comes while another's rows are on their way is gathered as if they were not", () => {
		// Pages 25 and 50 are 5.25 MB and 10.5 MB of keys: together 0.25 MB short of the isolate's room,
		// which is less than the rows page 25 has sent ahead.
		const [P25, P50] = [24 * LIMIT, 49 * LIMIT];
		const EVEN = corpus(16_800, 0, 40, (r) => r % N);
		// Each half of the order in half of the partitions, so that a share is twice what is asked for.
		const SKEWED = corpus(16_800, 0, 40, (r) => (r % 6) + (r < 8_400 ? 0 : 6));

		/** Page 25 with sibling 5's keys kept back until page 50 is done, page 50 beside it, and what they
		 * took between them. `fail`: another sibling of page 25 is broken. */
		async function overlap(held: Corpus, { hinted = true, old = 0, fail = false } = {}) {
			const cuts = hinted ? new PageCuts() : undefined;
			await page(held, cuts, P25 - LIMIT);
			const budget = new KeyBudget();
			const { promise: landing, resolve: land } = Promise.withResolvers<void>();
			const part = (p: number) => ({ old: p < old });
			const [slow, beside] = [region(held, part), region(held, part)];
			const late = slow.clients.map((client, p) => ({
				...client,
				searchKeys: async (...args: Parameters<PartitionClient["searchKeys"]>) => {
					if (fail && p === 2) throw new Error("partition is out of order");
					const reply = await client.searchKeys(...args);
					if (p === 5) await landing;
					return reply;
				},
			}));
			const ranks = async (clients: PartitionClient[], offset: number) => {
				const got = await runTwoPhase(clients, { ...OPTS, offset }, shapingWith(cuts), noSleep, null, budget);
				return got.slots.map((s) => (JSON.parse(new TextDecoder().decode(s)) as { rank: number }).rank);
			};
			const first = ranks(late, P25);
			const failed = fail ? expect(first).rejects.toThrow("partition is out of order") : undefined;
			await failed;
			const out = budget.held;
			expect(await ranks(beside.clients, P50)).toEqual(held.page(P50));
			// Page 50 has given back what it held, and page 25 has a call out.
			expect(budget.held).toBe(out);
			expect(out).toBe(keyBytes(N * (P25 + LIMIT)) + (hinted ? carriedBytes(N - 1) : 0));
			land();
			if (!fail) expect(await first).toEqual(held.page(P25));
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(budget.held).toBe(0);
			const calls = ({ seen }: typeof slow) => [seen.keys, seen.rows];
			return { p25: calls(slow), p50: calls(beside) };
		}

		for (const [what, held, rows, ahead] of [
			["spread evenly", EVEN, [11, 11], 0],
			["in half of the partitions", SKEWED, [6, 5], 6],
		] as const) {
			test(`its rows ${what}`, async () => {
				expect(await overlap(held, { hinted: false })).toEqual({ p25: [11, rows[0]], p50: [11, rows[1]] });
				expect(await overlap(held)).toEqual({ p25: [11, ahead], p50: [11, rows[1]] });
			});
		}

		test("beside siblings on the build before, some or all", async () => {
			expect(await overlap(EVEN, { old: 6 })).toEqual({ p25: [11, 6], p50: [11, 11] });
			expect(await overlap(EVEN, { old: N })).toEqual({ p25: [11, 11], p50: [11, 11] });
		});

		test("after the other has failed with a call still out", async () => {
			expect((await overlap(EVEN, { fail: true })).p50).toEqual([11, 11]);
		});
	});

	test("sixteen walks at once: the pages past the room are gathered in two rounds, and all are right", async () => {
		const walks = Array.from({ length: 16 }, (_, i) => corpus(1_000, 30 + i));
		const cuts = new PageCuts();
		const opts = (i: number) => ({ filterTreeJson: `walk ${i}` });
		for (const [i, held] of walks.entries()) await page(held, cuts, 0, { opts: opts(i) });
		const budget = new KeyBudget();
		let most = 0;
		const got = await Promise.all(
			walks.map(async (held, i) => {
				const { clients, seen } = region(held);
				const run = runTwoPhase(
					clients,
					{ ...OPTS, ...opts(i), offset: LIMIT },
					shapingWith(cuts),
					noSleep,
					null,
					budget,
				);
				most = Math.max(most, budget.held);
				const ranks = (await run).slots.map((s) => JSON.parse(new TextDecoder().decode(s)).rank as number);
				expect(ranks).toEqual(held.page(LIMIT));
				return seen.asks.some(Boolean);
			}),
		);
		expect(got.filter(Boolean)).toHaveLength(Math.floor(AHEAD_BUDGET_BYTES / carriedBytes(N - 1)));
		expect(most).toBeLessThanOrEqual(KEY_BUDGET_BYTES);
		expect(budget.held).toBe(0);
	});

	test("a gather that fails gives the room back when its last call has landed", async () => {
		const held = corpus(1_400, 18);
		const cuts = new PageCuts();
		await page(held, cuts, 0);
		const budget = new KeyBudget();
		const { clients } = region(held);
		const { promise: landing, resolve: land } = Promise.withResolvers<void>();
		const broken = clients.map((client, p) => ({
			...client,
			searchKeys: async (...args: Parameters<PartitionClient["searchKeys"]>) => {
				if (p === 2) throw new Error("partition is out of order");
				if (p === 5) await landing;
				return client.searchKeys(...args);
			},
		}));
		const run = runTwoPhase(broken, { ...OPTS, offset: LIMIT }, shapingWith(cuts), noSleep, null, budget);
		await expect(run).rejects.toThrow("partition is out of order");
		expect(budget.held).toBeGreaterThan(carriedBytes(N - 1));
		land();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(budget.held).toBe(0);
		// The cut is still there for the retry.
		expect((await page(held, cuts, LIMIT)).asked).toBe(N - 1);
	});
});

describe("a partition's half", () => {
	const entries = Array.from({ length: 50 }, (_, i) => ({ key: new Uint8Array(3 + (i % 5)), vpid: 900 + i }));
	const packed = encodeKeyPacket({ total: 400, entries });
	const ask: CarryAsk = { build: "100", from: [-1, 10], rows: 5 };
	const storeKey = "card-store-v1-100-p1.store";
	const none = () => {
		throw new Error("nothing was to be read");
	};
	const rowsOf = (vpids: number[]) => encodeRowPacket(vpids.map((v) => new TextEncoder().encode(String(v))));

	test("the printings at the ranks asked for, clipped to the keys there are", () => {
		const every = [...decodeKeyPacket(packed).entries].map((e) => e.vpid);
		for (const [from, count] of [
			[0, 5],
			[10, 5],
			[47, 9],
			[50, 3],
			[900, 3],
		] as const) {
			expect(vpidsAt(packed, from, count)).toEqual(every.slice(from, from + count));
		}
	});

	test("sends them raw when it was not told of an encoding or they are few", () => {
		const sent = carryRows(ask, 1, storeKey, packed, rowsOf, none) as CarriedRows;
		expect(sent).toEqual({ from: 10, vpids: [910, 911, 912, 913, 914], packed: rowsOf([910, 911, 912, 913, 914]) });
		expect(carryRows({ ...ask, accept: REPLY_LZ4 }, 1, storeKey, packed, rowsOf, none)).toEqual(sent);
	});

	test("reads nothing when the ask is not for it: another build, itself, no name, past its keys", () => {
		expect(carryRows({ ...ask, build: "99" }, 1, storeKey, packed, none, none)).toBeUndefined();
		for (const p of [0, 7, undefined]) expect(carryRows(ask, p, storeKey, packed, none, none)).toBeUndefined();
		expect(carryRows({ ...ask, from: [0, 50] }, 1, storeKey, packed, none, none)).toBeUndefined();
	});

	test("never reads more rows than the bound, nor sends more bytes", () => {
		const read: number[] = [];
		const big = (vpids: number[]) => {
			read.push(vpids.length);
			return new Uint8Array(CARRY_MAX_BYTES + 1);
		};
		expect(carryRows({ ...ask, from: [0, 0], rows: 1e9 }, 1, storeKey, packed, big, none)).toBeUndefined();
		expect(read).toEqual([CARRY_MAX_ROWS]);
	});

	test("how many rows a share is worth", () => {
		expect(carryBudget(175, 12)).toBe(26);
		expect(carryBudget(20, 12)).toBe(6);
		expect(carryBudget(1, 12)).toBe(1);
		// Too few partitions to have the calls to save, and nothing to send.
		for (const [rows, n] of [
			[175, 1],
			[175, 4],
			[0, 12],
			[-5, 12],
		] as const) {
			expect(carryBudget(rows, n)).toBe(0);
		}
	});
});

// Only for the type of what crosses: a shaping with every ask it can carry is plain data.
test("an ask survives the RPC's clone", () => {
	const asked: RowShaping = {
		shape: "cards",
		baseUrl: "",
		carry: { build: "1", from: [-1, 3], rows: 26, accept: REPLY_LZ4 },
	};
	expect(structuredClone(asked)).toEqual(asked);
});
