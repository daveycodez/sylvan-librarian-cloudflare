// deep-page.ts: a page far into a query, gathered from a sample of the keys and the windows it points
// at. The page must be the page the whole key streams give, whatever the streams look like, and what
// the coordinator is sent must not grow with the offset. That second part is the reason it exists: one
// page past 10,000 of every printing in every language was 50MB of keys in one object.

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
	FEW_KEY_BYTES,
	KEY_LEASE_MS,
	KEY_SAMPLES,
	KeyBudget,
	type KeyRanks,
	keyBytes,
	PAST_ANY_CORPUS,
	PHASE_ONE_DEADLINE_MS,
	planWindows,
	type SampledKeys,
	sampleKeys,
} from "../../src/engine/deep-page";
import {
	type ArtlessCandidate,
	compareKeys,
	DEEP_OFFSET_PROBE,
	decodeKeyPacket,
	encodeKeyPacket,
	encodeRowPacket,
	type GatheredPage,
	type KeyEntry,
	type PartitionClient,
	ROWS_GATHER,
	type RowShaping,
	runTwoPhase,
	type SearchKeysReply,
	type SharedCandidate,
} from "../../src/engine/gather";
import { SIBLING_CALL_DEADLINE_MS } from "../../src/engine/remote-engine";
import type { EngineSearchOptions } from "../../src/engine/types";

const OPTS: EngineSearchOptions = {
	filterTreeJson: "{}",
	unique: "artwork",
	prefer: "default",
	orderby: "name",
	direction: "asc",
	limit: 175,
	offset: 0,
	fields: ["name"],
};

/** Every page by sample, however early or small. */
class NoRoom extends KeyBudget {
	override take() {
		return null;
	}
}
const NO_ROOM = () => new NoRoom();
const text = (page: GatheredPage) => page.slots.map((s) => new TextDecoder().decode(s));
const noSleep = async () => {};

/** One partition: what it holds, in its own order, and what it is beside that. */
interface Part {
	entries: KeyEntry[];
	artless?: ArtlessCandidate;
	shared?: SharedCandidate[];
	/** A build before sampling: ignores the ask for one, and for a window. */
	old?: boolean;
	/** A build that samples and ignores the ask for a window. */
	noWindows?: boolean;
	build?: number;
	/** The key each of these vpids is answered with in the end, as the engine's stand-ins are: swapped
	 * in AFTER the page is cut, which is then put back in order (card_engine prefer_plain_sibling_rep). */
	standIns?: Map<number, Uint8Array>;
}

/** The engine's answer to a page of `part`: what query_keys sends the keys of. */
function pageOf(part: Part, offset: number, limit: number): KeyEntry[] {
	const cut = part.entries.slice(offset, offset + limit);
	const { standIns } = part;
	if (!standIns) return cut;
	return cut
		.map((e) => ({ vpid: e.vpid, key: standIns.get(e.vpid) ?? e.key }))
		.sort((a, b) => compareKeys(a.key, b.key));
}

/** query_key_ranks: some of the keys of the page at zero. */
const ranked =
	(part: Part, ran: (written: number) => void = () => {}) =>
	(limit: number, { from, to }: KeyRanks, samples: number): Uint8Array => {
		const page = pageOf(part, 0, limit);
		const step = samples === 0 ? 1 : Math.max(1, Math.ceil(page.length / samples));
		const entries = page.slice(from, to).filter((_, i) => i % step === 0);
		ran(entries.length);
		return packetOf(part, entries);
	};
const packetOf = (part: Part, entries: KeyEntry[], inlineRows: Uint8Array[] = []) =>
	encodeKeyPacket({
		total: part.entries.length,
		entries,
		inlineRows,
		...(part.artless ? { artless: part.artless } : {}),
		...(part.shared ? { shared: part.shared } : {}),
	});

const rowOf = (p: number, vpid: number) => new TextEncoder().encode(`"p${p}v${vpid}"`);

/** What crossed to the coordinator, call by call. */
interface Call {
	p: number;
	/** `total` is the one-key ask, `window` a deep page's second, `keys` every key up to the page. */
	kind: "total" | "sample" | "window" | "keys" | "rows";
	limit: number;
	/** Times the engine ran the query for it, and keys it wrote. */
	ran: number;
	written: number;
	bytes: number;
}

