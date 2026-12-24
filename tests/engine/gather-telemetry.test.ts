// What a sampled gather says about itself (src/engine/gather-telemetry.ts), against runs whose every
// wait, byte and discarded reply is known because the test chose them.
//
// Time is virtual: `world()` owns Date.now and moves it only when nothing else can run, so a call that
// waited 30ms for a slot and took 40ms reads as exactly that on every machine.

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
	DEEP_OFFSET_PROBE,
	encodeKeyPacket,
	encodeRowPacket,
	GATHER_REISSUE_BACKOFF_MS,
	type GatherShaping,
	joinJsonArray,
	type PartitionClient,
	ROWS_GATHER,
	runTwoPhase,
	type SearchKeysReply,
} from "../../src/engine/gather";
import { type SiblingCallTiming, stallOf } from "../../src/engine/gather-health";
import {
	CallTally,
	GATHER_REPORT_HEADER,
	GATHER_SAMPLE_RATE,
	GatherAsk,
	GatherMeter,
	gatherLogSuffix,
	gatherSampleRate,
	readGatherReport,
	sampleGather,
} from "../../src/engine/gather-telemetry";
import { PartitionedEngine } from "../../src/engine/partitioned-engine";
import {
	EngineCallTimeoutError,
	RemoteEngine,
	resetEngineCoolingForTests,
	setEngineHedgeForTests,
	siblingCall,
} from "../../src/engine/remote-engine";
import { HedgePhase } from "../../src/engine/sibling-hedge";
import { SiblingLimiter } from "../../src/engine/sibling-limit";
import type { EngineSearchOptions, StoreManifest } from "../../src/engine/types";

// ── A world with its own clock ────────────────────────────────────────────────

let clock = 0;
let sleepers: { at: number; wake: () => void }[] = [];
const sleep = (ms: number) => new Promise<void>((wake) => sleepers.push({ at: clock + ms, wake }));

/** Run `work` to its end, moving the clock to the next sleeper each time everything is waiting. */
async function run<T>(work: Promise<T>): Promise<T> {
	let settled = false;
	const mark = () => {
		settled = true;
	};
	work.then(mark, mark);
	for (;;) {
		await new Promise((resolve) => setImmediate(resolve));
		if (settled) return work;
		if (sleepers.length === 0) throw new Error("nothing left to wait for, and the work is not done");
		sleepers.sort((a, b) => a.at - b.at);
		clock = (sleepers[0] as { at: number }).at;
		const due = sleepers.filter((s) => s.at === clock);
		sleepers = sleepers.filter((s) => s.at !== clock);
		for (const { wake } of due) wake();
	}
}

let nowSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
	clock = 1_000_000;
	sleepers = [];
	nowSpy = spyOn(Date, "now").mockImplementation(() => clock);
});
afterEach(() => {
	nowSpy.mockRestore();
});

const OPTS: EngineSearchOptions = {
	filterTreeJson: '{"name":"secret query"}',
	unique: "printing",
	prefer: "default",
	orderby: "name",
	direction: "asc",
	limit: 4,
	offset: 0,
	fields: ["name"],
};

const read = (report: string): Record<string, number> =>
	Object.fromEntries(report.split(" ").map((pair) => [pair.split("=")[0], Number(pair.split("=")[1])]));

const rowOf = (partition: number, vpid: number) => new TextEncoder().encode(`{"name":"p${partition}v${vpid}"}`);

interface Fake {
	keys: number[];
	/** How long searchKeys takes, per call; the last repeats. */
	ms?: number[];
	/** The builds it answers from, per call; the last repeats. */
	builds?: string[];
	warm?: boolean;
	/** What its load took, per call; the last repeats. */
	acquireMs?: number[];
	/** A sibling that never inlines, so its rows are a second call. */
	keysOnly?: boolean;
	/** The build before row shaping. */
	unshaped?: boolean;
	local?: boolean;
	rowsMs?: number;
}

