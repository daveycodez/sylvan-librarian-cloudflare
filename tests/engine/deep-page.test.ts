// deep-page.ts: a page far into a query, gathered from a sample of the keys and the windows it points
// at. The page must be the page the whole key streams give, whatever the streams look like, and what
// the coordinator is sent must not grow with the offset. That second part is the reason it exists: one
// page past 10,000 of every printing in every language was 50MB of keys in one object.

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
	KEY_LEASE_MS,
	KEY_SAMPLES,
	KeyBudget,
	planWindows,
	SAMPLE_CHUNK,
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
	/** A build before sampling: ignores the ask for one. */
	old?: boolean;
	build?: number;
}

/** What crossed to the coordinator, call by call. */
interface Call {
	p: number;
	kind: "sample" | "keys" | "rows";
	offset: number;
	limit: number;
	bytes: number;
}

function clientsOf(parts: Part[], calls: Call[] = [], before: (call: Call) => Promise<void> | void = () => {}) {
	return parts.map((part, p): PartitionClient => {
		const query = (offset: number, limit: number) =>
			encodeKeyPacket({
				total: part.entries.length,
				entries: part.entries.slice(offset, offset + limit),
				...(part.artless ? { artless: part.artless } : {}),
				...(part.shared ? { shared: part.shared } : {}),
			});
		return {
			async searchKeys(opts, _inline, shaping: RowShaping): Promise<SearchKeysReply> {
				const sample = part.old ? undefined : shaping.sample;
				const call: Call = { p, kind: sample ? "sample" : "keys", offset: opts.offset, limit: opts.limit, bytes: 0 };
				calls.push(call);
				await before(call);
				const answer = sample ? sampleKeys(query, sample) : { packed: query(opts.offset, opts.limit) };
				call.bytes = answer.packed.byteLength;
				return {
					...answer,
					storeKey: `card-store-v1-${part.build ?? 7}-p${p}.store`,
					sortKeyVersion: 1,
					shape: shaping.shape,
				};
			},
			async fetchRows(vpids, _fields, storeKey, shaping) {
				const call: Call = { p, kind: "rows", offset: 0, limit: vpids.length, bytes: 0 };
				calls.push(call);
				await before(call);
				if (storeKey !== `card-store-v1-${part.build ?? 7}-p${p}.store`) throw new Error("generation mismatch");
				const rows = vpids.map((v) => new TextEncoder().encode(`"p${p}v${v}"`));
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
				if (calls.some((c) => c.kind === "sample") && calls.some((c) => c.kind === "keys")) sampledPages++;
			}
		}
		// Neither the guard nor the old road answered for it.
		expect(warn).not.toHaveBeenCalled();
		expect(sampledPages).toBeGreaterThan(100);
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

	test("the keys sent do not grow with the offset, and no round is added to a deep page's", async () => {
		for (const offset of [DEEP_OFFSET_PROBE, 120_050, 239_900]) {
			const calls: Call[] = [];
			const page = await runTwoPhase(clientsOf(parts, calls), { ...OPTS, offset }, ROWS_GATHER, noSleep);
			expect(text(page)).toEqual(
				Array.from({ length: Math.min(175, 240_000 - offset) }, (_, i) => {
					const rank = offset + i;
					return `"p${rank % N}v${Math.floor(rank / N)}"`;
				}),
			);
			// One sample, at most one window and one ask for rows, of each partition.
			for (const kind of ["sample", "keys", "rows"]) {
				const asked = calls.filter((c) => c.kind === kind).map((c) => c.p);
				expect(new Set(asked).size).toBe(asked.length);
			}
			const step = Math.ceil(Math.min(20_000, offset + 175) / KEY_SAMPLES);
			const windows = calls.filter((c) => c.kind === "keys").reduce((sum, c) => sum + c.limit, 0);
			expect(windows).toBeLessThanOrEqual(175 + 2 * (N + 1) * step);
			// The whole streams up to here are `offset` keys at the least.
			const entries = calls.filter((c) => c.kind !== "rows").reduce((sum, c) => sum + c.bytes, 0) / 16;
			expect(entries).toBeLessThan(N * KEY_SAMPLES + 175 + 2 * (N + 1) * step + 100);
		}
	});

	test("a page past the end is answered from the samples", async () => {
		const calls: Call[] = [];
		const page = await runTwoPhase(clientsOf(parts, calls), { ...OPTS, offset: 240_000 }, ROWS_GATHER, noSleep);
		expect(page).toEqual({ total: 240_000, slots: [], acquireMs: 0, widened: false, builtAt: "7" });
		expect(calls.map((c) => c.kind)).toEqual(Array(N).fill("sample"));
	});

	test("a query whose samples are all its keys is asked nothing more", async () => {
		const few = Array.from({ length: N }, (_, p) => dealt(p, N, 200));
		const calls: Call[] = [];
		const opts = { ...OPTS, offset: 2_000 };
		const page = await runTwoPhase(clientsOf(few, calls), opts, ROWS_GATHER, noSleep, null, NO_ROOM());
		expect(text(page)).toEqual(text(await reference(few, opts)));
		expect(calls.filter((c) => c.kind === "keys")).toEqual([]);
	});
});

describe("a partition's sample", () => {
	const entries = (n: number) => dealt(0, 1, n).entries;
	const engine = (n: number, asks: [number, number][]) => (offset: number, limit: number) => {
		asks.push([offset, limit]);
		return encodeKeyPacket({
			total: n,
			entries: entries(n).slice(offset, offset + limit),
			widened: true,
			artless: { rank: new Uint8Array([1]), key: new Uint8Array([2]), vpid: 3 },
		});
	};

	test("is every step-th key across the engine's pieces, with the true total and the candidates", () => {
		const asks: [number, number][] = [];
		const n = 2 * SAMPLE_CHUNK + 100;
		const { packed, sampled } = sampleKeys(engine(n, asks), { keys: 1_000_000, samples: 256 });
		const step = Math.ceil(n / 256);
		expect(sampled).toEqual({ step });
		expect(asks).toEqual([
			[0, SAMPLE_CHUNK],
			[SAMPLE_CHUNK, SAMPLE_CHUNK],
			[2 * SAMPLE_CHUNK, 100],
		]);
		const packet = decodeKeyPacket(packed);
		expect([...packet.entries].map((e) => e.vpid)).toEqual(
			Array.from({ length: Math.ceil(n / step) }, (_, i) => i * step),
		);
		expect([packet.total, packet.widened, packet.artless?.vpid]).toEqual([n, true, 3]);
	});

	test("reaches no further than the page could", () => {
		const asks: [number, number][] = [];
		const { packed, sampled } = sampleKeys(engine(5_000, asks), { keys: 1_024, samples: 256 });
		expect(asks).toEqual([[0, 1_024]]);
		expect(sampled).toEqual({ step: 4 });
		expect(decodeKeyPacket(packed).entries.length).toBe(256);
		expect(decodeKeyPacket(packed).total).toBe(5_000);
	});

	test("an engine that stops short is an error, not a loop", () => {
		const n = SAMPLE_CHUNK + 10;
		const short = (offset: number, limit: number) =>
			encodeKeyPacket({ total: n, entries: offset === 0 ? entries(n).slice(0, limit) : [] });
		expect(() => sampleKeys(short, { keys: n, samples: 256 })).toThrow(/stopped at/);
	});

	test("windows never leave out more than comes before the page", () => {
		const packets = [900, 40, 0, 3_000].map((n, p): SampledKeys => {
			const part = dealt(p, 4, n);
			const got = sampleKeys((o, l) => encodeKeyPacket({ total: n, entries: part.entries.slice(o, o + l) }), {
				keys: 1_000,
				samples: 32,
			});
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
		expect(calls.filter((c) => c.limit === opts.offset + opts.limit)).toHaveLength(N);
	});

	test("a publish between the two rounds: sampled again, on the new build", async () => {
		const parts = build();
		const calls: Call[] = [];
		const clients = clientsOf(parts, calls, (call) => {
			if (call.kind === "keys") for (const part of parts) part.build = 8;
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
				honest.searchKeys(!shaping.sample && o.offset > 0 ? { ...o, offset: o.offset + 1 } : o, inline, shaping),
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

	test("is taken, refused, given back once, and taken back from a gather that never returned", () => {
		let now = 0;
		const budget = new KeyBudget(16_000_000, () => now);
		const first = budget.take(9_975, N);
		expect(first).not.toBeNull();
		expect(budget.take(9_975, N)).toBeNull();
		first?.();
		first?.();
		expect(budget.held).toBe(0);
		expect(budget.take(9_975, N)).not.toBeNull(); // and never given back
		now = KEY_LEASE_MS - 1;
		expect(budget.take(9_975, N)).toBeNull();
		now = KEY_LEASE_MS;
		expect(budget.take(9_975, N)).not.toBeNull();
	});

	test("early pages neither take it nor are refused it", async () => {
		const budget = new KeyBudget(0);
		for (const offset of [0, 175, 1_400]) {
			const calls: Call[] = [];
			await runTwoPhase(clientsOf(parts, calls), { ...OPTS, offset }, ROWS_GATHER, noSleep, null, budget);
			expect(road(calls)).toBe("whole");
		}
		expect(budget.held).toBe(0);
	});

	test("a page that finds it taken by one with a stuck sibling does not wait: it is sampled, and right", async () => {
		const budget = new KeyBudget();
		const { promise: stuck, resolve: release } = Promise.withResolvers<void>();
		const slow: Call[] = [];
		const first = runTwoPhase(
			clientsOf(parts, slow, (call) => (call.p === 5 && call.kind === "keys" ? stuck : undefined)),
			MID,
			ROWS_GATHER,
			noSleep,
			null,
			budget,
		);
		expect(budget.held).toBeGreaterThan(0);
		const others = await Promise.all(
			[7_000, 8_050, 9_975].map(async (offset) => {
				const calls: Call[] = [];
				const page = await runTwoPhase(
					clientsOf(parts, calls),
					{ ...OPTS, offset },
					ROWS_GATHER,
					noSleep,
					null,
					budget,
				);
				expect(text(page)).toEqual(rowsAt(offset));
				return road(calls);
			}),
		);
		expect(others).toEqual(["sampled", "sampled", "sampled"]);
		release();
		expect(text(await first)).toEqual(rowsAt(MID.offset));
		expect(road(slow)).toBe("whole");
		expect(budget.held).toBe(0);
	});

	test("is given back before the rows are asked for, and by a gather that fails", async () => {
		const budget = new KeyBudget();
		let heldAtRows = -1;
		await runTwoPhase(
			clientsOf(parts, [], (call) => {
				if (call.kind === "rows") heldAtRows = budget.held;
			}),
			MID,
			ROWS_GATHER,
			noSleep,
			null,
			budget,
		);
		expect(heldAtRows).toBe(0);
		const failing = clientsOf(parts, [], (call) => {
			if (call.p === 3) throw new Error("sibling gone");
		});
		await expect(runTwoPhase(failing, MID, ROWS_GATHER, noSleep, null, budget)).rejects.toThrow("sibling gone");
		expect(budget.held).toBe(0);
	});
});