function clientsOf(parts: Part[], calls: Call[] = [], before: (call: Call) => Promise<void> | void = () => {}) {
	return parts.map((part, p): PartitionClient => {
		return {
			async searchKeys(opts, inline, shaping: RowShaping): Promise<SearchKeysReply> {
				const sample = part.old ? undefined : shaping.sample;
				const ranks = part.old || part.noWindows ? undefined : shaping.ranks;
				const kind = sample ? "sample" : ranks ? "window" : opts.offset + opts.limit === 1 ? "total" : "keys";
				const call: Call = { p, kind, limit: ranks ? ranks.to - ranks.from : opts.limit, ran: 0, written: 0, bytes: 0 };
				calls.push(call);
				await before(call);
				const query = ranked(part, (written) => {
					call.ran++;
					call.written += written;
				});
				const answer = sample
					? sampleKeys(query, sample)
					: ranks
						? { packed: query(ranks.keys, ranks, 0), ranked: true as const }
						: { packed: query(opts.limit, { from: 0, to: 0xffff_ffff }, 0) };
				if (inline > 0) {
					const page = pageOf(part, 0, opts.limit);
					const rows = page.slice(0, inline).map((e) => rowOf(p, e.vpid));
					answer.packed = packetOf(part, page, rows);
				}
				call.bytes = answer.packed.byteLength;
				return {
					...answer,
					storeKey: `card-store-v1-${part.build ?? 7}-p${p}.store`,
					sortKeyVersion: 1,
					shape: shaping.shape,
				};
			},
			async fetchRows(vpids, _fields, storeKey, shaping) {
				const call: Call = { p, kind: "rows", limit: vpids.length, ran: 0, written: 0, bytes: 0 };
				calls.push(call);
				await before(call);
				if (storeKey !== `card-store-v1-${part.build ?? 7}-p${p}.store`) throw new Error("generation mismatch");
				const rows = vpids.map((v) => rowOf(p, v));
				return { rowsBytes: encodeRowPacket(rows), shape: shaping.shape };
			},
		};
	});
}

/** A key that sorts by `n`, of a length that depends on it, as real ones' do. */
const keyOf = (n: number, tail = 0): Uint8Array => {
	const key = new Uint8Array(8 + (n % 5));
	const view = new DataView(key.buffer);
	view.setUint32(0, n);
	view.setUint32(4, tail);
	return key;
};

/** `count` keys of partition `p` of `n`, dealt evenly. */
const dealt = (p: number, n: number, count: number): Part => ({
	entries: Array.from({ length: count }, (_, i) => ({ key: keyOf(i * n + p), vpid: i })),
});

/** The page as the whole of every stream gives it: what an unsampled gather answers. */
const reference = (parts: Part[], opts: EngineSearchOptions) =>
	runTwoPhase(clientsOf(parts.map((p) => ({ ...p, old: true }))), opts, ROWS_GATHER, noSleep, null, NO_ROOM());

let warn: ReturnType<typeof spyOn>;
beforeEach(() => {
	warn = spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
	warn.mockRestore();
});