/** A partition, and every packet it handed over. */
function partition(p: number, fake: Fake) {
	const sent = { keys: [] as number[], rows: [] as number[] };
	const at = <T>(list: T[] | undefined, i: number, none: T): T => list?.[Math.min(i, list.length - 1)] ?? none;
	const client: PartitionClient = {
		who: { partition: p, local: fake.local === true },
		async searchKeys(opts, inlineRows, shaping) {
			const call = sent.keys.length;
			sent.keys.push(0);
			await sleep(at(fake.ms, call, 0));
			const entries = fake.keys.slice(0, opts.limit).map((k, vpid) => ({ key: new Uint8Array([k]), vpid }));
			const inline = fake.local || fake.keysOnly ? [] : entries.slice(0, inlineRows).map((e) => rowOf(p, e.vpid));
			const reply: SearchKeysReply = {
				packed: encodeKeyPacket({ total: fake.keys.length, entries, inlineRows: inline }),
				storeKey: `card-store-v1-${at(fake.builds, call, "100")}-p${p}.store`,
				sortKeyVersion: 1,
				...(fake.unshaped ? {} : { shape: shaping.shape }),
				...(fake.warm === undefined ? {} : { warm: fake.warm }),
				...(fake.acquireMs === undefined ? {} : { acquireMs: at(fake.acquireMs, call, 0) }),
			};
			sent.keys[call] = reply.packed.byteLength;
			return reply;
		},
		async fetchRows(vpids, _fields, _storeKey, shaping) {
			await sleep(fake.rowsMs ?? 0);
			const frames = vpids.map((v) => rowOf(p, v));
			const rowsBytes = fake.unshaped ? joinJsonArray(frames) : encodeRowPacket(frames);
			sent.rows.push(rowsBytes.byteLength);
			return { rowsBytes, ...(fake.unshaped ? {} : { shape: shaping.shape }) };
		},
		refresh: async () => {},
	};
	return { client, sent };
}

/** `client`'s calls as the coordinator makes them: a limiter slot, a hedge phase, a tally. */
function called(client: PartitionClient, limiter: SiblingLimiter, tally: CallTally, trace: SiblingCallTiming[] = []) {
	const phase = new HedgePhase();
	const p = client.who?.partition as number;
	const timed = async <R>(method: "searchKeys" | "fetchRows", send: () => Promise<R>): Promise<R> => {
		const measured = tally.call(p, method);
		const call = await phase.run(send, (task) => limiter.run(task, false, measured.started));
		measured.settled(call.ok, call.ms, call.hedge);
		trace.push({ partition: p, method, ms: call.ms, acquireMs: 0, failed: !call.ok });
		if (!call.ok) throw call.error;
		return call.value;
	};
	const wrapped: PartitionClient = {
		...client,
		searchKeys: (...args) =>
			timed("searchKeys", () =>
				siblingCall(
					`p${p}`,
					() => client,
					tally.counted((c: PartitionClient) => c.searchKeys(...args)),
				),
			),
		fetchRows: (...args) =>
			timed("fetchRows", () =>
				siblingCall(
					`p${p}`,
					() => client,
					tally.counted((c: PartitionClient) => c.fetchRows(...args)),
				),
			),
	};
	return wrapped;
}

async function measured(fakes: Fake[], opts = OPTS, shaping: GatherShaping = ROWS_GATHER, ownWarm = true) {
	const parts = fakes.map((fake, p) => partition(p, fake));
	const clients = parts.map((part) => part.client);
	const meter = new GatherMeter(ownWarm);
	const page = await run(runTwoPhase(clients, opts, shaping, sleep, meter));
	return { page, report: read(meter.report()), parts, raw: meter.report() };
}

const text = (slots: Uint8Array[]) => new TextDecoder().decode(joinJsonArray(slots));

// ── Sampling ──────────────────────────────────────────────────────────────────

describe("sampling", () => {
	test("one in a hundred, unless the deployment says otherwise; nonsense is the default, not all or none", () => {
		expect(GATHER_SAMPLE_RATE).toBe(0.01);
		for (const unset of [undefined, null, "", "  ", "often", {}, true, Number.NaN]) {
			expect(gatherSampleRate(unset)).toBe(GATHER_SAMPLE_RATE);
		}
		expect(gatherSampleRate("0.25")).toBe(0.25);
		expect(gatherSampleRate("0")).toBe(0);
		expect(gatherSampleRate("7")).toBe(1);
		expect(gatherSampleRate(-1)).toBe(0);
	});

	test("0 measures nothing, 1 measures everything, the default measures its share", () => {
		expect(sampleGather("0", () => 0)).toBe(false);
		expect(sampleGather("1", () => 0.999_999)).toBe(true);
		expect(sampleGather(undefined, () => 0.009)).toBe(true);
		expect(sampleGather(undefined, () => 0.01)).toBe(false);
	});
});

// ── The limiter's hook ────────────────────────────────────────────────────────