describe("a sampled page is the page", () => {
	/** Deterministic, so a failure names itself. */
	const random = (seed: number) => () => {
		seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
		return (seed >>> 8) / 2 ** 24;
	};

	test("for streams of any shape, ties, candidates and all, at any offset", async () => {
		let sampledPages = 0;
		for (let seed = 1; seed <= 60; seed++) {
			const r = random(seed);
			const int = (n: number) => Math.floor(r() * n);
			const spread = [40, 3_000, 2 ** 30][int(3)] as number;
			const parts = Array.from({ length: 1 + int(12) }, (): Part => {
				// Empty, tiny, and far larger than its siblings; clustered, so streams do not interleave evenly.
				const count = [0, int(20), 300 + int(400), 2_000 + int(1_500)][int(4)] as number;
				const base = int(spread);
				const keys = Array.from({ length: count }, () => keyOf(int(2) ? int(spread) : base + int(50), int(3)));
				const entries = keys.sort(compareKeys).map((key, vpid) => ({ key, vpid }));
				const candidate = (vpid: number): ArtlessCandidate => ({
					rank: keyOf(int(spread)),
					key: keyOf(int(spread)),
					vpid,
				});
				return {
					entries,
					...(int(2) ? { artless: candidate(90_000) } : {}),
					// A row in ten answered under another key than the one it was ordered by.
					...(int(2) && count > 0
						? {
								standIns: new Map(
									Array.from({ length: count / 10 }, () => [int(count), keyOf(int(spread), int(3))] as const),
								),
							}
						: {}),
					...(int(2)
						? {
								shared: Array.from({ length: 1 + int(40) }, (_, i) => ({
									art: new Uint8Array(16).fill(int(60)),
									...candidate(91_000 + i),
								})),
							}
						: {}),
				};
			});
			const { total } = await reference(parts, { ...OPTS, offset: 1, limit: 1 });
			for (const offset of [1, int(total + 1), int(total + 1), Math.max(1, total - 3), total, total + 5]) {
				if (offset === 0) continue;
				const opts = { ...OPTS, offset, limit: 1 + int(200) };
				const calls: Call[] = [];
				const page = await runTwoPhase(clientsOf(parts, calls), opts, ROWS_GATHER, noSleep, null, NO_ROOM());
				const want = await reference(parts, opts);
				expect({ seed, offset, total: page.total, rows: text(page) }).toEqual({
					seed,
					offset,
					total: want.total,
					rows: text(want),
				});
				if (calls.some((c) => c.kind === "window")) sampledPages++;
			}
		}
		// Neither the guard nor the old road answered for it.
		expect(warn).not.toHaveBeenCalled();
		expect(sampledPages).toBeGreaterThan(100);
	});

	test("a row the engine moves after cutting its page is where the whole page has it", async () => {
		// Local row 1,500 of partition 3 is answered under a key that belongs at rank 1,001: inside a
		// window that a request for those ranks alone, cut before the stand-in, would not find it in.
		const parts = Array.from({ length: 12 }, (_, p) => dealt(p, 12, 2_000));
		(parts[3] as Part).standIns = new Map([[1_500, keyOf(1_000 * 12 + 3, 1)]]);
		const opts = { ...OPTS, offset: 12_000 };
		const calls: Call[] = [];
		const page = await runTwoPhase(clientsOf(parts, calls), opts, ROWS_GATHER, noSleep);
		expect(text(page)).toContain('"p3v1500"');
		expect(text(page)).toEqual(text(await reference(parts, opts)));
		expect(calls.some((c) => c.kind === "window")).toBe(true);
		expect(calls.some((c) => c.kind === "keys")).toBe(false);
		expect(warn).not.toHaveBeenCalled();
	});

	test("a row kept apart from the streams does not push a key out of its window", async () => {
		// Every candidate sorts first, so each stands before the page and in no partition's ranks.
		const shared = Array.from({ length: 300 }, (_, i) => {
			const art = new Uint8Array(16);
			new DataView(art.buffer).setUint32(0, i);
			return { art, rank: new Uint8Array([0]), key: new Uint8Array([0, i >> 8, i & 255]), vpid: 90_000 + i };
		});
		const parts = [{ ...dealt(0, 2, 6_000), shared }, dealt(1, 2, 6_000)];
		for (let offset = 5_000; offset < 5_060; offset++) {
			const opts = { ...OPTS, offset, limit: 10 };
			const page = await runTwoPhase(clientsOf(parts), opts, ROWS_GATHER, noSleep, null, NO_ROOM());
			expect(text(page)).toEqual(text(await reference(parts, opts)));
		}
	});
});

describe("what a sampled page costs", () => {
	const N = 12;
	// Every printing in every language is 44,000 a partition.
	const parts = Array.from({ length: N }, (_, p) => dealt(p, N, 20_000));
	const kinds = (calls: Call[]) => {
		const count: Partial<Record<Call["kind"], number>> = {};
		for (const { kind } of calls) count[kind] = (count[kind] ?? 0) + 1;
		return count;
	};

	test("the keys written do not grow with the offset, and no round is added to a deep page's", async () => {
		for (const offset of [DEEP_OFFSET_PROBE, 120_050, 239_900]) {
			const calls: Call[] = [];
			const page = await runTwoPhase(clientsOf(parts, calls), { ...OPTS, offset }, ROWS_GATHER, noSleep);
			expect(text(page)).toEqual(
				Array.from({ length: Math.min(175, 240_000 - offset) }, (_, i) => {
					const rank = offset + i;
					return `"p${rank % N}v${Math.floor(rank / N)}"`;
				}),
			);
			expect(Object.keys(kinds(calls)).sort()).toEqual(["rows", "sample", "window"]);
			// One sample, at most one window and one ask for rows, of each partition.
			for (const kind of ["sample", "window", "rows"]) {
				const asked = calls.filter((c) => c.kind === kind).map((c) => c.p);
				expect(new Set(asked).size).toBe(asked.length);
			}
			const step = Math.ceil(Math.min(20_000, offset + 175) / KEY_SAMPLES);
			// In the engines too, not only on the wire. The whole streams up to here are `offset` keys.
			const written = calls.reduce((sum, c) => sum + c.written, 0);
			expect(written).toBeLessThanOrEqual(N * KEY_SAMPLES + 175 + 2 * (N + 1) * step);
			for (const call of calls.filter((c) => c.kind !== "rows")) expect(call.ran).toBe(1);
		}
	});

	test("a page past the end is one run of the query a partition, and few keys", async () => {
		const calls: Call[] = [];
		const page = await runTwoPhase(clientsOf(parts, calls), { ...OPTS, offset: 240_000 }, ROWS_GATHER, noSleep);
		expect(page).toEqual({ total: 240_000, slots: [], acquireMs: 0, widened: false, builtAt: "7" });
		expect(kinds(calls)).toEqual({ sample: N });
		expect(calls.map((c) => c.ran)).toEqual(Array(N).fill(1));
		expect(calls.reduce((sum, c) => sum + c.written, 0)).toBeLessThanOrEqual(N * KEY_SAMPLES);
	});

	test("a page past any corpus, or of no rows, is asked for its total alone: one key a partition", async () => {
		for (const over of [
			{ offset: PAST_ANY_CORPUS },
			{ offset: 0xffff_ffff },
			{ offset: 12_000, limit: 0 },
			{ limit: 0 },
		]) {
			const calls: Call[] = [];
			const page = await runTwoPhase(clientsOf(parts, calls), { ...OPTS, ...over }, ROWS_GATHER, noSleep);
			expect(page).toEqual({ total: 240_000, slots: [], acquireMs: 0, widened: false, builtAt: "7" });
			expect(kinds(calls)).toEqual({ total: N });
			expect(calls.reduce((sum, c) => sum + c.written, 0)).toBe(N);
		}
	});

	test("a query whose samples are all its keys is asked nothing more", async () => {
		const few = Array.from({ length: N }, (_, p) => dealt(p, N, 200));
		const calls: Call[] = [];
		const opts = { ...OPTS, offset: 1_000 };
		const page = await runTwoPhase(clientsOf(few, calls), opts, ROWS_GATHER, noSleep, null, NO_ROOM());
		expect(text(page)).toEqual(text(await reference(few, opts)));
		expect(kinds(calls).window).toBeUndefined();
	});
});

describe("a partition's sample", () => {
	const part = { ...dealt(0, 1, 5_000), artless: { rank: new Uint8Array([1]), key: new Uint8Array([2]), vpid: 3 } };

	test("is every step-th key, with the true total and the candidates, in one run", () => {
		let ran = 0;
		const { packed, sampled } = sampleKeys(
			ranked(part, () => ran++),
			{ keys: 1_000_000, samples: 256 },
		);
		expect([sampled.step, ran]).toEqual([20, 1]);
		const packet = decodeKeyPacket(packed);
		expect([...packet.entries].map((e) => e.vpid)).toEqual(Array.from({ length: 250 }, (_, i) => i * 20));
		expect([packet.total, packet.artless?.vpid]).toEqual([5_000, 3]);
	});

	test("reaches no further than the page could", () => {
		const { packed, sampled } = sampleKeys(ranked(part), { keys: 1_024, samples: 256 });
		expect(sampled).toEqual({ step: 4 });
		expect(decodeKeyPacket(packed).entries.length).toBe(256);
		expect(decodeKeyPacket(packed).total).toBe(5_000);
	});

	test("an engine that samples by another step is an error, not a wrong page", () => {
		const other = (limit: number, ranks: KeyRanks) => ranked(part)(limit, ranks, 100);
		expect(() => sampleKeys(other, { keys: 5_000, samples: 256 })).toThrow(/key sample: 100 keys/);
	});

	test("windows never leave out more than comes before the page", () => {
		const packets = [900, 40, 0, 3_000].map((n, p): SampledKeys => {
			const got = sampleKeys(ranked(dealt(p, 4, n)), { keys: 1_000, samples: 32 });
			return { packet: decodeKeyPacket(got.packed), step: got.sampled.step };
		});
		const windows = planWindows(packets, 800, 200, 0);
		expect(windows.reduce((sum, w) => sum + w.from, 0)).toBeLessThanOrEqual(800);
		expect(windows[2]).toEqual({ from: 0, to: 0, whole: true });
		for (const w of windows) expect(w.to).toBeLessThanOrEqual(1_000);
	});
});