describe("the limiter tells an observer how long a slot took, and nothing else changes", () => {
	test("a free slot is a wait of 0 heard before the task runs, in the same tick; a queued one is the wait", async () => {
		const limiter = new SiblingLimiter({ open: 0, queued: 0 }, 1);
		const heard: string[] = [];
		const task = (name: string, ms: number) => async () => {
			heard.push(`${name} runs`);
			await sleep(ms);
		};
		const first = limiter.run(task("a", 30), false, (ms, queued) => heard.push(`a ${ms} ${queued}`));
		expect(heard).toEqual(["a 0 false", "a runs"]);
		const second = limiter.run(task("b", 5), false, (ms, queued) => heard.push(`b ${ms} ${queued}`));
		const hedge = limiter.run(task("h", 10), true);
		await run(Promise.all([first, second, hedge]));
		// The urgent one still goes first, so b waited for both.
		expect(heard).toEqual(["a 0 false", "a runs", "h runs", "b 40 true", "b runs"]);
		expect(limiter.open).toBe(0);
	});
});

// ── One gather ────────────────────────────────────────────────────────────────

describe("a measured run", () => {
	const FLEET: Fake[] = [
		{ keys: [1, 9], local: true },
		{ keys: [2, 3], warm: true, ms: [10] },
		{ keys: [4, 10], warm: true, ms: [20] },
		{ keys: [11, 12], warm: true, ms: [15] },
	];

	test("bytes, rows and calls are the ones that crossed, the coordinator's own partition apart", async () => {
		const { page, report, parts } = await measured(FLEET);
		expect(text(page.slots)).toBe('[{"name":"p0v0"},{"name":"p1v0"},{"name":"p1v1"},{"name":"p2v0"}]');
		const remote = parts.slice(1).reduce((sum, part) => sum + (part.sent.keys[0] as number), 0);
		const row = rowOf(1, 0).byteLength;
		expect(report).toMatchObject({
			v: 1,
			passes: 1,
			asked: 4,
			remote: 3,
			key_bytes: remote,
			page: 4,
			own_rows: 1,
			inline: 6,
			inline_used: 3,
			inline_bytes: 6 * row,
			inline_used_bytes: 3 * row,
			row_calls: 0,
			row_bytes: 0,
			rows_asked: 0,
			total: 20,
			keys: 20,
			rows: 0,
			warm: 3,
			cold: 0,
			unknown: 0,
		});
		// Nothing was thrown away, probed or relayed, so nothing says so.
		for (const absent of ["old", "probe", "relay_ms"]) expect(report[absent]).toBeUndefined();
	});

	test("the page is byte for byte the unmeasured one", async () => {
		const plain = await run(
			runTwoPhase(
				FLEET.map((f, p) => partition(p, f).client),
				OPTS,
				ROWS_GATHER,
				sleep,
			),
		);
		const { page } = await measured(FLEET);
		expect(page).toEqual(plain);
	});

	test("rows no inline prefix carried are follow-up calls, counted with their own bytes and time", async () => {
		const { page, report, parts } = await measured([
			{ keys: [1, 9], local: true },
			{ keys: [2, 3], keysOnly: true, ms: [10], rowsMs: 7 },
			{ keys: [4, 10], ms: [20] },
		]);
		expect(page.slots).toHaveLength(4);
		expect(report).toMatchObject({
			row_calls: 1,
			row_bytes: parts[1]?.sent.rows[0] as number,
			rows_asked: 2,
			own_rows: 1,
			inline: 2,
			inline_used: 1,
			keys: 20,
			rows: 7,
			rows_last: 7,
			rows_last_p: 1,
			total: 27,
		});
	});

	test("the wait for a slot is apart from the call, and the last reply says which it was waiting on", async () => {
		const meter = new GatherMeter(true);
		const limiter = new SiblingLimiter({ open: 0, queued: 0 }, 2);
		const trace: SiblingCallTiming[] = [];
		const fakes: Fake[] = [
			{ keys: [1], local: true },
			{ keys: [2], ms: [30] },
			{ keys: [3], ms: [50] },
			{ keys: [4], ms: [40] },
		];
		const clients = fakes.map((fake, p) => {
			const { client } = partition(p, fake);
			return p === 0 ? client : called(client, limiter, meter.tally, trace);
		});
		await run(runTwoPhase(clients, OPTS, ROWS_GATHER, sleep, meter));
		const report = read(meter.report());
		expect(report).toMatchObject({
			keys: 70,
			keys_last: 70,
			keys_last_p: 3,
			keys_last_wait: 30,
			keys_last_call: 40,
			queued: 1,
			wait_max: 30,
			call_max: 50,
			calls: 3,
			rpcs: 3,
			retries: 0,
			own_keys: 0,
		});
		// What the stall verdict and the slow line read is what it always was: the call without its wait.
		expect(trace.map((c) => [c.partition, c.ms])).toEqual([
			[1, 30],
			[2, 50],
			[3, 40],
		]);
		expect(stallOf(trace)).toMatchObject({ stalled: false, medianMs: 40 });
	});

	test("warmth is what each partition said before it loaded, not whether its load took any time", async () => {
		const { report } = await measured(
			[
				{ keys: [1], local: true, warm: true },
				{ keys: [2], warm: false, acquireMs: [0] },
				{ keys: [3], warm: false, acquireMs: [240] },
				{ keys: [4], warm: true, acquireMs: [0] },
				{ keys: [5] }, // a build before the field
			],
			OPTS,
			ROWS_GATHER,
			false,
		);
		expect(report).toMatchObject({ own_warm: 0, warm: 1, cold: 2, unknown: 1, load: 240 });
	});

	test("a reply from an older build is thrown away once, and its replacement is what counts", async () => {
		const { report, parts } = await measured([
			{ keys: [1], local: true, builds: ["200"] },
			{ keys: [2], builds: ["200"], ms: [10], warm: true },
			{ keys: [3], builds: ["100", "200"], ms: [20, 5], warm: true, acquireMs: [19, 0] },
		]);
		const [first, second] = (parts[2] as (typeof parts)[number]).sent.keys as [number, number];
		expect(report).toMatchObject({
			old: 1,
			old_bytes: first,
			key_bytes: (parts[1]?.sent.keys[0] as number) + second,
			keys: 20 + GATHER_REISSUE_BACKOFF_MS + 5,
			keys_last_p: 2,
			passes: 1,
			// The load happened, whichever reply it produced.
			load: 19,
			warm: 2,
		});
	});

	test("a run whose page was thrown away is all old, and the report is the run that answered", async () => {
		const meter = new GatherMeter(true);
		const first = [partition(1, { keys: [2, 3], keysOnly: true, rowsMs: 4, ms: [6], acquireMs: [5] })];
		await run(
			runTwoPhase(
				first.map((p) => p.client),
				OPTS,
				ROWS_GATHER,
				sleep,
				meter,
			),
		);
		const again = [partition(0, { keys: [1], local: true }), partition(1, { keys: [2, 3], ms: [8] })];
		await run(
			runTwoPhase(
				again.map((p) => p.client),
				OPTS,
				ROWS_GATHER,
				sleep,
				meter,
			),
		);
		const report = read(meter.report());
		const gone = first[0]?.sent as { keys: number[]; rows: number[] };
		expect(report).toMatchObject({
			passes: 2,
			load: 5,
			prep: 10,
			keys: 8,
			rows: 0,
			total: 18,
			old: 2,
			old_bytes: (gone.keys[0] as number) + (gone.rows[0] as number),
			key_bytes: again[1]?.sent.keys[0] as number,
			row_calls: 0,
		});
	});

	test("a deep page's probe is its own phase and its own bytes", async () => {
		const fakes: Fake[] = [
			{ keys: [1], local: true },
			{ keys: [2], ms: [12, 30] },
		];
		// Past the end: the probe is the whole gather.
		const past = await measured(fakes, { ...OPTS, offset: DEEP_OFFSET_PROBE });
		expect(past.report).toMatchObject({
			probe: 12,
			probe_calls: 1,
			probe_bytes: past.parts[1]?.sent.keys[0] as number,
			keys: 0,
			key_bytes: 0,
			page: 0,
			total: 12,
		});
		expect(past.report.old).toBeUndefined();
	});

	test("a probe that finds a page is followed by phase 1, and neither is counted as the other", async () => {
		const deep: Fake = { keys: [], ms: [12, 30] };
		const part = partition(1, deep);
		const real = part.client.searchKeys;
		// A total past the offset, on the probe and on the real ask alike.
		const client: PartitionClient = {
			...part.client,
			searchKeys: async (...args) => ({
				...(await real(...args)),
				packed: encodeKeyPacket({ total: DEEP_OFFSET_PROBE + 5, entries: [{ key: new Uint8Array([1]), vpid: 0 }] }),
			}),
		};
		const meter = new GatherMeter(true);
		await run(runTwoPhase([client], { ...OPTS, offset: DEEP_OFFSET_PROBE }, ROWS_GATHER, sleep, meter));
		const report = read(meter.report());
		expect(report).toMatchObject({ probe: 12, probe_calls: 1, keys: 30, total: 42 });
		expect(report.probe_bytes).toBe(report.key_bytes as number);
		expect(report.old).toBeUndefined();
	});

	test("a build that names no shape is measured at the bytes it sent, before anything reshapes them", async () => {
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		try {
			const cards: GatherShaping = {
				shape: "cards",
				baseUrl: "",
				reshape: () => new TextEncoder().encode('{"object":"card","reshaped":"and longer than it arrived"}'),
			};
			const { report, parts } = await measured([{ keys: [2, 3], keysOnly: true, unshaped: true }], OPTS, cards);
			expect(report).toMatchObject({
				key_bytes: parts[0]?.sent.keys[0] as number,
				row_bytes: parts[0]?.sent.rows[0] as number,
				unknown: 1,
			});
		} finally {
			warn.mockRestore();
		}
	});

	test("a failing sibling fails the gather with its own error, measured or not", async () => {
		const boom = new Error("generation mismatch");
		const client: PartitionClient = {
			searchKeys: async () => {
				await sleep(5);
				throw boom;
			},
			fetchRows: async () => {
				throw boom;
			},
		};
		for (const meter of [null, new GatherMeter(true)]) {
			await expect(run(runTwoPhase([client], OPTS, ROWS_GATHER, sleep, meter))).rejects.toBe(boom);
		}
	});

	test("the report is numbers only, short, and what the Worker accepts", async () => {
		const { raw } = await measured(FLEET);
		expect(raw).not.toContain("secret");
		expect(readGatherReport(raw)).toBe(raw);
	});
});