describe("when the partitions do not cooperate", () => {
	const N = 4;
	const COUNT = 6_000;
	const build = (over: Partial<Part> = {}) => Array.from({ length: N }, (_, p) => ({ ...dealt(p, N, COUNT), ...over }));
	const opts = { ...OPTS, offset: 12_000 };
	const want = Array.from({ length: 175 }, (_, i) => `"p${i % N}v${3_000 + Math.floor(i / N)}"`);

	test("one on the previous build: every key is asked for, as that build's gather did", async () => {
		const parts = build();
		(parts[2] as Part).old = true;
		const calls: Call[] = [];
		expect(text(await runTwoPhase(clientsOf(parts, calls), opts, ROWS_GATHER, noSleep))).toEqual(want);
		expect(calls.filter((c) => c.kind === "keys")).toHaveLength(N);
	});

	test("one that sampled and is then answered for by an older build sends one key, not the prefix", async () => {
		for (const lost of ["old", "noWindows"] as const) {
			const parts = build();
			const calls: Call[] = [];
			const clients = clientsOf(parts, calls, (call) => {
				if (call.kind === "sample" && call.p === 2) (parts[2] as Part)[lost] = true;
			});
			expect(text(await runTwoPhase(clients, opts, ROWS_GATHER, noSleep))).toEqual(want);
			// Before every key was asked for on purpose, and charged for, partition 2 was asked for a window.
			const answer = calls.filter((c) => c.p === 2).find((c) => c.kind === "total");
			expect(answer?.written).toBe(1);
			expect(calls.filter((c) => c.kind === "keys")).toHaveLength(N);
		}
		expect(warn).not.toHaveBeenCalled();
	});

	test("a publish between the two rounds: sampled again, on the new build", async () => {
		const parts = build();
		const calls: Call[] = [];
		const clients = clientsOf(parts, calls, (call) => {
			if (call.kind === "window") for (const part of parts) part.build = 8;
		});
		const page = await runTwoPhase(clients, opts, ROWS_GATHER, noSleep);
		expect(text(page)).toEqual(want);
		expect(page.builtAt).toBe("8");
		expect(calls.filter((c) => c.kind === "sample")).toHaveLength(2 * N);
	});

	test("a build the caller cannot use is said before a window is asked for", async () => {
		const calls: Call[] = [];
		const page = await runTwoPhase(clientsOf(build(), calls), opts, { ...ROWS_GATHER, onlyBuild: "6" }, noSleep);
		expect([page.builtAt, page.slots]).toEqual(["7", []]);
		expect(calls).toHaveLength(N);
	});

	test("a window that is not of the order sampled is noticed, and the page is still right", async () => {
		const parts = build();
		const calls: Call[] = [];
		const clients = clientsOf(parts, calls);
		const honest = clients[1] as PartitionClient;
		clients[1] = {
			...honest,
			searchKeys: (o, inline, shaping) =>
				honest.searchKeys(
					o,
					inline,
					shaping.ranks
						? { ...shaping, ranks: { ...shaping.ranks, from: shaping.ranks.from + 1, to: shaping.ranks.to + 1 } }
						: shaping,
				),
		};
		expect(text(await runTwoPhase(clients, opts, ROWS_GATHER, noSleep))).toEqual(want);
		expect(warn.mock.calls.flat().join()).toContain("partition 1's keys");
	});
});