// ── Retries, hedges, relays ───────────────────────────────────────────────────

describe("what the calls cost beyond the first", () => {
	test("a transient failure is one call, two RPCs, one retry — and its time is the call's", async () => {
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		try {
			const tally = new CallTally();
			const { client } = partition(1, { keys: [2], ms: [10] });
			let calls = 0;
			const flaky: PartitionClient = {
				...client,
				searchKeys: async (...args) => {
					if (calls++ === 0) {
						await sleep(4);
						throw Object.assign(new Error("Network connection lost."), { retryable: true });
					}
					return client.searchKeys(...args);
				},
			};
			await run(called(flaky, new SiblingLimiter(), tally).searchKeys(OPTS, 0, ROWS_GATHER));
			expect(tally.totals).toMatchObject({ calls: 1, rpcs: 2, retries: 1, hedges: 0, failed: 0, callMax: 14 });
		} finally {
			warn.mockRestore();
		}
	});

	test("hedges are counted as sent, wins as won, and a lost one claims nothing else", () => {
		const tally = new CallTally();
		const note = { firedAtMs: 500, originalMs: null, answered: 5, issued: 6, peerMedianMs: 9 };
		tally.call(1, "searchKeys").settled(true, 520, { ...note, won: "hedge" });
		tally.call(2, "searchKeys").settled(true, 700, { ...note, won: "original" });
		const both = { region: "enam", firedAtMs: 655, direct: false };
		tally.call(3, "searchKeys").settled(true, 731, { ...note, won: "hedge", cross: { ...both, won: true } });
		tally.call(4, "fetchRows").settled(false, 90, null);
		expect(tally.totals).toMatchObject({ calls: 4, hedges: 4, hedgeWins: 2, failed: 1, callMax: 731 });
	});

	test("a relay's siblings are counted once, their bytes once more as the relay's, their wait as the relay's", async () => {
		const meter = new GatherMeter(false);
		const fakes: Fake[] = [
			{ keys: [1], ms: [5] },
			{ keys: [2], ms: [20] },
			{ keys: [3], ms: [35] },
		];
		const parts = fakes.map((fake, p) => partition(p, fake));
		const limiter = new SiblingLimiter({ open: 0, queued: 0 }, 1);
		const direct = called(parts[0]?.client as PartitionClient, limiter, meter.tally);
		// The second invocation: its own limiter, its own tally, and 3ms each way to reach it.
		const second = async (args: Parameters<PartitionClient["searchKeys"]>) => {
			await sleep(3);
			const tally = new CallTally();
			const inner = new SiblingLimiter();
			const replies = await Promise.all(
				parts.slice(1).map((part) => called(part.client, inner, tally).searchKeys(...args)),
			);
			const measure = tally.groupMeasure();
			await sleep(3);
			return { replies, measure };
		};
		let group: ReturnType<typeof second> | null = null;
		const grouped = parts.slice(1).map(
			(part, i): PartitionClient => ({
				...part.client,
				searchKeys: async (...args) => {
					if (group === null) {
						const relay = meter.tally.relayCall((send: typeof second) => send(args));
						group = limiter.run(() => relay.rpc(second), false, relay.started).then(relay.answered);
					}
					const reply = (await group).replies[i] as SearchKeysReply;
					meter.tally.relayed(i + 1, reply.packed.byteLength);
					return reply;
				},
			}),
		);
		await run(runTwoPhase([direct, ...grouped], OPTS, ROWS_GATHER, sleep, meter));
		const report = read(meter.report());
		const bytes = parts.map((part) => part.sent.keys[0] as number);
		expect(report).toMatchObject({
			calls: 3,
			rpcs: 3,
			relay_sends: 1,
			relay_wait: 5,
			relay_ms: 41,
			relay_inner: 35,
			relay_replies: 2,
			relay_bytes: (bytes[1] as number) + (bytes[2] as number),
			key_bytes: bytes.reduce((a, b) => a + b, 0),
			keys: 46,
			keys_last_relayed: 1,
			keys_last_wait: 5,
			keys_last_call: 41,
			call_max: 35,
		});
	});

	test("a relay that measured nothing, or never answered, is not guessed at", async () => {
		const quiet = new CallTally();
		const relay = quiet.relayCall(async () => ({}));
		relay.started(0, false);
		relay.answered(await relay.rpc(null));
		expect(quiet.relay).toMatchObject({ sends: 1, innerMs: null, replies: 0 });
		expect(quiet.totals.calls).toBe(0);
		const lost = new CallTally();
		await expect(lost.relayCall(() => Promise.reject(new Error("lost"))).rpc(null)).rejects.toThrow("lost");
		expect(lost.relay).toMatchObject({ sends: 1, ms: null, replies: 0, bytes: 0 });
	});
});