describe("the isolate's room for keys", () => {
	const N = 12;
	const parts = Array.from({ length: N }, (_, p) => dealt(p, N, 2_000));
	const MID = { ...OPTS, offset: 9_800 };
	const rowsAt = (offset: number) =>
		Array.from({ length: 175 }, (_, i) => `"p${(offset + i) % N}v${Math.floor((offset + i) / N)}"`);
	/** How the page was gathered. */
	const road = (calls: Call[]) => (calls.some((c) => c.kind === "sample") ? "sampled" : "whole");
	const gather = (clients: PartitionClient[], opts: EngineSearchOptions, budget: KeyBudget) =>
		runTwoPhase(clients, opts, ROWS_GATHER, noSleep, null, budget);
	/** Turns of the event loop: everything that can settle has. */
	const turns = () => new Promise((resolve) => setTimeout(resolve, 5));
	const SMALL = keyBytes(1);

	test("is taken, refused, given back once, and taken back from a gather that never returned", () => {
		let now = 0;
		const budget = new KeyBudget(16_000_000, () => now);
		const first = budget.take(12_000_000, SMALL);
		expect(first).not.toBeNull();
		expect(budget.take(12_000_000, SMALL)).toBeNull();
		first?.release();
		first?.release();
		expect(budget.held).toBe(0);
		expect(budget.take(12_000_000, SMALL)).not.toBeNull(); // and never given back
		now = KEY_LEASE_MS - 1;
		expect(budget.take(12_000_000, SMALL)).toBeNull();
		now = KEY_LEASE_MS;
		expect(budget.take(12_000_000, SMALL)).not.toBeNull();
	});

	test("has one page over it at most, however many ask", () => {
		const budget = new KeyBudget(16_000_000);
		budget.hold(1_000_000);
		const over = budget.admit(50_000_000);
		expect(over).not.toBeNull();
		expect(budget.admit(50_000_000)).toBeNull();
		expect(budget.take(12_000_000, SMALL)).toBeNull();
		over?.release();
		expect(budget.admit(50_000_000)).not.toBeNull();
	});

	test("is a gather's again when it starts over beside a late call of its first try", () => {
		const budget = new KeyBudget(1_000_000);
		const [gather, other] = [{}, {}];
		budget.admit(5_000_000, gather);
		expect(budget.admit(5_000_000, other)).toBeNull();
		expect(budget.admit(5_000_000, gather)).not.toBeNull();
	});

	test("no gather outlives its lease, nor does the last call it can send", () => {
		expect(new KeyBudget().deadlineMs).toBe(PHASE_ONE_DEADLINE_MS);
		expect(PHASE_ONE_DEADLINE_MS + SIBLING_CALL_DEADLINE_MS).toBeLessThan(KEY_LEASE_MS);
	});

	test("early pages are counted, and never sampled for want of it", async () => {
		const budget = new KeyBudget(0);
		for (const offset of [0, 175]) {
			const calls: Call[] = [];
			let held = 0;
			const clients = clientsOf(parts, calls, (call) => {
				if (call.kind === "keys") held = budget.held;
			});
			expect(text(await gather(clients, { ...OPTS, offset }, budget))).toEqual(rowsAt(offset));
			expect(road(calls)).toBe("whole");
			expect(held).toBe(keyBytes(N * (offset + 175)));
		}
		expect(budget.held).toBe(0);
	});

	test("many early pages at once fill it like one deep one", async () => {
		const budget = new KeyBudget(4_000_000);
		const { promise: stuck, resolve: release } = Promise.withResolvers<void>();
		const opts = { ...OPTS, offset: 1_400 };
		const roads = Array.from({ length: 6 }, () => [] as Call[]);
		const pages = roads.map((calls) =>
			gather(
				clientsOf(parts, calls, (call) => (call.kind === "keys" ? stuck : undefined)),
				opts,
				budget,
			),
		);
		await turns();
		// 1.9MB each: two fit, and the rest are sampled.
		expect(roads.map(road)).toEqual(["whole", "whole", "sampled", "sampled", "sampled", "sampled"]);
		release();
		for (const page of await Promise.all(pages)) expect(text(page)).toEqual(rowsAt(1_400));
		expect(budget.held).toBe(0);
	});

	test("a long page is charged for its rows' keys from offset zero on, and only one may be over", async () => {
		const budget = new KeyBudget(1_000_000);
		const { promise: stuck, resolve: release } = Promise.withResolvers<void>();
		let peak = 0;
		const long = (offset: number) =>
			gather(
				clientsOf(parts, [], (call) => {
					peak = Math.max(peak, budget.held);
					return call.kind === "window" ? stuck : undefined;
				}),
				{ ...OPTS, offset, limit: 20_000 },
				budget,
			);
		const first = long(0);
		await turns();
		expect(budget.held).toBeGreaterThan(2_000_000);
		await expect(long(1)).rejects.toThrow("Too many large result pages");
		release();
		expect((await first).slots.length).toBe(20_000);
		expect(budget.held).toBe(0);
		expect(peak).toBeLessThan(3_500_000);
	});

	test("a deep page that falls back to every key is charged for them, and refused beside another", async () => {
		const old = parts.map((part) => ({ ...part, old: true }));
		const budget = new KeyBudget(1_000_000);
		const { promise: stuck, resolve: release } = Promise.withResolvers<void>();
		const deep = { ...OPTS, offset: 12_000 };
		const first = gather(
			clientsOf(old, [], (call) => (call.kind === "keys" ? stuck : undefined)),
			deep,
			budget,
		);
		await turns();
		expect(budget.held).toBeGreaterThanOrEqual(keyBytes(N * 2_000));
		const refused = gather(clientsOf(old), deep, budget);
		await expect(refused).rejects.toMatchObject({ name: "EngineUnavailableError" });
		release();
		expect(text(await first)).toEqual(rowsAt(12_000));
		expect(text(await gather(clientsOf(old), deep, budget))).toEqual(rowsAt(12_000));
		expect(budget.held).toBe(0);
	});

	test("a page that finds it taken by one with a stuck sibling does not wait: it is sampled, and right", async () => {
		const budget = new KeyBudget();
		const { promise: stuck, resolve: release } = Promise.withResolvers<void>();
		const slow: Call[] = [];
		const first = gather(
			clientsOf(parts, slow, (call) => (call.p === 5 && call.kind === "keys" ? stuck : undefined)),
			MID,
			budget,
		);
		expect(budget.held).toBeGreaterThan(0);
		const others = await Promise.all(
			[7_000, 8_050, 9_975].map(async (offset) => {
				const calls: Call[] = [];
				expect(text(await gather(clientsOf(parts, calls), { ...OPTS, offset }, budget))).toEqual(rowsAt(offset));
				return road(calls);
			}),
		);
		expect(others).toEqual(["sampled", "sampled", "sampled"]);
		release();
		expect(text(await first)).toEqual(rowsAt(MID.offset));
		expect(road(slow)).toBe("whole");
		expect(budget.held).toBe(0);
	});

	test("is given back before the rows are asked for", async () => {
		const budget = new KeyBudget();
		for (const offset of [MID.offset, 12_000]) {
			let heldAtRows = -1;
			const clients = clientsOf(parts, [], (call) => {
				if (call.kind === "rows") heldAtRows = budget.held;
			});
			await gather(clients, { ...OPTS, offset }, budget);
			expect(heldAtRows).toBe(0);
		}
	});

	describe("a try that is declined gives its room back before the next one asks", () => {
		// 100,000 rows: 10MB of windows, which fit beside 6.5MB only as the one page over the limit.
		const big = Array.from({ length: N }, (_, p) => dealt(p, N, 10_000));
		const long = { ...OPTS, offset: 12_000, limit: 100_000 };
		const beside = () => {
			const budget = new KeyBudget();
			budget.hold(6_500_000);
			return budget;
		};

		test("on a publish between its rounds", async () => {
			const moving = big.map((part) => ({ ...part }));
			const budget = beside();
			const held: number[] = [];
			const calls: Call[] = [];
			const clients = clientsOf(moving, calls, (call) => {
				if (call.kind === "window") for (const part of moving) part.build = 8;
				if (call.p === 0) held.push(budget.held - 6_500_000);
			});
			const page = await gather(clients, long, budget);
			expect([page.slots.length, page.builtAt]).toEqual([100_000, "8"]);
			expect(calls.filter((c) => c.kind === "sample")).toHaveLength(2 * N);
			// Sample, window, sample, window: the second sample is charged alone.
			expect(held[1]).toBeGreaterThan(10_000_000);
			expect(held[2]).toBe(held[0] as number);
			expect(budget.held).toBe(6_500_000);
		});

		test("on a window out of order, and with a call of the first try still out", async () => {
			const { promise: stuck, resolve: release } = Promise.withResolvers<void>();
			for (const late of [false, true]) {
				const budget = beside();
				const base = clientsOf(big);
				const clients = [...base];
				clients[1] = {
					...(base[1] as PartitionClient),
					searchKeys: (o, inline, shaping, sent) => {
						const { ranks } = shaping;
						if (ranks && late) sent?.(stuck);
						const moved = ranks ? { ...shaping, ranks: { ...ranks, from: ranks.from + 1, to: ranks.to + 1 } } : shaping;
						return (base[1] as PartitionClient).searchKeys(o, inline, moved);
					},
				};
				expect((await gather(clients, long, budget)).slots).toHaveLength(100_000);
				expect(budget.held > 6_500_000).toBe(late);
				if (late) {
					release();
					await turns();
				}
				expect(budget.held).toBe(6_500_000);
			}
		});
	});

	test("a long first page keeps its own rows and none of the packets they came in", async () => {
		const budget = new KeyBudget();
		// Partition 0 has the first 2,000 rows, more than it carries inline: the rest are fetched.
		const lead = Array.from({ length: 2_000 }, (_, i) => ({ key: keyOf(i), vpid: i }));
		const rest = Array.from({ length: N - 1 }, (_, i) => ({
			entries: dealt(i, N, 3_000).entries.map((e) => ({ ...e, key: keyOf(2_000 + e.vpid * N + i) })),
		}));
		const packets: WeakRef<ArrayBufferLike>[] = [];
		const { promise: stuck, resolve: release } = Promise.withResolvers<void>();
		const { promise: asked, resolve: fetching } = Promise.withResolvers<void>();
		const clients = clientsOf([{ entries: lead }, ...rest], [], (call) => {
			if (call.kind !== "rows") return;
			fetching();
			return stuck;
		}).map((c) => ({
			...c,
			searchKeys: async (...args: Parameters<PartitionClient["searchKeys"]>) => {
				const reply = await c.searchKeys(...args);
				packets.push(new WeakRef(reply.packed.buffer));
				return reply;
			},
		}));
		const page = gather(clients, { ...OPTS, limit: 13_000 }, budget);
		await asked;
		expect(budget.held).toBe(0);
		for (let i = 0; i < 4; i++) {
			await turns();
			Bun.gc(true);
		}
		expect(packets).toHaveLength(N);
		expect(packets.filter((p) => p.deref() !== undefined).length).toBeLessThan(N / 3);
		release();
		const { slots } = await page;
		expect(slots).toHaveLength(13_000);
		expect(new TextDecoder().decode(slots[1_999])).toBe('"p0v1999"');
		const buffers = new Set(slots.map((s) => s.buffer));
		const bytes = slots.reduce((sum, s) => sum + s.byteLength, 0);
		expect([...buffers].reduce((sum, b) => sum + b.byteLength, 0)).toBeLessThan(2 * bytes);
	});

	describe("a gather that fails while a sibling is stuck", () => {
		/** The gather, with partition 3 failing and partition 5 stuck, and the packets it was sent. */
		function failing(budget: KeyBudget, fail: () => Promise<void> | void) {
			const packets: WeakRef<ArrayBufferLike>[] = [];
			const { promise: stuck, resolve: release } = Promise.withResolvers<void>();
			const base = clientsOf(parts, [], (call) => {
				if (call.kind !== "keys") return;
				if (call.p === 3) return fail();
				if (call.p === 5) return stuck;
			});
			let abandoned = 0;
			const clients = base.map((c) => ({
				...c,
				searchKeys: async (...args: Parameters<PartitionClient["searchKeys"]>) => {
					const reply = await c.searchKeys(...args);
					packets.push(new WeakRef(reply.packed.buffer));
					return reply;
				},
				abandon: () => {
					abandoned++;
				},
			}));
			return { page: gather(clients, MID, budget), packets, release, abandoned: () => abandoned };
		}
		const alive = async (packets: WeakRef<ArrayBufferLike>[]) => {
			for (let i = 0; i < 4; i++) {
				await turns();
				Bun.gc(true);
			}
			return packets.filter((p) => p.deref() !== undefined).length;
		};

		test("answers at once, lets its replies go, and keeps its room until the stuck call is over", async () => {
			const budget = new KeyBudget();
			const run = failing(budget, async () => {
				await turns();
				throw new Error("sibling gone");
			});
			await expect(run.page).rejects.toThrow("sibling gone");
			expect(run.abandoned()).toBe(N);
			expect(budget.held).toBe(keyBytes(N * (MID.offset + 175)));
			expect(run.packets.length).toBe(N - 2);
			// The collector scans its stack conservatively; before, it could free none of the ten.
			expect(await alive(run.packets)).toBeLessThan(N / 3);
			run.release();
			await turns();
			expect(run.packets.length).toBe(N - 1);
			expect(budget.held).toBe(0);
			expect(await alive(run.packets)).toBeLessThan(N / 3);
		});

		test("a gather no call of which fails is over at its deadline", async () => {
			const budget = new KeyBudget(16_000_000, Date.now, 20);
			const run = failing(budget, () => {});
			await expect(run.page).rejects.toThrow("not over after 20ms");
			expect(run.abandoned()).toBe(N);
			expect(await alive(run.packets)).toBeLessThan(N / 3);
			run.release();
			await turns();
			expect(budget.held).toBe(0);
		});
	});

	test("few keys are not worth a sample's extra round, and that is all the room lets through", () => {
		const budget = new KeyBudget(0);
		expect(budget.take(FEW_KEY_BYTES, FEW_KEY_BYTES / 2)).not.toBeNull();
		expect(budget.take(FEW_KEY_BYTES + 1, FEW_KEY_BYTES)).toBeNull();
		expect(budget.take(FEW_KEY_BYTES, FEW_KEY_BYTES / 3)).toBeNull();
	});
});