// ── The Worker's half ─────────────────────────────────────────────────────────

describe("only numbers reach the log", () => {
	test.each([
		undefined,
		7,
		"",
		"total=4",
		"v=1 total=",
		"v=1 total=4 q=lightning",
		"v=1 total=4\nforged line",
		"v=1  total=4",
		`v=1${" total=4".repeat(300)}`,
	])("%p is refused", (raw) => {
		expect(readGatherReport(raw)).toBeNull();
	});

	test("a later coordinator's extra fields pass", () => {
		expect(readGatherReport("v=2 total=4 skew=-3")).toBe("v=2 total=4 skew=-3");
	});
});

type Stub = ConstructorParameters<typeof RemoteEngine>[0];
const stub = (methods: Record<string, unknown>) => methods as unknown as Stub;
const REPORT = "v=1 total=40 keys=30";
const SAMPLED = { ...OPTS, measureGather: true };
const ENVELOPE = { pretty: false, pageOffset: 0, noMatchDetails: "" };
const riders = { acquireMs: 0, load: 0, rate: 1, shards: 1 };

describe("the call to the coordinator", () => {
	beforeEach(() => resetEngineCoolingForTests());
	afterEach(() => setEngineHedgeForTests(4_000));

	/** A coordinator answering both transports, recording what it was sent. */
	const coordinator = (report: string | null, ms = 55) => {
		const seen: EngineSearchOptions[] = [];
		return {
			seen,
			stub: stub({
				async gatherSearchAsJson(opts: EngineSearchOptions) {
					seen.push(opts);
					await sleep(ms);
					return {
						totalCards: 1,
						cardsBytes: new Uint8Array([91, 93]),
						rowCount: 0,
						...riders,
						...(report === null ? {} : { gatherReport: report }),
					};
				},
				async fetch(request: Request) {
					seen.push(((await request.json()) as { opts: EngineSearchOptions }).opts);
					await sleep(ms);
					return new Response("[]", {
						headers: {
							"cache-control": "public",
							"x-acquire-ms": "0",
							...(report === null ? {} : { [GATHER_REPORT_HEADER]: report }),
						},
					});
				},
			}),
		};
	};

	test("both transports: timed, reported to the log, and gone from the answer", async () => {
		const { stub: s, seen } = coordinator(REPORT);
		const engine = new RemoteEngine(s, "wnam");
		const json = await run(engine.gatherSearchAsJson(SAMPLED, "rows"));
		const page = await run(engine.scryfallSearchPage(SAMPLED, "https://x", ENVELOPE, {}, "cards2"));
		const suffix = ` gather[rpc=55 ask=55 sends=1 neighbour=0 moved=0 ${REPORT}]`;
		expect(gatherLogSuffix(json)).toBe(suffix);
		expect(gatherLogSuffix(page)).toBe(suffix);
		expect(Object.keys(json).sort()).toEqual(["cardsBytes", "rowCount", "totalCards"]);
		expect([...page.headers.keys()]).toEqual(["cache-control"]);
		expect(await page.text()).toBe("[]");
		expect(seen.every((opts) => opts.measureGather === true)).toBe(true);
	});

	test("unsampled: nothing is noted, and a report nobody asked for is still taken off", async () => {
		const { stub: s, seen } = coordinator(REPORT);
		const engine = new RemoteEngine(s, "wnam");
		const json = await run(engine.gatherSearchAsJson(OPTS, "rows"));
		const page = await run(engine.scryfallSearchPage(OPTS, "https://x", ENVELOPE, {}, "cards2"));
		expect(gatherLogSuffix(json) + gatherLogSuffix(page)).toBe("");
		expect(json).not.toHaveProperty("gatherReport");
		expect(page.headers.has(GATHER_REPORT_HEADER)).toBe(false);
		expect(seen.every((opts) => !("measureGather" in opts))).toBe(true);
	});

	test("a coordinator on the build before, or one that sends anything but numbers, is timed and unreported", async () => {
		for (const said of [null, "v=1 total=4 q=secret"]) {
			const engine = new RemoteEngine(coordinator(said).stub, "wnam");
			const json = await run(engine.gatherSearchAsJson(SAMPLED, "rows"));
			const page = await run(engine.scryfallSearchPage(SAMPLED, "https://x", ENVELOPE, {}, "cards2"));
			expect(gatherLogSuffix(json)).toBe(" gather[rpc=55 ask=55 sends=1 neighbour=0 moved=0 unreported]");
			expect(gatherLogSuffix(page)).toBe(" gather[rpc=55 ask=55 sends=1 neighbour=0 moved=0 unreported]");
			expect(page.headers.has(GATHER_REPORT_HEADER)).toBe(false);
		}
	});

	test("the neighbour's answer is its own call's time, beside the whole wait", async () => {
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		setEngineHedgeForTests(15); // real milliseconds: the primary never answers
		try {
			const far = coordinator(REPORT, 0);
			const engine = new RemoteEngine(
				stub({ gatherSearchAsJson: () => new Promise(() => {}), fetch: () => new Promise(() => {}) }),
				"wnam",
				"SJC",
				undefined,
				false,
				{ region: "enam", partition: 0, connect: () => far.stub },
			);
			const waited = (ask: Promise<unknown>) => {
				const tick = setInterval(() => {
					clock += 1;
					for (const { wake } of sleepers.splice(0)) wake();
				}, 1);
				return ask.finally(() => clearInterval(tick));
			};
			for (const ask of [
				() => engine.gatherSearchAsJson(SAMPLED, "rows"),
				() => engine.scryfallSearchPage(SAMPLED, "https://x", ENVELOPE, {}, "cards2"),
			]) {
				const line = gatherLogSuffix(await waited(ask()));
				const [, rpc, whole] = /rpc=(\d+) ask=(\d+) sends=2 neighbour=1 moved=0 v=1/.exec(line) ?? [];
				expect(Number(rpc)).toBeLessThan(Number(whole));
				resetEngineCoolingForTests();
			}
		} finally {
			warn.mockRestore();
		}
	});

	test("a failure is noted on the error that surfaces, which is the error it always was", async () => {
		// An error of its own for each transport: the note is kept by the error, and one shared between
		// them would carry the first one's note into the second one's check.
		const fails = (ms: number, err: Error) => async () => {
			await sleep(ms);
			throw err;
		};
		const [byRpc, byFetch] = [new EngineCallTimeoutError("no answer"), new EngineCallTimeoutError("no page")];
		const engine = new RemoteEngine(stub({ gatherSearchAsJson: fails(9, byRpc), fetch: fails(13, byFetch) }), "wnam");
		for (const { ask, boom, ms } of [
			{ ask: () => engine.gatherSearchAsJson(SAMPLED, "rows"), boom: byRpc, ms: 9 },
			{ ask: () => engine.scryfallSearchPage(SAMPLED, "https://x", ENVELOPE, {}, "cards2"), boom: byFetch, ms: 13 },
		]) {
			const err = await run<unknown>(ask()).catch((e: unknown) => e);
			expect(err).toBe(boom);
			expect(gatherLogSuffix(err)).toBe(` gather[rpc=- ask=${ms} sends=1 neighbour=0 moved=0 failed]`);
		}
	});

	test("two searches of one request keep their own measurements", async () => {
		const [a, b] = [new GatherAsk(), new GatherAsk()];
		const [slow, fast] = [{ slow: true }, { fast: true }];
		await run(
			Promise.all([
				a.send(() => sleep(40).then(() => slow)).then((r) => a.answered(r, r, false, "v=1 total=39")),
				b.send(() => sleep(10).then(() => fast)).then((r) => b.answered(r, r, false, "v=1 total=9")),
			]),
		);
		expect(gatherLogSuffix(slow)).toContain("rpc=40 ask=40 sends=1 neighbour=0 moved=0 v=1 total=39");
		expect(gatherLogSuffix(fast)).toContain("rpc=10 ask=10 sends=1 neighbour=0 moved=0 v=1 total=9");
	});
});

describe("the router samples gathers and nothing else", () => {
	const N = 3;
	const manifest = {
		store_key: "card-store-v1-100.store",
		store_bytes: 30,
		built_at: "100",
		partition_count: N,
		partitions: Array.from({ length: N }, () => ({})),
	} as unknown as StoreManifest;

	function router(measure: (() => boolean) | undefined, fail = 0) {
		const seen: Record<string, unknown>[] = [];
		let left = fail;
		const answer = async (opts: Record<string, unknown>) => {
			seen.push(opts);
			const ask = opts.measureGather === true ? new GatherAsk() : null;
			if (left-- > 0) {
				const err = new EngineCallTimeoutError("stuck");
				ask?.failed(err);
				throw err;
			}
			const result = { totalCards: 1, cards: [] };
			if (ask) {
				await ask.send(async () => result);
				ask.answered(result, result, false, REPORT);
			}
			return result;
		};
		const remote = { gatherSearchAsObjects: answer, searchCardsAsObjects: answer } as unknown as RemoteEngine;
		const engine = new PartitionedEngine(
			() => remote,
			manifest,
			async () => manifest,
			null,
			null,
			null,
			...(measure ? [measure] : []),
		);
		return { engine, seen };
	}

	test("off by default: the options are the caller's own", async () => {
		const { engine, seen } = router(undefined);
		await engine.searchCardsAsObjects(OPTS);
		expect(seen).toEqual([OPTS as unknown as Record<string, unknown>]);
	});

	test("asked once for each gather, and never for a search one partition answers", async () => {
		let asked = 0;
		const { engine, seen } = router(() => {
			asked += 1;
			return true;
		});
		await engine.searchCardsAsObjects(OPTS);
		expect(asked).toBe(1);
		expect(seen[0]).toEqual({ ...OPTS, measureGather: true });
		const pinned = {
			...OPTS,
			filterTreeJson: JSON.stringify({
				node_type: "CardBinaryOperatorNode",
				kwargs: {
					lhs: { node_type: "CardAttributeNode", kwargs: { attribute_name: "oracle_id" } },
					op: ":",
					rhs: { node_type: "StringValueNode", kwargs: { value: "aa686c34-cf28-4d4a-bcef-5a34cccdbf87" } },
				},
			}),
		};
		await engine.searchCardsAsObjects(pinned);
		expect(engine.pinnedAnswer).toBe(true);
		expect(asked).toBe(1);
		expect(seen[1]).toEqual(pinned);
	});

	test("a second coordinator is asked under the same sample, and the line says it moved", async () => {
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		try {
			const { engine, seen } = router(() => true, 1);
			const result = await engine.searchCardsAsObjects(OPTS);
			expect(seen.map((o) => o.measureGather)).toEqual([true, true]);
			expect(gatherLogSuffix(result)).toBe(` gather[rpc=0 ask=0 sends=1 neighbour=0 moved=1 ${REPORT}]`);
			const both = await router(() => true, 2)
				.engine.searchCardsAsObjects(OPTS)
				.catch((e: unknown) => e);
			expect(gatherLogSuffix(both)).toContain("moved=1 failed]");
		} finally {
			warn.mockRestore();
		}
	});
});
