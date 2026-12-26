// The SearchEngine DO's half of the fan-out rendezvous.
//
// Isolates cannot see each other, and activeShards is per-isolate state that
// starts at 1, so an isolate which never expands on its own sends everything to
// shard 0 forever. A production ramp on 2026-08-09 measured the consequence:
// four shards open and traffic stuck at ~73/17/10/5 through every stage, ~64%
// of isolates never expanding. The DO is the meeting point, since the isolates
// that need convincing are exactly the ones sending all their traffic here.
//
// The decay is the part worth testing. A plain running max would ratchet: the
// controller's contraction lowers an isolate's width, the isolate re-adopts the
// stale higher announcement on its next RPC, and scale-in becomes impossible.
// WIDTH_TTL_MS is what stops that, and it only works if a stream of LOWER
// reports cannot keep a higher value alive.

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { BUILD_COMMIT } from "../../src/build-info.gen";
import {
	type CatalogPart,
	type CatalogReply,
	collectShares,
	mergeCatalogParts,
	setCatalogWaitsForTests,
} from "../../src/engine/catalog-tables";
import {
	AHEAD_BUDGET_BYTES,
	ISOLATE_KEYS,
	KEY_BUDGET_BYTES,
	KEY_SAMPLES,
	keyBytes,
	sampleKeys,
} from "../../src/engine/deep-page";
import type { RowShaping } from "../../src/engine/gather";
import { carriedBytes, carryRows } from "../../src/engine/next-page";
import { SIBLING_CALL_DEADLINE_MS } from "../../src/engine/remote-engine";
import { encodeReply, REPLY_LZ4 } from "../../src/engine/reply-lz4";
import { resetSiblingMemoryForTests, setSiblingHedgeForTests } from "../../src/engine/sibling-hedge";
import { ARCHIVE_FORMAT_VERSION } from "../../src/engine/store-kv";
import { ENGINE_STREAM_PATH } from "../../src/engine/types";
import { newEngine } from "./wasm-engine";

let clock = 5_000_000;
let nowSpy: ReturnType<typeof spyOn> | null = null;

mock.module("cloudflare:workers", () => ({
	DurableObject: class {
		ctx: unknown;
		env: unknown;
		constructor(ctx: unknown, env: unknown) {
			this.ctx = ctx;
			this.env = env;
		}
	},
}));

/** x22: every bundle the fake engine was asked for, as its arguments. */
const bundlesAsked: unknown[][] = [];

const fakeEngine = {
	searchCardsAsObjects: async () => ({ totalCards: 1, cards: [] }),
	searchCardsAsJson: async () => ({ totalCards: 1, cards: "[]" }),
	cardTypeCounts: async () => ({ creature: 5, elf: 1 }),
	cardKeywordCounts: async () => ({ flying: 1 }),
	setsWithExtras: async () => ["lea"],
	scryfallNamedFuzzyBundle: async (...args: unknown[]) => {
		bundlesAsked.push(args);
		return {
			exact: { rank: bundleRank, present: bundleRank !== null, card: null },
			fuzzy: null,
			candidates: [],
			contained: [],
		};
	},
};
/** x48: the rank the fake engine's bundle answers the needle with (null: it ranks nothing). */
let bundleRank: unknown[] | null = null;

/** The two-step publish's call log, asserted by the prepare/commit suite below. */
const publishCalls: string[] = [];
/** Whether tryGetLoadedEngine reports this object warm (per-label irrelevant here). */
let objectIsWarm = true;
/** A cold load in flight for the object; settleInFlightLoad awaits it and the object comes up warm. */
let inFlightLoad: Promise<void> | null = null;

/**
 * The gather suite's own store, switched on per test. Null keeps every other suite on the plain
 * single-store behaviour: no manifest, no gather ops, an engine that is always already warm.
 */
let gatherStore: {
	/** Resolves when this object's own partition finishes loading. */
	ownLoad: Promise<void>;
	loaded: boolean;
	/** How long the own load reports, in fake-clock ms. */
	ownLoadMs: number;
	events: string[];
	manifest: unknown;
	ops: unknown;
} | null = null;

/** How far the fake clock moves while the names index plans (its printed names' KV read). */
let planIoMs = 0;

/** x22: what this object's names index plans for a fuzzy needle (null: it cannot plan). */
let fuzzyPlanAnswer: { partitions: number[]; everywhere: boolean; stage: string; builtAt: string } | null = null;

/** n15: what this object's names index answers a gathered search (null: it cannot say). */
let namesIndexAnswer: number[] | null = null;
/** n15: the builds namesSearchPartitions was asked for. */
const namesIndexAsked: string[] = [];
/** x47: the packet the fake store answers a collection batch with, and the names index's holders. */
let collectionPacket = new Uint8Array();
/** What the object handed store.ts `collectionPacketOf`, per call: (engine, batch, baseUrl). */
const collectionPacketArgs: unknown[][] = [];
let holdersAnswer: Record<string, number[]> | null = null;
const holdersAsked: string[][] = [];

/** store-vouch.ts: the load context of every getEngine call, for what the caller vouched. */
const engineContexts: { vouchedBuiltAt?: string }[] = [];

/** reply-lz4.ts: the committed codec, and how often each half ran. */
const lz4Engine = newEngine();
type Lz4Glue = { reply_lz4_encode(b: Uint8Array): Uint8Array; reply_lz4_decode(b: Uint8Array): Uint8Array };
const lz4Runs = { encoded: 0, decoded: 0 };
const lz4Codec = {
	encode: (packet: Uint8Array) => {
		lz4Runs.encoded += 1;
		return lz4Engine.use((g) => (g as unknown as Lz4Glue).reply_lz4_encode(packet));
	},
	decode: (frame: Uint8Array) => {
		lz4Runs.decoded += 1;
		return lz4Engine.use((g) => (g as unknown as Lz4Glue).reply_lz4_decode(frame));
	},
};

/** x56: the engine labels the fake isolate holds — the `holds=` of a slow gather's line. */
let residentLabels: string[] = [];

/** The CSV suite's card writer (store.ts `cardWriterFor`): the committed wasm's, or what it throws. */
let cardWriter: ((rowJson: string, baseUrl: string) => string) | null = null;
/** The labels it was asked for. */
const cardWritersAsked: string[] = [];

// The real store is wasm-backed; the rendezvous does not touch it.
mock.module("../../src/engine/store", () => ({
	cardWriterFor: (label: string) => {
		cardWritersAsked.push(label);
		if (cardWriter === null) throw new Error("no card writer in this suite");
		return cardWriter;
	},
	residentEngineLabels: () => residentLabels,
	namesSearchPartitions: async (_env: unknown, _ctx: unknown, _opts: unknown, builtAt: string) => {
		namesIndexAsked.push(builtAt);
		return namesIndexAnswer;
	},
	// n8: imported by search-engine-do for scryfallAutocompleteNames; nothing here routes to it.
	autocompleteFromNames: async () => [],
	// n15: the fuzzy plan's; x22's suite sets what it answers.
	namesFuzzyPlan: async () => {
		// The plan's I/O (the printed names' KV read), on the fake clock: what a wake's `endedAt` moves by.
		clock += planIoMs;
		if (fuzzyPlanAnswer === null) throw new Error("no names index");
		return fuzzyPlanAnswer;
	},
	collectionPacketOf: (...args: unknown[]) => {
		collectionPacketArgs.push(args);
		return collectionPacket;
	},
	// x47: who holds each name, by the names index; the suite sets what it answers.
	namesExactHolders: async (_env: unknown, _ctx: unknown, foldeds: string[]) => {
		holdersAsked.push(foldeds);
		return holdersAnswer === null ? null : { builtAt: "1", holders: foldeds.map((f) => holdersAnswer?.[f] ?? []) };
	},
	getEngine: async (_env: unknown, ctx: { vouchedBuiltAt?: string }) => {
		engineContexts.push(ctx);
		const g = gatherStore;
		if (g && !g.loaded) {
			g.events.push("own:load-start");
			await g.ownLoad;
			clock += g.ownLoadMs;
			g.loaded = true;
			g.events.push("own:loaded");
		}
		return fakeEngine;
	},
	tryGetLoadedEngine: () => (objectIsWarm ? fakeEngine : null),
	settleInFlightLoad: async () => {
		if (inFlightLoad) {
			await inFlightLoad;
			inFlightLoad = null;
			objectIsWarm = true;
		}
	},
	// Imported by search-engine-do for notifyPublish and the two-step publish.
	refreshNow: async () => {
		publishCalls.push("refreshNow");
		return true;
	},
	prefetchStore: async () => {
		publishCalls.push("prefetchStore");
		return true;
	},
	// The cold branch of preparePublish drops a stale build's cache (r3); nothing is loaded.
	pruneToManifest: () => {
		publishCalls.push("pruneToManifest");
		return 0;
	},
	swapToStore: async () => {
		publishCalls.push("swapToStore");
		return true;
	},
	// x23: the cold coordinator's reservation, recorded in the gather suite's event order.
	reserveStoreBuffer: (label: string, manifest: { partitions?: { store_bytes: number }[] }, partition?: number) => {
		const g = gatherStore;
		if (!g || g.loaded) return null;
		const bytes = manifest.partitions?.[partition ?? -1]?.store_bytes;
		g.events.push(`own:reserve ${label} ${bytes}`);
		return bytes === undefined ? null : { bytes, linearBefore: 1_048_576, linearAfter: 1_048_576 + bytes };
	},
	// Imported for the two-phase gather; a null manifest keeps every gather
	// entry point on the local single-store path, which these tests exercise.
	currentManifest: () => (gatherStore?.loaded ? gatherStore.manifest : null),
	gatherOps: () => (gatherStore?.loaded ? gatherStore.ops : null),
	replyLz4: () => lz4Codec,
}));

// The placement probe fetches a trace URL; tests must never touch the network.
// Real exports are preserved for the suites that import them from the plain path.
const placementSpec = "../../src/engine/placement.ts?real-for-rendezvous";
const realPlacement = (await import(placementSpec)) as typeof import("../../src/engine/placement");
mock.module("../../src/engine/placement", () => ({
	...realPlacement,
	probePlacement: () => {},
}));

const { SearchEngine, resetRegionWideForTests } = await import("../../src/engine/search-engine-do");
const { CSV_ROW_FIELDS } = await import("../../src/engine/csv-page");
const { CSV_COLUMNS, cardsToCsv } = await import("../../src/routes/scryfall-compat/csv");
const { CARD_OBJECT_FIELDS } = await import("../../src/routes/scryfall-compat/objects");
const { CSV_TEST_ROWS, projectRow } = await import("./csv-rows");
const { columnsFrameOf } = await import("../../src/engine/columnar");
const { decodeKeyPacket, encodeKeyPacket, encodeRowPacket } = await import("../../src/engine/gather");
const { TAG_CHECK_HEADER } = await import("../../src/engine/remote-engine");
const { decodeTagCheck } = await import("../../src/engine/tag-check");
const { forgetLiveTagAliases, tagAliasesKey } = await import("../../src/engine/tag-aliases");
const { FakeKV } = await import("../routes/harness");
const { resetGatherHealthForTests } = await import("../../src/engine/gather-health");

type Do = {
	searchCardsAsObjects: (opts: unknown, reported?: number) => Promise<{ shards: number; rate: number }>;
};

function makeDo(): Do {
	return new SearchEngine({ waitUntil: () => {} } as never, {} as never) as unknown as Do;
}

test("an instrumented call hands its caller's vouch to the load, and folds the same width", async () => {
	const { vouchingWidth } = await import("../../src/engine/store-vouch");
	engineContexts.length = 0;
	const engine = makeDo();
	expect((await engine.searchCardsAsObjects({ limit: 1 }, vouchingWidth(3, "1794954927"))).shards).toBe(3);
	expect(engineContexts.at(-1)?.vouchedBuiltAt).toBe("1794954927");
	await makeDo().searchCardsAsObjects({ limit: 1 }, 3);
	expect(engineContexts.at(-1)?.vouchedBuiltAt).toBeUndefined();
});

/** One search, returning the announcement it carries back. */
async function report(engine: Do, width?: number): Promise<number> {
	const result = await engine.searchCardsAsObjects({ limit: 1 }, width);
	return result.shards;
}

beforeEach(() => {
	clock = 5_000_000;
	nowSpy = spyOn(Date, "now").mockImplementation(() => clock);
	// Burst season is module state, like the gather's health: one suite's width-4 reports must not
	// put the next suite's replies in a season (and give them a rider they do not expect).
	resetRegionWideForTests();
});

afterEach(() => {
	nowSpy?.mockRestore();
});

describe("the two-step publish delegates swap to COMMIT, never prepare", () => {
	type PublishDo = {
		preparePublish(m?: unknown): Promise<{ prepared: boolean; shards: number }>;
		commitPublish(): Promise<{ swapped: boolean; shards: number }>;
		notifyPublish(m?: unknown): Promise<{ swapped: boolean; shards: number }>;
	};

	/** Just enough SQLite for recordLiveManifest/readLiveManifest. */
	function fakeStorage() {
		let live: string | null = null;
		return {
			sql: {
				exec(query: string, ...b: unknown[]) {
					const q = query.trim();
					if (q.startsWith("INSERT OR REPLACE INTO live_manifest")) live = b[0] as string;
					if (q.startsWith("SELECT json FROM live_manifest")) {
						return { toArray: () => (live === null ? [] : [{ json: live }]) };
					}
					return { toArray: () => [] };
				},
			},
		};
	}

	function makePublishDo(): PublishDo {
		return new SearchEngine(
			{ waitUntil: () => {}, storage: fakeStorage(), id: { name: "engine-wnam-p0" } } as never,
			{} as never,
		) as unknown as PublishDo;
	}

	// PARTITIONED-shaped, which is the only shape any publisher writes — the
	// object above is engine-wnam-p0 and manifestServableBy makes it refuse
	// anything else, which the last test in this suite pins.
	const MANIFEST = {
		store_key: "card-store-v1-1.store",
		store_bytes: 10,
		built_at: "1",
		card_count: 1,
		partition_count: 1,
		format_version: ARCHIVE_FORMAT_VERSION,
		partitions: [{ store_key: "card-store-v1-1-p0.store", store_bytes: 10, chunk_count: 1, card_count: 1 }],
	};

	test("prepare on a WARM object prefetches and does NOT swap", async () => {
		publishCalls.length = 0;
		objectIsWarm = true;
		const r = await makePublishDo().preparePublish(MANIFEST);
		expect(r.prepared).toBe(true);
		expect(publishCalls).toEqual(["prefetchStore"]);
	});

	test("commit on a WARM object swaps from the recorded manifest", async () => {
		publishCalls.length = 0;
		objectIsWarm = true;
		const engine = makePublishDo();
		await engine.preparePublish(MANIFEST);
		const r = await engine.commitPublish();
		expect(r.swapped).toBe(true);
		expect(publishCalls).toEqual(["prefetchStore", "swapToStore"]);
	});

	test("a COLD object acks both steps without loading, only dropping a stale build's cache", async () => {
		publishCalls.length = 0;
		objectIsWarm = false;
		const engine = makePublishDo();
		expect((await engine.preparePublish(MANIFEST)).prepared).toBe(true);
		expect((await engine.commitPublish()).swapped).toBe(false);
		// No prefetch, no swap: the one loader call is the row-delete prune (r3), which loads nothing.
		expect(publishCalls).toEqual(["pruneToManifest"]);
		objectIsWarm = true;
	});

	test("a commit arriving MID-LOAD waits for the load, then swaps", async () => {
		// A request's cold load is streaming when the publish lands. Judged by
		// tryGetLoadedEngine alone the object looks cold, acks both steps, and
		// then finishes its OLD load and serves it under a record naming the new
		// store. Settling the in-flight load first makes it a warm object.
		publishCalls.length = 0;
		objectIsWarm = false;
		let finishLoad: () => void = () => {};
		inFlightLoad = new Promise<void>((resolve) => {
			finishLoad = resolve;
		});
		const engine = makePublishDo();
		const prepared = engine.preparePublish(MANIFEST);
		finishLoad();
		expect((await prepared).prepared).toBe(true);
		expect(publishCalls).toEqual(["prefetchStore"]);
		const r = await engine.commitPublish();
		expect(r.swapped).toBe(true);
		expect(publishCalls).toEqual(["prefetchStore", "swapToStore"]);
		objectIsWarm = true;
	});

	test("commit with nothing recorded is a no-op ack, not a throw", async () => {
		publishCalls.length = 0;
		objectIsWarm = true;
		const r = await makePublishDo().commitPublish();
		expect(r.swapped).toBe(false);
		expect(publishCalls).toEqual([]);
	});

	test("a manifest shape the object's name cannot serve is ACKED but never cached or prefetched", async () => {
		// A pushed manifest with no partition_count — a builder bug, since every
		// publisher emits partitions. The object must refuse to record it (a cached
		// unservable manifest wedges the next cold load) while still acking, so
		// the coordinator's all-or-retry barrier does not wedge on it — and a
		// later commit must find nothing recorded.
		publishCalls.length = 0;
		objectIsWarm = true;
		const engine = makePublishDo();
		const unpartitioned = { store_key: "card-store-v1-9.store", store_bytes: 10, built_at: "9", card_count: 1 };
		expect((await engine.preparePublish(unpartitioned)).prepared).toBe(true);
		expect(publishCalls).toEqual([]); // no prefetch of a shape it cannot hold
		expect((await engine.commitPublish()).swapped).toBe(false); // nothing was recorded
		expect(publishCalls).toEqual([]);
	});

	test("another archive format's manifest is ACKED but never cached or prefetched (x19)", async () => {
		// The previous build's coordinator, reset by a deploy mid-notify, can still reach an object
		// that already runs this build. Its engine would refuse that store after fetching all of it.
		publishCalls.length = 0;
		objectIsWarm = true;
		const engine = makePublishDo();
		const older = { ...MANIFEST, format_version: ARCHIVE_FORMAT_VERSION - 1 };
		expect((await engine.preparePublish(older)).prepared).toBe(true);
		expect(publishCalls).toEqual([]);
		expect((await engine.commitPublish()).swapped).toBe(false);
		expect((await engine.notifyPublish(older)).swapped).toBe(false);
		expect(publishCalls).toEqual([]);
	});
});

describe("announcing the fan-out width", () => {
	test("starts at one and echoes a lone caller", async () => {
		const engine = makeDo();
		expect(await report(engine, 1)).toBe(1);
	});

	test("takes the widest any caller reports", async () => {
		const engine = makeDo();
		await report(engine, 1);
		expect(await report(engine, 4)).toBe(4);
	});

	test("hands an unexpanded caller the width its peers reached", async () => {
		// The whole point: this caller arrived at 1 and leaves knowing 4.
		const engine = makeDo();
		await report(engine, 4);
		expect(await report(engine, 1)).toBe(4);
	});

	test("a caller reporting less does not lower it inside the TTL", async () => {
		const engine = makeDo();
		await report(engine, 4);
		clock += 30_000;
		expect(await report(engine, 2)).toBe(4);
	});

	test("treats a missing width as one, for rolling-update skew", async () => {
		const engine = makeDo();
		expect(await report(engine, undefined)).toBe(1);
	});

	test("clamps nonsense to one rather than announcing it", async () => {
		const engine = makeDo();
		expect(await report(engine, 0)).toBe(1);
		expect(await report(engine, -3)).toBe(1);
		expect(await report(engine, Number.NaN)).toBe(1);
	});
});

describe("the arrival-rate meter", () => {
	/** Fire n searches inside one second and return the last reported rate. */
	async function burst(engine: Do, n: number): Promise<number> {
		let rate = 0;
		for (let i = 0; i < n; i++) rate = (await engine.searchCardsAsObjects({ limit: 1 }, 1)).rate;
		return rate;
	}

	test("reports arrivals per second over the trailing window", async () => {
		const engine = makeDo();
		// 100 in one second, ten-second window: 10/s.
		expect(await burst(engine, 100)).toBeCloseTo(10, 5);
	});

	test("does not saturate above the old 410/s ceiling", async () => {
		// The array it replaced capped at 4096 samples over 10s, so it could
		// never report more than 409.6/s — the production expansion log read
		// "at 410/s", which was the cap rather than the traffic.
		const engine = makeDo();
		expect(await burst(engine, 20_000)).toBeCloseTo(2000, 5);
	});

	test("ages arrivals out once they leave the window", async () => {
		const engine = makeDo();
		await burst(engine, 100);
		clock += 11_000;
		// One arrival in the new window, nothing carried over from the old one.
		expect(await burst(engine, 1)).toBeCloseTo(0.1, 5);
	});

	test("keeps counting across a bucket boundary", async () => {
		const engine = makeDo();
		for (let s = 0; s < 5; s++) {
			await burst(engine, 10);
			clock += 1000;
		}
		// 50 arrivals spread over five buckets, plus this one, all still inside
		// the ten-second window.
		expect(await burst(engine, 1)).toBeCloseTo(5.1, 5);
	});
});

describe("decay, so adoption is not a ratchet", () => {
	test("a width nobody still reports ages out", async () => {
		const engine = makeDo();
		await report(engine, 4);
		clock += 61_000;
		// Everyone has contracted to 2; the announcement follows them down
		// instead of pinning them back at 4 forever.
		expect(await report(engine, 2)).toBe(2);
	});

	test("lower reports cannot keep a stale higher value alive", async () => {
		// The failure this guards: refreshing announcedAt on EVERY report would
		// mean a steady stream of 2s renewed the 4 indefinitely.
		const engine = makeDo();
		await report(engine, 4);
		for (let i = 0; i < 12; i++) {
			clock += 10_000;
			await report(engine, 2);
		}
		expect(await report(engine, 2)).toBe(2);
	});

	test("a still-live width keeps being renewed by callers at that width", async () => {
		const engine = makeDo();
		await report(engine, 4);
		for (let i = 0; i < 10; i++) {
			clock += 30_000;
			expect(await report(engine, 4)).toBe(4);
		}
	});
});

describe("burst season: the region's objects remember it ran two shards (shard-controller.ts BURST_MEMORY_MS)", () => {
	/** An object with a real engine name, so its region is the season's key. */
	function regionDo(label: string): { searchCardsAsObjects: Do["searchCardsAsObjects"] } {
		return new SearchEngine({ waitUntil: () => {}, id: { name: label } } as never, {} as never) as unknown as Do;
	}
	const ask = async (engine: ReturnType<typeof regionDo>, width: number) =>
		(await engine.searchCardsAsObjects({ limit: 1 }, width)) as { shards: number; wideAgoMs?: number };

	test("no word of a season until some caller reports two shards — the free account's every reply", async () => {
		const p0 = regionDo("engine-oc-p0");
		for (let i = 0; i < 5; i++) {
			clock += 10_000;
			const reply = await ask(p0, 1);
			expect(reply.shards).toBe(1);
			expect(reply.wideAgoMs).toBeUndefined();
		}
	});

	test("after a burst, every object of the region says how long ago — for an hour, after its announcement decays", async () => {
		const p3 = regionDo("engine-me-p3");
		const p7 = regionDo("engine-me-p7");
		await ask(p3, 2);
		clock += 12 * 60_000;
		// The announcement went back to one long ago (WIDTH_TTL_MS); the season did not.
		expect(await ask(p3, 1)).toMatchObject({ shards: 1, wideAgoMs: 12 * 60_000 });
		// And it is the REGION's season: another partition object in this isolate says the same.
		expect((await ask(p7, 1)).wideAgoMs).toBe(12 * 60_000);
		clock += 48 * 60_000 + 1;
		expect((await ask(p3, 1)).wideAgoMs).toBeUndefined();
	});
});

describe("a cold gather wakes every partition at once", () => {
	// The coordinator used to acquire its OWN store before fanning out, so a cold region paid two
	// loads back to back: measured 2026-09-22, the coordinator loaded by +1.6s and the siblings'
	// loads only began after it. The fan-out needs the partition COUNT, which the pushed manifest
	// already names, so the siblings must be asked before the coordinator's load completes.

	const WIDE = {
		store_key: "card-store-v1-7.store",
		store_bytes: 20,
		built_at: "7",
		card_count: 2,
		partition_count: 2,
		format_version: ARCHIVE_FORMAT_VERSION,
		partitions: [
			{ store_key: "card-store-v1-7-p0.store", store_bytes: 10, chunk_count: 1, card_count: 1 },
			{ store_key: "card-store-v1-7-p1.store", store_bytes: 10, chunk_count: 1, card_count: 1 },
		],
	};
	const row = (p: number) => new TextEncoder().encode(`{"name":"p${p}"}`);
	const packet = (p: number, inline: number) =>
		encodeKeyPacket({
			total: 1,
			entries: [{ key: new Uint8Array([p + 1]), vpid: 0 }],
			inlineRows: inline > 0 ? [row(p)] : [],
		});

	type GatherDo = {
		gatherSearchAsJson(
			opts: unknown,
			shape: string,
			reported?: number,
		): Promise<{ totalCards: number; cardsBytes: Uint8Array; acquireMs: number }>;
	};

	/** What each sibling `searchKeys` was told the gather's router vouched for (store-vouch.ts). */
	const siblingVouches: (string | undefined)[] = [];

	/** `recorded`: whether this object was ever told of a manifest; if not, only its own load names a width. */
	function coldGather(siblingAcquireMs: number, recorded = true) {
		let finishOwnLoad = () => {};
		const events: string[] = [];
		gatherStore = {
			ownLoad: new Promise<void>((resolve) => {
				finishOwnLoad = resolve;
			}),
			loaded: false,
			ownLoadMs: 900,
			events,
			manifest: WIDE,
			ops: {
				storeKey: "card-store-v1-7-p0.store",
				sortKeyVersion: () => 1,
				queryKeys: () => packet(0, 0),
				fetchRows: () => encodeRowPacket([row(0)]),
			},
		};
		const sibling = {
			async searchKeys(opts: { vouchedBuild?: string }, inline: number) {
				events.push("p1:searchKeys");
				siblingVouches.push(opts.vouchedBuild);
				// The sibling is asked while the coordinator is still loading; let that load finish
				// only now, so the order is observable.
				finishOwnLoad();
				return {
					packed: packet(1, inline),
					storeKey: "card-store-v1-7-p1.store",
					sortKeyVersion: 1,
					shape: "rows",
					acquireMs: siblingAcquireMs,
				};
			},
			async fetchRows() {
				return { rowsBytes: encodeRowPacket([row(1)]), shape: "rows" };
			},
		};
		if (!recorded) finishOwnLoad();
		const live = JSON.stringify(WIDE);
		const storage = {
			sql: {
				exec(query: string) {
					if (recorded && query.trim().startsWith("SELECT json FROM live_manifest"))
						return { toArray: () => [{ json: live }] };
					return { toArray: () => [] };
				},
			},
		};
		const env = {
			SEARCH_ENGINE: {
				idFromName: (name: string) => name,
				get: (name: string) => {
					if (name !== "engine-wnam-p1") throw new Error(`unexpected sibling ${name}`);
					return sibling;
				},
			},
		};
		const engine = new SearchEngine(
			{ waitUntil: () => {}, storage, id: { name: "engine-wnam-p0" } } as never,
			env as never,
		) as unknown as GatherDo;
		return { engine, events };
	}

	const OPTS = { filterTreeJson: "{}", unique: "printing", orderby: "name", limit: 2, offset: 0, fields: ["name"] };

	afterEach(() => {
		gatherStore = null;
	});

	test("the router's vouch reaches the coordinator's own load and every sibling it wakes — and only the router's", async () => {
		const { vouchingWidth } = await import("../../src/engine/store-vouch");
		siblingVouches.length = 0;
		engineContexts.length = 0;
		await coldGather(0).engine.gatherSearchAsJson(OPTS, "rows", vouchingWidth(1, "7"));
		expect(siblingVouches).toEqual(["7"]);
		expect(engineContexts.map((c) => c.vouchedBuiltAt)).toContain("7");

		// A bare width vouches for nothing, whatever the options claim: the coordinator passes on
		// what ITS caller reported, never a field that merely arrived.
		gatherStore = null;
		siblingVouches.length = 0;
		engineContexts.length = 0;
		await coldGather(0).engine.gatherSearchAsJson({ ...OPTS, vouchedBuild: "7" }, "rows", 1);
		expect(siblingVouches).toEqual([undefined]);
		expect(engineContexts.every((c) => c.vouchedBuiltAt === undefined)).toBe(true);
	});

	test("siblings are asked before the coordinator's own store has loaded", async () => {
		const { engine, events } = coldGather(0);
		const page = await engine.gatherSearchAsJson(OPTS, "rows");
		expect(events.indexOf("p1:searchKeys")).toBeGreaterThanOrEqual(0);
		expect(events.indexOf("p1:searchKeys")).toBeLessThan(events.indexOf("own:loaded"));
		expect(page.totalCards).toBe(2);
		expect(new TextDecoder().decode(page.cardsBytes)).toBe('[{"name":"p0"},{"name":"p1"}]');
	});

	test("a cold coordinator reserves its own store's memory before asking any sibling (x23)", async () => {
		// Workers cancels an invocation's still-connecting DO calls when its memory jumps, and the
		// coordinator's own load is a ~45MB jump: the reservation must land before the fan-out.
		const { engine, events } = coldGather(0);
		await engine.gatherSearchAsJson(OPTS, "rows");
		expect(events[0]).toBe("own:reserve engine-wnam-p0 10");
		expect(events.filter((e) => e.startsWith("own:reserve"))).toHaveLength(1);
		// ...and the load itself still runs alongside the siblings' (a2432b3).
		expect(events.indexOf("p1:searchKeys")).toBeLessThan(events.indexOf("own:loaded"));
	});

	test("a warm coordinator reserves nothing", async () => {
		const { engine, events } = coldGather(0);
		await engine.gatherSearchAsJson(OPTS, "rows");
		events.length = 0;
		await engine.gatherSearchAsJson(OPTS, "rows");
		expect(events.filter((e) => e.startsWith("own:"))).toEqual([]);
		expect(events).toContain("p1:searchKeys");
	});

	test("the page reports the longest wake anywhere in the fan-out, not only its own", async () => {
		// A sibling that woke inflates the page's wall time. Reporting 0 over it handed the
		// autoscaler a multi-second "warm" latency sample.
		const { engine } = coldGather(2_400);
		const page = await engine.gatherSearchAsJson(OPTS, "rows");
		expect(page.acquireMs).toBe(2_400);
	});

	test("the coordinator's own wake counts when it is the longest", async () => {
		const { engine } = coldGather(0);
		const page = await engine.gatherSearchAsJson(OPTS, "rows");
		expect(page.acquireMs).toBe(900);
	});

	test("measured, a load that was the only way to learn the width is in the report, and the page's own is as it was", async () => {
		const { engine, events } = coldGather(0, false);
		const sampled = { ...OPTS, measureGather: true };
		const page = (await engine.gatherSearchAsJson(sampled, "rows")) as { acquireMs: number; gatherReport?: string };
		// Loaded before anyone was asked, so no reply carries it.
		expect(events).toEqual(["own:load-start", "own:loaded", "p1:searchKeys"]);
		expect(page.gatherReport).toMatch(/ prep=900 .* load=900 /);
		expect(page.acquireMs).toBe(0);
	});

	describe("a cold coordinator at twelve partitions asks all eleven siblings in one wave (sibling-split.ts)", () => {
		const WIDTH = 12;
		const TWELVE = {
			store_key: "card-store-v1-7.store",
			store_bytes: 10 * WIDTH,
			built_at: "7",
			card_count: WIDTH,
			partition_count: WIDTH,
			format_version: ARCHIVE_FORMAT_VERSION,
			partitions: Array.from({ length: WIDTH }, (_, p) => ({
				store_key: `card-store-v1-7-p${p}.store`,
				store_bytes: 10,
				chunk_count: 1,
				card_count: 1,
			})),
		};

		/**
		 * The coordinator engine-wnam-p0 and eleven siblings that each answer only once all eleven have
		 * been asked, or after `patienceMs` — so the most ever open at once says whether the gather sent
		 * them in one wave (eleven) or two (six, then the rest as slots free).
		 */
		function twelveWide(coordinatorCold: boolean, patienceMs = 60) {
			const events: string[] = [];
			/** What each sibling's fetchRows was called with. */
			const rowArgs: unknown[][] = [];
			gatherStore = {
				ownLoad: Promise.resolve(),
				loaded: !coordinatorCold,
				ownLoadMs: 0,
				events,
				manifest: TWELVE,
				ops: {
					storeKey: "card-store-v1-7-p0.store",
					sortKeyVersion: () => 1,
					queryKeys: () => packet(0, 0),
					fetchRows: () => encodeRowPacket([row(0)]),
				},
			};
			const asked = new Set<number>();
			let open = 0;
			let maxOpen = 0;
			let releaseAll = () => {};
			const everyoneAsked = new Promise<void>((resolve) => {
				releaseAll = resolve;
			});
			const sibling = (p: number) => ({
				async searchKeys(_opts: unknown, inline: number, shaping: { shape: string }) {
					events.push(`p${p}:searchKeys`);
					asked.add(p);
					open += 1;
					maxOpen = Math.max(maxOpen, open);
					if (asked.size === WIDTH - 1) releaseAll();
					await Promise.race([everyoneAsked, new Promise((resolve) => setTimeout(resolve, patienceMs))]);
					open -= 1;
					return {
						packed: packet(p, inline),
						storeKey: `card-store-v1-7-p${p}.store`,
						sortKeyVersion: 1,
						shape: shaping.shape,
						acquireMs: 0,
					};
				},
				async fetchRows(...args: unknown[]) {
					rowArgs.push(args);
					// Evicted since its keys, says the one that is asked to say.
					const woke = args[4] === true ? { warm: false, acquireMs: 775 } : {};
					return { rowsBytes: encodeRowPacket([row(p)]), shape: "rows", ...woke };
				},
			});
			const live = JSON.stringify(TWELVE);
			const storage = {
				sql: {
					exec(query: string) {
						if (query.trim().startsWith("SELECT json FROM live_manifest")) return { toArray: () => [{ json: live }] };
						return { toArray: () => [] };
					},
				},
			};
			const groups: number[][] = [];
			const selfId = { name: "engine-wnam-p0" };
			let engine: GatherDo & {
				searchKeysGroup(o: unknown, i: number, s: unknown, partitions: number[], width: number): Promise<unknown>;
			};
			const env = {
				SEARCH_ENGINE: {
					idFromName: (name: string) => name,
					get: (id: string | typeof selfId) => {
						// The coordinator's call to ITSELF: another invocation of the same object.
						if (id === selfId) {
							return {
								searchKeysGroup: (o: unknown, i: number, s: unknown, partitions: number[], width: number) => {
									groups.push(partitions);
									return engine.searchKeysGroup(o, i, s, partitions, width);
								},
							};
						}
						const m = /^engine-wnam-p(\d+)$/.exec(id as string);
						if (!m) throw new Error(`unexpected object ${String(id)}`);
						return sibling(Number(m[1]));
					},
				},
			};
			engine = new SearchEngine({ waitUntil: () => {}, storage, id: selfId } as never, env as never) as never;
			return { engine, events, groups, rowArgs, maxOpen: () => maxOpen };
		}

		const expectedPage = `[${Array.from({ length: 2 }, (_, p) => `{"name":"p${p}"}`).join(",")}]`;

		beforeEach(() => resetSiblingMemoryForTests());
		afterEach(() => {
			gatherStore = null;
		});

		test("cold, with no sibling heard from: five asked here, six by its second invocation, all eleven at once", async () => {
			const { engine, events, groups, maxOpen } = twelveWide(true);
			const page = await engine.gatherSearchAsJson(OPTS, "rows");
			expect(groups).toEqual([[6, 7, 8, 9, 10, 11]]);
			expect(maxOpen()).toBe(WIDTH - 1);
			expect(events.filter((e) => e.endsWith(":searchKeys"))).toHaveLength(WIDTH - 1);
			expect(page.totalCards).toBe(WIDTH);
			expect(new TextDecoder().decode(page.cardsBytes)).toBe(expectedPage);
		});

		test("warm, the same gather is one invocation: six open, the rest as slots free, the same page", async () => {
			const { engine, groups, maxOpen } = twelveWide(false, 5);
			const page = await engine.gatherSearchAsJson(OPTS, "rows");
			expect(groups).toEqual([]);
			expect(maxOpen()).toBe(6);
			expect(page.totalCards).toBe(WIDTH);
			expect(new TextDecoder().decode(page.cardsBytes)).toBe(expectedPage);
		});

		// gather-telemetry.ts, through the real coordinator: its split, its limiter, its two transports.
		describe("measured", () => {
			const SAMPLED = { ...OPTS, measureGather: true };
			type Measured = { cardsBytes: Uint8Array; gatherReport?: string };
			const fields = (report: string | null | undefined): Record<string, number> =>
				Object.fromEntries((report ?? "").split(" ").map((f) => [f.split("=")[0], Number(f.split("=")[1])]));
			const keyBytes = (inline: number) =>
				Array.from({ length: WIDTH - 1 }, (_, i) => packet(i + 1, inline).byteLength).reduce((a, b) => a + b, 0);

			test("warm: eleven calls, five of which found no slot, and no relay", async () => {
				const { engine, groups } = twelveWide(false, 5);
				const page = (await engine.gatherSearchAsJson(SAMPLED, "rows")) as Measured;
				expect(new TextDecoder().decode(page.cardsBytes)).toBe(expectedPage);
				expect(groups).toEqual([]);
				const report = fields(page.gatherReport);
				expect(report).toMatchObject({
					...{ passes: 1, asked: WIDTH, remote: WIDTH - 1, own_warm: 1, unknown: WIDTH - 1 },
					...{ calls: WIDTH - 1, rpcs: WIDTH - 1, retries: 0, hedges: 0, failed: 0, queued: 5 },
					...{ key_bytes: keyBytes(1), page: 2, own_rows: 1, inline: WIDTH - 1, inline_used: 1, row_calls: 0 },
				});
				expect(report.relay_sends).toBeUndefined();
			});

			test("cold: the six relayed siblings are counted once, and the relay is one more call beside them", async () => {
				objectIsWarm = false;
				try {
					const { engine, groups } = twelveWide(true);
					const page = (await engine.gatherSearchAsJson(SAMPLED, "rows")) as Measured;
					expect(new TextDecoder().decode(page.cardsBytes)).toBe(expectedPage);
					expect(groups).toEqual([[6, 7, 8, 9, 10, 11]]);
					const relayed = [6, 7, 8, 9, 10, 11].reduce((sum, p) => sum + packet(p, 1).byteLength, 0);
					expect(fields(page.gatherReport)).toMatchObject({
						...{ own_warm: 0, calls: WIDTH - 1, rpcs: WIDTH - 1, queued: 0, failed: 0, key_bytes: keyBytes(1) },
						...{ relay_sends: 1, relay_replies: 6, relay_bytes: relayed },
					});
				} finally {
					objectIsWarm = true;
				}
			});

			test("the streamed page carries the same report in its header, and only when asked", async () => {
				const { engine } = twelveWide(false, 5);
				const ask = async (opts: unknown) => {
					const envelope = { pretty: false, pageOffset: 0, noMatchDetails: "" };
					const body = JSON.stringify({ call: "cards2", opts, baseUrl: "https://x", envelope });
					return (engine as unknown as { fetch(r: Request): Promise<Response> }).fetch(
						new Request(`https://engine${ENGINE_STREAM_PATH}`, { method: "POST", body }),
					);
				};
				const [measured, plain] = [await ask(SAMPLED), await ask(OPTS)];
				expect(fields(measured.headers.get("x-gather-report"))).toMatchObject({ v: 1, calls: WIDTH - 1 });
				expect(plain.headers.has("x-gather-report")).toBe(false);
				expect(await measured.text()).toBe(await plain.text());
			});

			test("a sibling that had to load again for its rows is cold, and its load is the gather's longest", async () => {
				const { engine, rowArgs } = twelveWide(false, 5);
				const page = (await engine.gatherSearchAsJson({ ...SAMPLED, offset: 1 }, "rows")) as Measured & {
					acquireMs: number;
				};
				expect(fields(page.gatherReport)).toMatchObject({ row_calls: 2, cold: 2, unknown: WIDTH - 3, load: 775 });
				// The autoscaler's rider is phase 1's, as it always was.
				expect(page.acquireMs).toBe(0);
				rowArgs.length = 0;
				await engine.gatherSearchAsJson({ ...OPTS, offset: 1 }, "rows");
				expect(rowArgs.map((args) => args.length)).toEqual([4, 4]);
			});

			test("a partition's rows say what its store was before it was loaded, when asked to", async () => {
				const rows = async (...measure: true[]) => {
					const { engine } = twelveWide(true);
					Object.assign(gatherStore as object, { ownLoadMs: 900 });
					objectIsWarm = false;
					const own = engine as unknown as { fetchRows(...args: unknown[]): Promise<object> };
					const key = "card-store-v1-7-p0.store";
					return own.fetchRows([0], ["name"], key, { shape: "rows", baseUrl: "" }, ...measure);
				};
				try {
					expect(await rows(true)).toMatchObject({ shape: "rows", warm: false, acquireMs: 900 });
					expect(Object.keys(await rows()).sort()).toEqual(["rowsBytes", "shape"]);
				} finally {
					objectIsWarm = true;
				}
			});

			test("unmeasured, neither the page nor a sibling's reply nor a relay gains a field", async () => {
				for (const cold of [false, true]) {
					const { engine } = twelveWide(cold, 5);
					expect(await engine.gatherSearchAsJson(OPTS, "rows")).not.toHaveProperty("gatherReport");
					const shaping = { shape: "rows", baseUrl: "" };
					const own = engine as unknown as { searchKeys(o: unknown, i: number, s: unknown): Promise<object> };
					expect(await own.searchKeys(OPTS, 0, shaping)).not.toHaveProperty("warm");
					expect(await own.searchKeys(SAMPLED, 0, shaping)).toMatchObject({ warm: true });
					expect(await engine.searchKeysGroup(OPTS, 0, shaping, [6, 7], WIDTH)).not.toHaveProperty("measure");
				}
			});
		});
	});
});

describe("a gather awaiting its siblings is concurrency, not queue depth", () => {
	// 2026-09-22 08:20:56, DeckGen: 11 isolates opened weur-1 on "sustained queue depth" within
	// 230ms, with no store load anywhere in weur for the 25s before. On a warm object every
	// non-gather handler runs to completion before the next RPC is delivered, so the only thing
	// that could have been "in flight" at an arrival was a gather waiting on its siblings.
	test("an arrival during an in-flight warm gather reports load 0, and so does a second gather", async () => {
		let releaseSibling = () => {};
		const siblingGate = new Promise<void>((resolve) => {
			releaseSibling = resolve;
		});
		const row = new TextEncoder().encode('{"name":"x"}');
		const keys = (p: number) =>
			encodeKeyPacket({ total: 1, entries: [{ key: new Uint8Array([p + 1]), vpid: 0 }], inlineRows: [row] });
		gatherStore = {
			ownLoad: Promise.resolve(),
			loaded: true,
			ownLoadMs: 0,
			events: [],
			manifest: {
				store_key: "card-store-v1-7.store",
				store_bytes: 20,
				built_at: "7",
				card_count: 2,
				partition_count: 2,
				format_version: ARCHIVE_FORMAT_VERSION,
				partitions: [
					{ store_key: "card-store-v1-7-p0.store", store_bytes: 10, chunk_count: 1, card_count: 1 },
					{ store_key: "card-store-v1-7-p1.store", store_bytes: 10, chunk_count: 1, card_count: 1 },
				],
			},
			ops: {
				storeKey: "card-store-v1-7-p0.store",
				sortKeyVersion: () => 1,
				queryKeys: () => keys(0),
				fetchRows: () => encodeRowPacket([row]),
			},
		};
		const sibling = {
			async searchKeys() {
				await siblingGate;
				return {
					packed: keys(1),
					storeKey: "card-store-v1-7-p1.store",
					sortKeyVersion: 1,
					shape: "rows",
					acquireMs: 0,
				};
			},
			async fetchRows() {
				return { rowsBytes: encodeRowPacket([row]), shape: "rows" };
			},
		};
		const env = { SEARCH_ENGINE: { idFromName: (n: string) => n, get: () => sibling } };
		const storage = { sql: { exec: () => ({ toArray: () => [] }) } };
		const engine = new SearchEngine(
			{ waitUntil: () => {}, storage, id: { name: "engine-weur-p0" } } as never,
			env as never,
		) as unknown as {
			gatherSearchAsJson(o: unknown, shape: string): Promise<{ load: number }>;
			searchCardsAsObjects(o: unknown): Promise<{ load: number }>;
		};
		const OPTS = { filterTreeJson: "{}", unique: "printing", orderby: "name", limit: 2, offset: 0, fields: ["name"] };
		try {
			const first = engine.gatherSearchAsJson(OPTS, "rows");
			const second = engine.gatherSearchAsJson(OPTS, "rows");
			// Both gathers are now parked on their sibling; a plain search arrives.
			const plain = await engine.searchCardsAsObjects({ limit: 1 });
			expect(plain.load).toBe(0);
			releaseSibling();
			expect((await first).load).toBe(0);
			expect((await second).load).toBe(0);
		} finally {
			gatherStore = null;
		}
	});
});

describe("a name-only gather asks only the partitions its names index names (n15)", () => {
	const WIDE = {
		store_key: "card-store-v1-7.store",
		store_bytes: 30,
		built_at: "7",
		card_count: 3,
		partition_count: 3,
		format_version: ARCHIVE_FORMAT_VERSION,
		partitions: [0, 1, 2].map((k) => ({
			store_key: `card-store-v1-7-p${k}.store`,
			store_bytes: 10,
			chunk_count: 1,
			card_count: 1,
		})),
	};
	const row = (p: number) => new TextEncoder().encode(`{"name":"p${p}"}`);
	/** One card as the shape asked for: its row, or its columns' values alone. */
	const frame = (p: number, shape = "rows") =>
		shape === "columns" ? columnsFrameOf({ name: `p${p}` }, ["name"]) : row(p);
	const packet = (p: number, inline: number, shape?: string) =>
		encodeKeyPacket({
			total: 1,
			entries: [{ key: new Uint8Array([p + 1]), vpid: 0 }],
			inlineRows: inline > 0 ? [frame(p, shape)] : [],
		});
	type Shaping = { shape: string };
	type GatherDo = {
		gatherSearchAsJson(opts: unknown, shape: string): Promise<{ totalCards: number; cardsBytes: Uint8Array }>;
	};

	function gather(siblingBuild = "7") {
		const asked: number[] = [];
		/** The options each sibling was asked with. */
		const sent: unknown[] = [];
		gatherStore = {
			ownLoad: Promise.resolve(),
			loaded: true,
			ownLoadMs: 0,
			events: [],
			manifest: WIDE,
			ops: {
				storeKey: "card-store-v1-7-p0.store",
				sortKeyVersion: () => 1,
				queryKeys: () => {
					asked.push(0);
					return packet(0, 0);
				},
				fetchRows: (_v: unknown, _f: unknown, { shape }: Shaping) => encodeRowPacket([frame(0, shape)]),
			},
		};
		const sibling = (p: number) => ({
			async searchKeys(opts: unknown, inline: number, { shape }: Shaping) {
				asked.push(p);
				sent.push(opts);
				return {
					packed: packet(p, inline, shape),
					storeKey: `card-store-v1-${siblingBuild}-p${p}.store`,
					sortKeyVersion: 1,
					shape,
				};
			},
			async fetchRows(_v: unknown, _f: unknown, _key: string, { shape }: Shaping) {
				return { rowsBytes: encodeRowPacket([frame(p, shape)]), shape };
			},
			async notifyPublish() {
				return { swapped: false, shards: 1 };
			},
		});
		const env = {
			SEARCH_ENGINE: {
				idFromName: (name: string) => name,
				get: (name: string) => sibling(Number(name.slice(-1))),
			},
		};
		const storage = { sql: { exec: () => ({ toArray: () => [] }) } };
		const engine = new SearchEngine(
			{ waitUntil: () => {}, storage, id: { name: "engine-wnam-p0" } } as never,
			env as never,
		) as unknown as GatherDo;
		return { engine, asked, sent };
	}
	const NAME_TREE = JSON.stringify({
		node_type: "CardBinaryOperatorNode",
		kwargs: {
			op: ":",
			lhs: { node_type: "CardAttributeNode", kwargs: { attribute_name: "card_name" } },
			rhs: { node_type: "CollatedNameValueNode", kwargs: { value: "bolt" } },
		},
	});
	const OPTS = { filterTreeJson: NAME_TREE, unique: "card", orderby: "name", limit: 5, offset: 0, fields: ["name"] };
	const text = (b: Uint8Array) => new TextDecoder().decode(b);

	afterEach(() => {
		gatherStore = null;
		namesIndexAnswer = null;
		namesIndexAsked.length = 0;
	});

	test("the named partitions alone, and the page is the same as theirs in the full gather", async () => {
		namesIndexAnswer = [2];
		const { engine, asked } = gather();
		const page = await engine.gatherSearchAsJson({ ...OPTS, namesBuild: "7" }, "rows");
		expect(asked).toEqual([2]);
		expect(namesIndexAsked).toEqual(["7"]);
		expect(page.totalCards).toBe(1);
		expect(text(page.cardsBytes)).toBe('[{"name":"p2"}]');
	});

	/** A search whose one tag was resolved by build 6, sent to objects that serve build 7. */
	const TAGGED = { ...OPTS, tagSpellings: { build: "6", oracle: [{ slug: "x", to: ["old"] }], art: [] } };
	const RENAMED = { build: "7", oracle: [{ slug: "x", to: ["new"] }], art: [] };
	type Checked = Promise<{ tagCheck?: unknown; answeredBuild?: string; totalCards: number }>;
	type Calls = Record<string, (...args: unknown[]) => Checked>;
	/** The objects' KV, with their build's alias map. */
	const withMap = (engine: unknown) => {
		forgetLiveTagAliases();
		const kv = new FakeKV();
		kv.put(tagAliasesKey(ARCHIVE_FORMAT_VERSION, "7"), '{"oracle":{"x":"new"},"art":{}}');
		(engine as { env: Record<string, unknown> }).env.STORE_KV = kv;
		return kv;
	};

	test("every gathered search checks the tags it was sent with against the build its rows are of", async () => {
		const { engine } = gather();
		const kv = withMap(engine);
		for (const [call, ...rest] of [
			["gatherSearchAsObjects"],
			["gatherSearchAsJson", "rows"],
			["gatherSearchAsJson", "columnar"],
		] as const) {
			const run = (opts: unknown) => (engine as unknown as Calls)[call]?.(opts, ...rest) as Checked;
			expect((await run(TAGGED)).tagCheck).toEqual(RENAMED);
			const same = { ...TAGGED.tagSpellings, build: "7" };
			expect((await run({ ...OPTS, tagSpellings: same })).tagCheck).toEqual({ build: "7", oracle: [], art: [] });
			// A search that sent none gets the reply it always got.
			const plain = await run(OPTS);
			expect([plain.tagCheck, plain.answeredBuild]).toEqual([undefined, undefined]);
		}
		expect(kv.reads.length).toBe(1);
	});

	test("the partitions of a gather are not sent the tags: the coordinator checks for them all", async () => {
		const { engine, sent } = gather();
		withMap(engine);
		await (engine as unknown as Calls).gatherSearchAsJson?.(TAGGED, "rows");
		expect(sent.length).toBeGreaterThan(0);
		for (const opts of sent) expect(opts).not.toHaveProperty("tagSpellings");
	});

	test("so does every search answered from this object's own store, and a random draw", async () => {
		const { engine } = gather();
		withMap(engine);
		const own = engine as unknown as Calls;
		const store = fakeEngine as typeof fakeEngine & Record<string, unknown>;
		const cards = async () => ({ totalCards: 1, cardsBytes: new Uint8Array(), rowCount: 0 });
		Object.assign(store, { scryfallSearch: cards, randomCardsAsJson: cards });
		try {
			for (const [call, args] of [
				["searchCardsAsObjects", [TAGGED]],
				["searchCardsAsJson", [TAGGED, "rows"]],
				["scryfallSearch", [TAGGED, "https://x"]],
				["randomCardsAsJson", [1, [], "rows", "{}", TAGGED.tagSpellings]],
			] as const) {
				const { tagCheck, answeredBuild, totalCards } = await (own[call] as Calls[string])(...args);
				expect({ call, tagCheck, answeredBuild, totalCards }).toEqual({
					call,
					tagCheck: RENAMED,
					answeredBuild: undefined,
					totalCards: 1,
				});
			}
		} finally {
			delete store.scryfallSearch;
			delete store.randomCardsAsJson;
		}
	});

	test("no partition holds a match: the empty page, with no partition asked", async () => {
		namesIndexAnswer = [];
		const { engine, asked } = gather();
		const page = await engine.gatherSearchAsJson({ ...OPTS, namesBuild: "7" }, "rows");
		expect(asked).toEqual([]);
		expect(page.totalCards).toBe(0);
		expect(text(page.cardsBytes)).toBe("[]");
	});

	test("an index that cannot say, no pinned build, or a partition number out of range: every partition", async () => {
		for (const [answer, opts] of [
			[null, { ...OPTS, namesBuild: "7" }],
			[[1], OPTS],
			[[3], { ...OPTS, namesBuild: "7" }],
		] as const) {
			namesIndexAnswer = answer as number[] | null;
			const { engine, asked } = gather();
			const page = await engine.gatherSearchAsJson(opts, "rows");
			expect(asked.sort()).toEqual([0, 1, 2]);
			expect(page.totalCards).toBe(3);
		}
	});

	test("a filter that plainly reads more than names never asks the index (nor waits on this store for it)", async () => {
		namesIndexAnswer = [2];
		const { engine, asked } = gather();
		await engine.gatherSearchAsJson({ ...OPTS, filterTreeJson: '{"node_type":"TrueNode"}', namesBuild: "7" }, "rows");
		expect(namesIndexAsked).toEqual([]);
		expect(asked.sort()).toEqual([0, 1, 2]);
	});

	test("partitions answering from another build than the index's: thrown away, every partition asked", async () => {
		namesIndexAnswer = [1];
		const { engine, asked } = gather("8");
		await engine.gatherSearchAsJson({ ...OPTS, namesBuild: "7" }, "rows").catch(() => {});
		// The pruned run asked partition 1 (and re-asked it as a straggler); the fallback asks all.
		expect(asked.includes(0)).toBe(true);
		expect(asked.includes(2)).toBe(true);
	});

	test("measured, the load spent asking an index that could not say is in the report", async () => {
		namesIndexAnswer = null;
		const { engine } = gather();
		Object.assign(gatherStore as object, { loaded: false, ownLoadMs: 900 });
		const opts = { ...OPTS, namesBuild: "7", measureGather: true };
		const page = (await engine.gatherSearchAsJson(opts, "rows")) as { gatherReport?: string };
		expect(page.gatherReport).toMatch(/ prep=900 .* load=900 /);
	});

	// y1: a search restricted to a list of cards names its partitions itself (card-restriction.ts).
	describe("a card-list gather asks only the partitions the router listed (y1)", () => {
		const LIST_TREE = JSON.stringify({
			node_type: "OrNode",
			kwargs: {
				operands: [
					{ node_type: "ExactNameNode", kwargs: { value: "a" } },
					{ node_type: "ExactNameNode", kwargs: { value: "b" } },
				],
			},
		});
		const LIST = { ...OPTS, filterTreeJson: LIST_TREE };

		test("the listed partitions alone, merged in order, and never the names index", async () => {
			namesIndexAnswer = [1];
			const { engine, asked } = gather();
			const page = await engine.gatherSearchAsJson(
				{ ...LIST, namesBuild: "7", gatherPartitions: { build: "7", partitions: [0, 2] } },
				"rows",
			);
			expect(asked.sort()).toEqual([0, 2]);
			expect(namesIndexAsked).toEqual([]);
			expect(page.totalCards).toBe(2);
			expect(text(page.cardsBytes)).toBe('[{"name":"p0"},{"name":"p2"}]');
		});

		test("a list of ONE partition — another object's — is a gather of one", async () => {
			const { engine, asked } = gather();
			const page = await engine.gatherSearchAsJson(
				{ ...LIST, gatherPartitions: { build: "7", partitions: [1] } },
				"rows",
			);
			expect(asked).toEqual([1]);
			expect(text(page.cardsBytes)).toBe('[{"name":"p1"}]');
		});

		test("a list for another build than this object loaded, out of range, unordered or empty: every partition", async () => {
			for (const list of [
				{ build: "6", partitions: [1] },
				{ build: "7", partitions: [1, 3] },
				{ build: "7", partitions: [2, 1] },
				{ build: "7", partitions: [] },
				{ build: "", partitions: [1] },
			]) {
				const { engine, asked } = gather();
				const page = await engine.gatherSearchAsJson({ ...LIST, gatherPartitions: list }, "rows");
				expect(asked.sort()).toEqual([0, 1, 2]);
				expect(page.totalCards).toBe(3);
			}
		});

		test("listed partitions that answer from another build: thrown away, every partition asked", async () => {
			const { engine, asked } = gather("8");
			await engine
				.gatherSearchAsJson({ ...LIST, gatherPartitions: { build: "7", partitions: [1, 2] } }, "rows")
				.catch(() => {});
			expect(asked.includes(0)).toBe(true);
		});
	});
});

describe("one object merges the catalog tables of every partition (catalog-tables.ts)", () => {
	const MANIFEST = {
		store_key: "card-store-v1-7.store",
		built_at: "7",
		partition_count: 12,
		format_version: ARCHIVE_FORMAT_VERSION,
		partitions: Array.from({ length: 12 }, (_, p) => ({
			store_key: `card-store-v1-7-p${p}.store`,
			store_bytes: 100 + p,
			chunk_count: 1,
			card_count: 1,
		})),
	};
	type Part = { storeKey?: string; types: object; keywords: object; setsWithExtras: string[] };
	type CatalogDo = {
		typeAndKeywordCounts(): Promise<Part>;
		catalogTables(): Promise<CatalogReply>;
	};
	const part = (p: number): Part => ({
		storeKey: MANIFEST.store_key,
		types: { creature: 1, [`t${p}`]: p },
		keywords: p % 2 ? { flying: 2 } : { trample: 1 },
		setsWithExtras: p === 3 ? ["zzz", "lea"] : [],
	});

	/** Partition 0's object among eleven siblings; `answer` is what sibling `p` does. */
	function region(
		answer: (p: number) => Promise<Part> = async (p) => part(p),
		loaded = true,
		/** What a cold object with no record of its own reads the width from. */
		kvManifest?: () => Promise<string | null>,
	) {
		const asked: string[] = [];
		let open = 0;
		const seen = { most: 0 };
		objectIsWarm = loaded;
		gatherStore = {
			ownLoad: Promise.resolve(),
			loaded,
			ownLoadMs: 0,
			events: [],
			manifest: MANIFEST,
			ops: null,
		};
		const env = {
			STORE_KV: { get: kvManifest },
			SEARCH_ENGINE: {
				idFromName: (name: string) => name,
				get: (name: string) => ({
					async typeAndKeywordCounts() {
						asked.push(name);
						seen.most = Math.max(seen.most, ++open);
						try {
							await Promise.resolve();
							return await answer(Number(name.split("-p")[1]));
						} finally {
							open--;
						}
					},
				}),
			},
		};
		const live = loaded || kvManifest ? null : JSON.stringify(MANIFEST);
		const storage = {
			sql: {
				exec: (q: string) => ({
					toArray: () => (live && q.trim().startsWith("SELECT json FROM live_manifest") ? [{ json: live }] : []),
				}),
			},
		};
		const engine = new SearchEngine(
			{ waitUntil: () => {}, storage, id: { name: "engine-wnam-p0" } } as never,
			env as never,
		) as unknown as CatalogDo;
		return { engine, asked, seen, events: gatherStore.events };
	}
	afterEach(() => {
		gatherStore = null;
		objectIsWarm = true;
		setCatalogWaitsForTests();
	});
	const tablesOf = (reply: CatalogReply, at = 0) => new TextDecoder().decode(reply.runs[at]?.bytes);
	const held = (reply: CatalogReply) => reply.runs.map((run) => [run.first, run.count, run.storeKey]);

	test("eleven sibling calls, six at a time, and its own share in-process: the bytes the Worker's merge gives", async () => {
		const { engine, asked, seen } = region();
		const reply = await engine.catalogTables();
		expect(asked).toEqual(Array.from({ length: 11 }, (_, i) => `engine-wnam-p${i + 1}`));
		expect(seen.most).toBe(6);
		expect([reply.partitions, held(reply)]).toEqual([12, [[0, 12, MANIFEST.store_key]]]);
		const own = await engine.typeAndKeywordCounts();
		expect(own.storeKey).toBe(MANIFEST.store_key);
		const direct = mergeCatalogParts([own, ...Array.from({ length: 11 }, (_, i) => part(i + 1))] as never);
		// Byte for byte, key order included: /get_catalog answers in it.
		expect(tablesOf(reply)).toBe(JSON.stringify(direct.tables));
		expect(direct.tables.types.creature).toBe(16);
		expect(direct.tables.setsWithExtras).toEqual(["lea", "zzz"]);
	});

	test("a cold object reserves its own store before any sibling is asked, and still vouches", async () => {
		const { engine, asked, events } = region(async (p) => {
			events.push(`p${p}`);
			return part(p);
		}, false);
		// The engine the load hands back is the one tryGetLoadedEngine then reports.
		(gatherStore as { ownLoad: Promise<void> }).ownLoad = Promise.resolve().then(() => {
			objectIsWarm = true;
		});
		expect(held(await engine.catalogTables())).toEqual([[0, 12, MANIFEST.store_key]]);
		expect(events[0]).toBe("own:reserve engine-wnam-p0 100");
		expect(asked.length).toBe(11);
	});

	test("a sibling on another build, or on the code before, leaves the reply vouching for none", async () => {
		for (const storeKey of ["card-store-v1-8.store", undefined]) {
			const { engine } = region(async (p) => ({ ...part(p), ...(p === 5 ? { storeKey } : {}) }));
			const reply = await engine.catalogTables();
			expect(held(reply)).toEqual([[0, 12, null]]);
			// Summed all the same: it answers one request, as mixed shares always have.
			expect(JSON.parse(tablesOf(reply)).types.creature).toBe(16);
		}
	});

	test("a share read from an engine that is no longer the loaded one names no build", async () => {
		const { engine } = region();
		objectIsWarm = false;
		expect((await engine.typeAndKeywordCounts()).storeKey).toBeUndefined();
	});

	test("a failed share is left out, asked for once, and every other one is sent", async () => {
		const { engine, asked } = region(async (p) => {
			if (p === 1 || p === 7) throw Object.assign(new Error("Network connection lost."), { retryable: true });
			return part(p);
		});
		const reply = await engine.catalogTables();
		const key = MANIFEST.store_key;
		expect([reply.partitions, held(reply)]).toEqual([
			12,
			[
				[0, 1, key],
				[2, 5, key],
				[8, 4, key],
			],
		]);
		expect([asked.length, new Set(asked).size]).toEqual([11, 11]);
		const run = mergeCatalogParts([2, 3, 4, 5, 6].map(part) as never);
		expect(tablesOf(reply, 1)).toBe(JSON.stringify(run.tables));
		// They failed: nothing was silent.
		expect(reply.silentMs).toEqual({ 1: 0, 7: 0 });
	});

	test("this object's own share is left out the same way when its store does not load", async () => {
		const { engine, asked } = region(undefined, false);
		(gatherStore as { ownLoad: Promise<void> }).ownLoad = Promise.reject(new Error("store load stalled"));
		expect(held(await engine.catalogTables())).toEqual([[1, 11, MANIFEST.store_key]]);
		expect(asked.length).toBe(11);
	});

	test("a late share is not waited for once half are in; one merely as slow as the rest is", async () => {
		nowSpy.mockRestore();
		// The reply comes at the lateness floor, long before the time for all of it is up.
		setCatalogWaitsForTests(20_000, 10_000, 30);
		const stuck = region((p) => (p === 9 ? new Promise<Part>(() => {}) : Promise.resolve(part(p))));
		const started = Date.now();
		const reply = await stuck.engine.catalogTables();
		const took = Date.now() - started;
		expect(held(reply).map(([first, count]) => [first, count])).toEqual([
			[0, 9],
			[10, 2],
		]);
		expect(took).toBeLessThan(2_000);
		// How long partition 9 has been out, for the Worker to count towards its hedge.
		expect(Object.keys(reply.silentMs)).toEqual(["9"]);
		expect(reply.silentMs[9]).toBeGreaterThanOrEqual(30);
		expect(reply.silentMs[9]).toBeLessThanOrEqual(took);
		expect(stuck.asked.length).toBe(11);
		// Every sibling well past the floor, none of them four times the others: a region waking.
		setCatalogWaitsForTests(20_000, 10_000, 5);
		const waking = region((p) => new Promise((resolve) => setTimeout(() => resolve(part(p)), 40)));
		expect(held(await waking.engine.catalogTables())).toEqual([[0, 12, MANIFEST.store_key]]);
	});

	test("before half the shares are in, none of the rest is late", async () => {
		nowSpy.mockRestore();
		setCatalogWaitsForTests(20_000, 10_000, 5);
		// This object's own share is instant and says nothing about four siblings that are waking.
		const ask = async (p: number, sent: () => void) => {
			sent();
			if (p > 0) await new Promise((resolve) => setTimeout(resolve, 40));
			return part(p) as CatalogPart;
		};
		expect((await collectShares(5, ask, Date.now() + 10_000)).map((share) => typeof share === "object")).toEqual(
			new Array(5).fill(true),
		);
	});

	test("when most are silent, what is in at the end of its time is sent, and no sibling is asked after", async () => {
		nowSpy.mockRestore();
		setCatalogWaitsForTests(20_000, 60, 5);
		const hung: (() => void)[] = [];
		const { engine, asked } = region((p) =>
			p <= 6 ? new Promise<Part>((_, reject) => hung.push(() => reject(new Error("gone")))) : Promise.resolve(part(p)),
		);
		// All six slots are held, so partitions 7-11 are never asked: calls the Worker makes, not this object.
		const reply = await engine.catalogTables();
		expect(held(reply)).toEqual([[0, 1, MANIFEST.store_key]]);
		expect(asked.length).toBe(6);
		// ...and which have therefore not been silent at all.
		const silent = Object.entries(reply.silentMs).filter(([, ms]) => ms > 0);
		expect([Object.keys(reply.silentMs).length, silent.map(([p]) => p)]).toEqual([11, ["1", "2", "3", "4", "5", "6"]]);
		for (const release of hung) release();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(asked.length).toBe(6);
	});

	test("the time covers finding the width: one found too late reserves nothing and asks no sibling", async () => {
		const read = Promise.withResolvers<string | null>();
		const { engine, asked, events } = region(undefined, false, () => read.promise);
		setCatalogWaitsForTests(20, 20);
		await expect(engine.catalogTables()).rejects.toThrow(/did not answer within 20ms/);
		read.resolve(JSON.stringify(MANIFEST));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect({ asked, events }).toEqual({ asked: [], events: [] });
		// The same read in time is an ordinary merge, so the width did come from it.
		setCatalogWaitsForTests();
		const inTime = region(undefined, false, async () => JSON.stringify(MANIFEST));
		expect((await inTime.engine.catalogTables()).partitions).toBe(12);
		expect(inTime.asked.length).toBe(11);
	});
});

describe("a gathered CSV page asks its partitions for the CSV's fields alone (csv-page.ts)", () => {
	const N = 3;
	const BASE = "https://x";
	const MANIFEST = {
		store_key: "card-store-v1-7.store",
		store_bytes: 30,
		built_at: "7",
		card_count: 3,
		partition_count: N,
		format_version: ARCHIVE_FORMAT_VERSION,
		partitions: [0, 1, 2].map((p) => ({
			store_key: `card-store-v1-7-p${p}.store`,
			store_bytes: 10,
			chunk_count: 1,
			card_count: 1,
		})),
	};
	interface Ask {
		p: number;
		call: "keys" | "rows";
		shape: string;
		fields: readonly string[];
	}
	type Envelope = { csv?: boolean; pageOffset?: number };

	const wasm = newEngine();
	const write = (rowJson: string, baseUrl: string) => wasm.use((g) => g.scryfall_card_from_row(rowJson, baseUrl));

	/** A coordinator `engine-oc-p0` over CSV_TEST_ROWS, dealt round-robin; `loaded` is its own store. */
	function region({ loaded = true, fail = null as string | null, empty = false } = {}) {
		const asked: Ask[] = [];
		const events: string[] = [];
		const matched = empty ? [] : CSV_TEST_ROWS;
		const held = (p: number) => matched.map((row, at) => ({ row, at })).filter(({ at }) => at % N === p);
		const frame = (p: number, vpid: number, fields: readonly string[], shaping: { shape: string; baseUrl: string }) => {
			const json = projectRow((held(p)[vpid] as { row: Record<string, unknown> }).row, fields);
			return new TextEncoder().encode(shaping.shape === "cards" ? write(json, shaping.baseUrl) : json);
		};
		type Opts = { offset: number; limit: number; fields: string[] };
		const keys = (p: number, opts: Opts, inline: number, shaping: { shape: string; baseUrl: string }) => {
			asked.push({ p, call: "keys", shape: shaping.shape, fields: opts.fields });
			if (fail !== null) throw new Error(fail);
			const entries = held(p)
				.map(({ at }, vpid) => ({ key: new Uint8Array([at]), vpid }))
				.slice(opts.offset, opts.offset + opts.limit);
			return encodeKeyPacket({
				total: held(p).length,
				entries,
				inlineRows: entries.slice(0, inline).map((e) => frame(p, e.vpid, opts.fields, shaping)),
			});
		};
		const rows = (p: number, vpids: number[], fields: string[], shaping: { shape: string; baseUrl: string }) => {
			asked.push({ p, call: "rows", shape: shaping.shape, fields });
			return encodeRowPacket(vpids.map((v) => frame(p, v, fields, shaping)));
		};
		gatherStore = {
			ownLoad: Promise.resolve(),
			loaded,
			ownLoadMs: 0,
			events,
			manifest: MANIFEST,
			ops: {
				storeKey: "card-store-v1-7-p0.store",
				sortKeyVersion: () => 1,
				queryKeys: (opts: Opts, inline: number, shaping: { shape: string; baseUrl: string }) =>
					keys(0, opts, inline, shaping),
				fetchRows: (vpids: number[], fields: string[], shaping: { shape: string; baseUrl: string }) =>
					rows(0, vpids, fields, shaping),
			},
		};
		const sibling = (p: number) => ({
			async searchKeys(opts: Opts, inline: number, shaping: { shape: string; baseUrl: string }) {
				return {
					packed: keys(p, opts, inline, shaping),
					storeKey: `card-store-v1-7-p${p}.store`,
					sortKeyVersion: 1,
					shape: shaping.shape,
					acquireMs: 0,
				};
			},
			async fetchRows(vpids: number[], fields: string[], _key: string, shaping: { shape: string; baseUrl: string }) {
				return { rowsBytes: rows(p, vpids, fields, shaping), shape: shaping.shape };
			},
		});
		const live = JSON.stringify(MANIFEST);
		const storage = {
			sql: {
				exec: (query: string) => ({
					toArray: () => (query.trim().startsWith("SELECT json FROM live_manifest") ? [{ json: live }] : []),
				}),
			},
		};
		const env = {
			SEARCH_ENGINE: {
				idFromName: (name: string) => name,
				get: (name: string) => sibling(Number(name.slice(name.lastIndexOf("-p") + 2))),
			},
		};
		const engine = new SearchEngine(
			{ waitUntil: () => {}, storage, id: { name: "engine-oc-p0" } } as never,
			env as never,
		) as unknown as { fetch(request: Request): Promise<Response> };
		const page = (envelope: Envelope, opts: Record<string, unknown> = {}, call = "cards2") =>
			engine.fetch(
				new Request("https://engine/engine/payload", {
					method: "POST",
					body: JSON.stringify({
						call,
						opts: {
							filterTreeJson: "{}",
							unique: "printing",
							prefer: "default",
							orderby: "name",
							direction: "asc",
							limit: 10,
							offset: envelope.pageOffset ?? 0,
							fields: [],
							...opts,
						},
						baseUrl: BASE,
						cache: { "cache-control": "public, max-age=60" },
						envelope: {
							pretty: false,
							pageOffset: 0,
							noMatchDetails: "nothing matched",
							beyondEndDetails: "past the end",
							nextPageUrl: `${BASE}/next`,
							...envelope,
						},
					}),
				}),
			);
		return { page, asked, events };
	}

	beforeEach(() => {
		cardWriter = write;
		cardWritersAsked.length = 0;
	});
	afterEach(() => {
		cardWriter = null;
		gatherStore = null;
		resetGatherHealthForTests();
	});

	for (const [label, pageOffset, hasMore] of [
		["page 1", 0, "true"],
		["a page through phase 2", 7, "true"],
		["the last page", 20, "false"],
	] as const) {
		test(`${label}: the CSV of the very cards the JSON page serves, with the CSV headers`, async () => {
			const { page, asked } = region();
			const json = (await (await page({ pageOffset })).json()) as { data: Record<string, unknown>[] };
			// The JSON page is gathered as it always was.
			expect(new Set(asked.map((a) => a.shape))).toEqual(new Set(["cards"]));
			expect(asked.every((a) => a.fields.join() === CARD_OBJECT_FIELDS.join())).toBe(true);
			expect(cardWritersAsked).toEqual([]);

			asked.length = 0;
			const csv = await page({ csv: true, pageOffset });
			expect(csv.status).toBe(200);
			expect(await csv.text()).toBe(cardsToCsv(json.data));
			expect(new Set(asked.map((a) => a.shape))).toEqual(new Set(["rows"]));
			expect(asked.every((a) => a.fields.join() === CSV_ROW_FIELDS.join())).toBe(true);
			expect(cardWritersAsked).toEqual(["engine-oc-p0"]);
			expect(csv.headers.get("content-type")).toBe("text/csv");
			expect(csv.headers.get("content-disposition")).toBe('attachment; filename="search.csv"');
			expect(csv.headers.get("cache-control")).toBe("public, max-age=60");
			expect(csv.headers.get("x-scryfall-has-more")).toBe(hasMore);
			expect(csv.headers.get("x-total-cards")).toBe(String(CSV_TEST_ROWS.length));
			expect(csv.headers.get("x-row-count")).toBe(String(json.data.length));
		});
	}

	test("every page checks the tags it was sent with, an empty one above all", async () => {
		// A tag asked in another build's spelling matches nothing: the 404 is the reply that must say so.
		for (const [envelope, empty, status] of [
			[{}, false, 200],
			[{ csv: true }, false, 200],
			[{ pageOffset: 90 }, false, 422],
			[{ csv: true, pageOffset: 90 }, false, 422],
			[{}, true, 404],
			[{ csv: true }, true, 404],
		] as const) {
			// Only when sent some: a router that predates the header would pass it on to the client.
			expect((await region({ empty }).page(envelope)).headers.get(TAG_CHECK_HEADER)).toBeNull();
			const tagSpellings = { build: "7", oracle: [{ slug: "x", to: ["x"] }], art: [] };
			const res = await region({ empty }).page(envelope, { tagSpellings });
			expect({ envelope, empty, status: res.status, check: decodeTagCheck(res.headers.get(TAG_CHECK_HEADER)) }).toEqual(
				{
					envelope,
					empty,
					status,
					check: { build: "7", oracle: [], art: [] },
				},
			);
		}
	});

	test("a pinned page is still the object's own whole card objects, asking no partition", async () => {
		const cards = CSV_TEST_ROWS.map((row) => write(projectRow(row, CARD_OBJECT_FIELDS), BASE));
		const pinned = fakeEngine as typeof fakeEngine & { scryfallSearch?: unknown };
		pinned.scryfallSearch = async () => ({
			totalCards: cards.length,
			cardsBytes: new TextEncoder().encode(`[${cards.join(",")}]`),
			rowCount: cards.length,
		});
		try {
			const { page, asked } = region();
			const csv = await page({ csv: true }, {}, "cards");
			expect(await csv.text()).toBe(cardsToCsv(cards.map((card) => JSON.parse(card))));
			expect(asked).toEqual([]);
			expect(cardWritersAsked).toEqual([]);
		} finally {
			delete pinned.scryfallSearch;
		}
	});

	test("a page past the end is the JSON 422 either way", async () => {
		const { page } = region();
		const [json, csv] = [await page({ pageOffset: 175 }), await page({ csv: true, pageOffset: 175 })];
		expect(csv.status).toBe(422);
		expect(csv.headers.get("content-type")).toBe(json.headers.get("content-type"));
		expect(await csv.text()).toBe(await json.text());
	});

	test("a sampled gather's report rides the CSV page as it does the JSON one, and only when asked", async () => {
		const sampled = { measureGather: true };
		const report = async (csv: boolean, opts = {}) =>
			(await region().page({ csv }, opts)).headers.get("x-gather-report");
		const figures = (text: string | null) => Object.fromEntries((text ?? "").split(" ").map((f) => f.split("=")));
		const [json, csv] = [figures(await report(false, sampled)), figures(await report(true, sampled))];
		expect(csv).toMatchObject({ v: "1", calls: String(N - 1), rpcs: json.rpcs });
		expect(Object.keys(csv)).toEqual(Object.keys(json));
		// The narrow rows are what it measured, not the card objects made of them.
		expect(Number(csv.key_bytes)).toBeGreaterThan(0);
		expect(Number(csv.key_bytes)).toBeLessThan(Number(json.key_bytes));
		expect(await report(true)).toBeNull();
		expect(await (await region().page({ csv: true }, sampled)).text()).toBe(
			await (await region().page({ csv: true })).text(),
		);
	});

	test("a coordinator outside a card list's partitions writes the page without loading its store", async () => {
		const { page, asked, events } = region({ loaded: false });
		const list = { gatherPartitions: { build: "7", partitions: [1, 2] } };
		const csv = await page({ csv: true }, list);
		expect(csv.status).toBe(200);
		expect((await csv.text()).split("\n")[0]).toBe(CSV_COLUMNS.join(","));
		expect([...new Set(asked.map((a) => a.p))].sort()).toEqual([1, 2]);
		expect(events).toEqual([]);
	});

	test("a failed gather and a failed conversion are the 503 a failed JSON gather is", async () => {
		const realWarn = console.warn;
		console.warn = () => {};
		try {
			const down = region({ fail: "partition is down" });
			const [json, csv] = [await down.page({}), await down.page({ csv: true })];
			expect(csv.status).toBe(503);
			expect(csv.headers.get("x-engine-error")).toBe(json.headers.get("x-engine-error"));
			expect(await csv.text()).toBe(await json.text());

			cardWriter = () => {
				throw new Error("row must be a JSON object");
			};
			const broken = await region().page({ csv: true });
			expect(broken.status).toBe(503);
			expect(await broken.text()).toContain("row must be a JSON object");
		} finally {
			console.warn = realWarn;
		}
	});
});

describe("the fuzzy plan's object answers its own bundle in the same call (x22)", () => {
	type PlanDo = {
		scryfallNamedFuzzyPlan(
			folded: string,
			words: string[],
			reportedShards?: number,
			own?: { partition: number; limit: number; baseUrl: string },
		): Promise<{ partitions: number[]; everywhere: boolean; bundle?: unknown }>;
	};
	const planDo = () => makeDo() as unknown as PlanDo;
	const own = { partition: 4, limit: 2, baseUrl: "https://x" };

	afterEach(() => {
		fuzzyPlanAnswer = null;
		bundlesAsked.length = 0;
	});

	test("a plan naming this object's partition, or every partition, carries its bundle", async () => {
		for (const plan of [
			{ partitions: [1, 4], everywhere: false, stage: "typo", builtAt: "1" },
			{ partitions: [], everywhere: true, stage: "contained", builtAt: "1" },
		]) {
			fuzzyPlanAnswer = plan;
			bundlesAsked.length = 0;
			const reply = await planDo().scryfallNamedFuzzyPlan("shok", ["shok"], 1, own);
			expect(reply.partitions).toEqual(plan.partitions);
			expect(reply.bundle).toBeDefined();
			// The bundle's own arguments; never a set (a set= needle is never planned).
			expect(bundlesAsked).toEqual([["shok", "", ["shok"], 2, "https://x"]]);
		}
	});

	test("a plan leaving this object out, or a router that did not ask, computes no bundle", async () => {
		fuzzyPlanAnswer = { partitions: [1], everywhere: false, stage: "typo", builtAt: "1" };
		expect((await planDo().scryfallNamedFuzzyPlan("shok", ["shok"], 1, own)).bundle).toBeUndefined();
		fuzzyPlanAnswer = { partitions: [], everywhere: true, stage: "contained", builtAt: "1" };
		expect((await planDo().scryfallNamedFuzzyPlan("shok", ["shok"], 1)).bundle).toBeUndefined();
		expect(bundlesAsked).toEqual([]);
	});
});

describe("a full gather keeps at most six sibling calls outstanding (x44)", () => {
	// DeckGen 2026-09-29 → 10-02: 893 sibling calls died "Network connection lost." inside warm
	// coordinators, each burst either the first k calls the coordinator issued or its last four —
	// the runtime's six-connection queue, which a ten-call fan-out always overflowed by four.
	const N = 11;
	const OWN = 9;
	const row = (p: number) => new TextEncoder().encode(`{"name":"p${p}"}`);
	const keys = (p: number, inline: number) =>
		encodeKeyPacket({
			total: 1,
			entries: [{ key: new Uint8Array([p + 1]), vpid: 0 }],
			inlineRows: inline > 0 ? [row(p)] : [],
		});
	const OPTS = { filterTreeJson: "{}", unique: "printing", orderby: "name", limit: 20, offset: 0, fields: ["name"] };

	function warmRegion() {
		gatherStore = {
			ownLoad: Promise.resolve(),
			loaded: true,
			ownLoadMs: 0,
			events: [],
			manifest: {
				store_key: "card-store-v1-7.store",
				store_bytes: 10 * N,
				built_at: "7",
				card_count: N,
				partition_count: N,
				format_version: ARCHIVE_FORMAT_VERSION,
				partitions: Array.from({ length: N }, (_, p) => ({
					store_key: `card-store-v1-7-p${p}.store`,
					store_bytes: 10,
					chunk_count: 1,
					card_count: 1,
				})),
			},
			ops: {
				storeKey: `card-store-v1-7-p${OWN}.store`,
				sortKeyVersion: () => 1,
				queryKeys: () => keys(OWN, 0),
				fetchRows: () => encodeRowPacket([row(OWN)]),
			},
		};
		/** `stuck`: the sibling whose first searchKeys stays outstanding 40ms of real time, the fake
		 * clock reading 600ms meanwhile (x53) — -1 for none. */
		const seen = { outstanding: 0, peak: 0, asked: [] as string[], stuck: -1 };
		const held = async (ms = 1) => {
			seen.peak = Math.max(seen.peak, ++seen.outstanding);
			await new Promise((resolve) => setTimeout(resolve, ms));
			seen.outstanding--;
		};
		const env = {
			SEARCH_ENGINE: {
				idFromName: (name: string) => name,
				get: (name: string) => {
					const p = Number(name.slice("engine-enam-p".length));
					return {
						async searchKeys(_opts: unknown, inline: number) {
							seen.asked.push(`keys:${p}`);
							if (p === seen.stuck && seen.asked.filter((a) => a === `keys:${p}`).length === 1) {
								setTimeout(() => {
									clock += 600;
								}, 3);
								await held(40);
							} else await held();
							return {
								packed: keys(p, inline),
								storeKey: `card-store-v1-7-p${p}.store`,
								sortKeyVersion: 1,
								shape: "rows",
								acquireMs: 0,
							};
						},
						async fetchRows() {
							seen.asked.push(`rows:${p}`);
							await held();
							return { rowsBytes: encodeRowPacket([row(p)]), shape: "rows" };
						},
					};
				},
			},
		};
		const storage = { sql: { exec: () => ({ toArray: () => [] }) } };
		const engine = new SearchEngine(
			{ waitUntil: () => {}, storage, id: { name: `engine-enam-p${OWN}` } } as never,
			env as never,
		) as unknown as {
			gatherSearchAsJson(o: unknown, shape: string): Promise<{ totalCards: number; cardsBytes: Uint8Array }>;
		};
		return { engine, seen };
	}

	const WHOLE_PAGE = `[${Array.from({ length: N }, (_, p) => `{"name":"p${p}"}`).join(",")}]`;

	afterEach(() => {
		gatherStore = null;
	});

	test("ten siblings: each asked once, in order, never more than six at a time, and the same page", async () => {
		const { engine, seen } = warmRegion();
		const page = await engine.gatherSearchAsJson(OPTS, "rows");
		expect(seen.peak).toBe(6);
		// No call added for the limit, none dropped, none reordered: one searchKeys per sibling in
		// partition order, and a fetchRows only where the page's rows were not inlined.
		expect(seen.asked.filter((a) => a.startsWith("keys:"))).toEqual(
			Array.from({ length: N }, (_, p) => p)
				.filter((p) => p !== OWN)
				.map((p) => `keys:${p}`),
		);
		expect(new Set(seen.asked).size).toBe(seen.asked.length);
		expect(page.totalCards).toBe(N);
		expect(new TextDecoder().decode(page.cardsBytes)).toBe(WHOLE_PAGE);
	});

	test("a hedge (x53) takes a slot like any other call: still never more than six, and the same page", async () => {
		const restoreHedge = setSiblingHedgeForTests({ floorMs: 5, wakingFloorMs: 5, crossRegion: false });
		const realWarn = console.warn;
		const lines: string[] = [];
		console.warn = (...args: unknown[]) => lines.push(args.join(" "));
		try {
			const { engine, seen } = warmRegion();
			seen.stuck = 4;
			const page = await engine.gatherSearchAsJson(OPTS, "rows");
			expect(new TextDecoder().decode(page.cardsBytes)).toBe(WHOLE_PAGE);
			expect(seen.asked.filter((a) => a === "keys:4")).toHaveLength(2);
			expect(seen.asked.filter((a) => a.startsWith("keys:"))).toHaveLength(N);
			expect(seen.peak).toBe(6);
			expect(lines.filter((l) => l.includes("sibling hedge"))).toEqual([
				expect.stringMatching(
					/^\[engine-enam-p9\] sibling hedge p4 searchKeys: fired at 600ms; won by hedge at 600ms \(\d+ of 10 answered, median 0ms\)$/,
				),
			]);
			await new Promise((resolve) => setTimeout(resolve, 45)); // let the first call land
		} finally {
			console.warn = realWarn;
			restoreHedge();
		}
	});

	test("a measured gather counts the hedge as sent and won, and says nothing of the call that lost", async () => {
		const restoreHedge = setSiblingHedgeForTests({ floorMs: 5, wakingFloorMs: 5, crossRegion: false });
		const quiet = spyOn(console, "warn").mockImplementation(() => {});
		try {
			const { engine, seen } = warmRegion();
			seen.stuck = 4;
			const page = (await engine.gatherSearchAsJson({ ...OPTS, measureGather: true }, "rows")) as {
				gatherReport?: string;
			};
			expect(page.gatherReport).toMatch(/ retries=0 hedges=1 hedge_won=1 failed=0 /);
			expect(page.gatherReport).toMatch(new RegExp(` calls=${N - 1} rpcs=${N} `));
			// Ten accepted key packets, not the eleven that were sent for.
			const accepted = Array.from({ length: N }, (_, p) => p).filter((p) => p !== OWN);
			const bytes = accepted.reduce((sum, p) => sum + keys(p, 1).byteLength, 0);
			expect(page.gatherReport).toContain(` key_bytes=${bytes} `);
			await new Promise((resolve) => setTimeout(resolve, 45)); // let the first call land
		} finally {
			quiet.mockRestore();
			restoreHedge();
		}
	});

	test("two gathers on one coordinator each keep six, and both answer the whole page", async () => {
		const { engine, seen } = warmRegion();
		const [a, b] = await Promise.all([
			engine.gatherSearchAsJson(OPTS, "rows"),
			engine.gatherSearchAsJson(OPTS, "rows"),
		]);
		expect(seen.peak).toBe(12);
		expect(new TextDecoder().decode(a.cardsBytes)).toBe(WHOLE_PAGE);
		expect(new TextDecoder().decode(b.cardsBytes)).toBe(WHOLE_PAGE);
	});
});

describe("a deep page through the real coordinator (deep-page.ts)", () => {
	const N = 12;
	const OWN = 9;
	const COUNT = 2_000;
	/** Rank `r` of the merged order is partition `r % 12`'s key `floor(r / 12)`. */
	const keys = (p: number, opts: { offset: number; limit: number }) => {
		const n = Math.max(0, Math.min(COUNT, opts.offset + opts.limit) - opts.offset);
		const entries = Array.from({ length: n }, (_, i) => {
			const key = new Uint8Array(4);
			new DataView(key.buffer).setUint32(0, (opts.offset + i) * N + p);
			return { key, vpid: opts.offset + i };
		});
		return encodeKeyPacket({ total: COUNT, entries });
	};
	const rows = (p: number, vpids: number[]) =>
		encodeRowPacket(vpids.map((v) => new TextEncoder().encode(`${v * N + p}`)));
	const OFFSET = 12_250;
	const OPTS = {
		filterTreeJson: "{}",
		unique: "printing",
		orderby: "name",
		limit: 175,
		offset: OFFSET,
		fields: ["name"],
	};
	const PAGE = `[${Array.from({ length: 175 }, (_, i) => OFFSET + i).join(",")}]`;
	const MANIFEST = {
		store_key: "card-store-v1-7.store",
		store_bytes: 10 * N,
		built_at: "7",
		card_count: N,
		partition_count: N,
		format_version: ARCHIVE_FORMAT_VERSION,
		partitions: Array.from({ length: N }, (_, p) => ({
			store_key: `card-store-v1-7-p${p}.store`,
			store_bytes: 10,
			chunk_count: 1,
			card_count: 1,
		})),
	};
	type Ranks = { from: number; to: number };
	type Shaping = { shape: string; sample?: { keys: number; samples: number }; ranks?: Ranks & { keys: number } };
	/** The engine's query_key_ranks: some of the first `limit` keys of partition `p`. */
	const ranked = (p: number, limit: number, { from, to }: Ranks, samples: number) => {
		const every = [...decodeKeyPacket(keys(p, { offset: 0, limit })).entries];
		const step = samples === 0 ? 1 : Math.max(1, Math.ceil(every.length / samples));
		return encodeKeyPacket({ total: COUNT, entries: every.slice(from, to).filter((_, i) => i % step === 0) });
	};

	function region({
		cold = false,
		stuck = -1,
		stuckMs = 40,
		stuckFails = false,
		hung = [] as number[],
		failing = -1,
		slowWindows = 0,
		dropped = -1,
	} = {}) {
		type Opts = { offset: number; limit: number };
		gatherStore = {
			ownLoad: Promise.resolve(),
			loaded: !cold,
			ownLoadMs: 0,
			events: [],
			manifest: MANIFEST,
			ops: {
				storeKey: `card-store-v1-7-p${OWN}.store`,
				sortKeyVersion: () => 1,
				queryKeys: (opts: Opts) => keys(OWN, opts),
				queryKeyRanks: (opts: Opts, ranks: Ranks, samples: number) => ranked(OWN, opts.limit, ranks, samples),
				fetchRows: (vpids: number[]) => rows(OWN, vpids),
			},
		};
		const seen = { asked: [] as string[], keyBytes: 0, groups: 0, landed: false, hanging: 0 };
		const sibling = (p: number) => ({
			async searchKeys(opts: Opts, _inline: number, shaping: Shaping) {
				const what = `${shaping.sample ? "sample" : "keys"}:${p}`;
				seen.asked.push(what);
				await new Promise((resolve) => setTimeout(resolve, 1));
				if (hung.includes(p) && seen.asked.filter((a) => a.endsWith(`:${p}`)).length === 1) {
					seen.hanging++;
					await new Promise((resolve) => setTimeout(resolve, 100));
					seen.hanging--;
				}
				if (what === `sample:${stuck}` && seen.asked.filter((a) => a === what).length === 1) {
					setTimeout(() => {
						clock += 600;
					}, 3);
					await new Promise((resolve) => setTimeout(resolve, stuckMs));
					seen.landed = true;
					if (stuckFails) throw Object.assign(new Error("Network connection lost."), { retryable: true });
				}
				if (p === failing && !shaping.sample) throw new Error("partition is out of order");
				if (slowWindows > 0 && !shaping.sample) await new Promise((resolve) => setTimeout(resolve, slowWindows));
				if (p === dropped && !shaping.sample) {
					throw Object.assign(new Error("Network connection lost."), { retryable: true });
				}
				const answer = shaping.sample
					? sampleKeys((limit, ranks, few) => ranked(p, limit, ranks, few), shaping.sample)
					: shaping.ranks
						? { packed: ranked(p, shaping.ranks.keys, shaping.ranks, 0), ranked: true }
						: { packed: keys(p, opts) };
				seen.keyBytes += answer.packed.byteLength;
				return {
					...answer,
					storeKey: `card-store-v1-7-p${p}.store`,
					sortKeyVersion: 1,
					shape: shaping.shape,
					acquireMs: 0,
				};
			},
			async fetchRows(vpids: number[]) {
				seen.asked.push(`rows:${p}`);
				return { rowsBytes: rows(p, vpids), shape: "rows" };
			},
		});
		const selfId = { name: `engine-enam-p${OWN}` };
		type Coordinator = {
			gatherSearchAsJson(o: unknown, shape: string): Promise<{ totalCards: number; cardsBytes: Uint8Array }>;
			searchKeysGroup(...args: unknown[]): Promise<unknown>;
		};
		let engine: Coordinator;
		const env = {
			SEARCH_ENGINE: {
				idFromName: (name: string) => name,
				get: (id: string | typeof selfId) => {
					if (id !== selfId) return sibling(Number((id as string).slice("engine-enam-p".length)));
					return {
						// Cloned, as an RPC's arguments are: a sample left out of the relay's shaping is lost here.
						searchKeysGroup: (...args: unknown[]) => {
							seen.groups++;
							return engine.searchKeysGroup(...structuredClone(args));
						},
					};
				},
			},
		};
		const live = JSON.stringify(MANIFEST);
		const sql = {
			exec: (query: string) => ({
				toArray: () => (query.trim().startsWith("SELECT json FROM live_manifest") ? [{ json: live }] : []),
			}),
		};
		engine = new SearchEngine({ waitUntil: () => {}, storage: { sql }, id: selfId } as never, env as never) as never;
		return { engine, seen };
	}
	const askedOf = (seen: { asked: string[] }, kind: string) => seen.asked.filter((a) => a.startsWith(kind)).length;

	beforeEach(() => resetSiblingMemoryForTests());
	afterEach(() => {
		gatherStore = null;
	});

	for (const cold of [false, true]) {
		test(`${cold ? "cold, through its second invocation" : "warm"}: every sibling sampled, then one window each`, async () => {
			const { engine, seen } = region({ cold });
			const page = await engine.gatherSearchAsJson(OPTS, "rows");
			expect(page.totalCards).toBe(N * COUNT);
			expect(new TextDecoder().decode(page.cardsBytes)).toBe(PAGE);
			expect(seen.groups).toBe(cold ? 1 : 0);
			// Three rounds of eleven, which is what the one-key probe, the keys and the rows came to.
			expect([askedOf(seen, "sample"), askedOf(seen, "keys"), askedOf(seen, "rows")]).toEqual([11, 11, 11]);
			// All of eleven siblings' keys are 220,000 bytes.
			expect(seen.keyBytes).toBeLessThan(50_000);
		});
	}

	test("a sibling late with its sample is hedged once, and that is the only call added", async () => {
		const restoreHedge = setSiblingHedgeForTests({ floorMs: 5, wakingFloorMs: 5, crossRegion: false });
		const quiet = spyOn(console, "warn").mockImplementation(() => {});
		try {
			const { engine, seen } = region({ stuck: 4 });
			const page = await engine.gatherSearchAsJson(OPTS, "rows");
			expect(new TextDecoder().decode(page.cardsBytes)).toBe(PAGE);
			expect(seen.asked.filter((a) => a === "sample:4")).toHaveLength(2);
			expect(seen.asked).toHaveLength(3 * (N - 1) + 1);
			await new Promise((resolve) => setTimeout(resolve, 45)); // let the first call land
		} finally {
			quiet.mockRestore();
			restoreHedge();
		}
	});

	for (const cold of [false, true]) {
		test(`${cold ? "in the second invocation, " : ""}a call hedged around keeps its room until it lands, whatever became of the gather`, async () => {
			const restoreHedge = setSiblingHedgeForTests({ floorMs: 5, wakingFloorMs: 5, crossRegion: false });
			const quiet = spyOn(console, "warn").mockImplementation(() => {});
			try {
				for (const failing of [-1, 0]) {
					resetSiblingMemoryForTests();
					expect(ISOLATE_KEYS.held).toBe(0);
					// Cold, partition 8 is one the second invocation asks.
					const { engine, seen } = region({ cold, stuck: cold ? 8 : 4, failing, stuckMs: 80 });
					const page = engine.gatherSearchAsJson(OPTS, "rows");
					if (failing < 0) expect(new TextDecoder().decode((await page).cardsBytes)).toBe(PAGE);
					else await expect(page).rejects.toThrow("partition is out of order");
					expect(seen.landed).toBe(false);
					expect(ISOLATE_KEYS.held).toBeGreaterThan(0);
					await new Promise((resolve) => setTimeout(resolve, 120));
					expect(seen.landed).toBe(true);
					expect(ISOLATE_KEYS.held).toBe(0);
				}
			} finally {
				quiet.mockRestore();
				restoreHedge();
			}
		});
	}

	for (const cold of [false, true]) {
		test(`${cold ? "in the second invocation, " : ""}a call that is reset after its hedge has answered for it is not sent again`, async () => {
			const restoreHedge = setSiblingHedgeForTests({ floorMs: 5, wakingFloorMs: 5, crossRegion: false });
			const quiet = spyOn(console, "warn").mockImplementation(() => {});
			try {
				// Reset while the gather waits for its windows, and once it has its page.
				for (const slowWindows of [80, 0]) {
					resetSiblingMemoryForTests();
					const p = cold ? 8 : 4;
					const { engine, seen } = region({ cold, stuck: p, stuckFails: true, slowWindows });
					const page = engine.gatherSearchAsJson(OPTS, "rows").finally(() => {
						expect(seen.landed).toBe(slowWindows > 0);
					});
					expect(new TextDecoder().decode((await page).cardsBytes)).toBe(PAGE);
					await new Promise((resolve) => setTimeout(resolve, 60));
					expect(seen.landed).toBe(true);
					expect(seen.asked.filter((a) => a === `sample:${p}`)).toHaveLength(2);
					expect(ISOLATE_KEYS.held).toBe(0);
				}
			} finally {
				quiet.mockRestore();
				restoreHedge();
			}
		});
	}

	test("grouped calls that all outlast their deadline keep room for what was asked of each", async () => {
		const restoreHedge = setSiblingHedgeForTests({ enabled: false, crossRegion: false });
		const quiet = spyOn(console, "warn").mockImplementation(() => {});
		const { setTimeout: real } = globalThis;
		const hurried = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) =>
			real(run, ms === SIBLING_CALL_DEADLINE_MS ? 15 : ms)) as typeof setTimeout);
		try {
			const grouped = [5, 6, 7, 8, 10, 11];
			for (const [offset, asked] of [
				[9_625, 9_800], // every key up to the page
				[OFFSET, KEY_SAMPLES],
			] as const) {
				resetSiblingMemoryForTests();
				const { engine, seen } = region({ cold: true, hung: grouped });
				const page = await engine.gatherSearchAsJson({ ...OPTS, offset }, "rows");
				expect(new TextDecoder().decode(page.cardsBytes)).toBe(
					`[${Array.from({ length: 175 }, (_, i) => offset + i).join(",")}]`,
				);
				expect([seen.groups, seen.hanging]).toEqual([1, grouped.length]);
				expect(ISOLATE_KEYS.held).toBe(grouped.length * keyBytes(asked));
				await new Promise((resolve) => real(resolve, 120));
				expect(seen.hanging).toBe(0);
				expect(ISOLATE_KEYS.held).toBe(0);
			}
		} finally {
			hurried.mockRestore();
			quiet.mockRestore();
			restoreHedge();
		}
	});

	test("once a sibling has failed, nothing still queued is sent and nothing out is hedged or retried", async () => {
		const restoreHedge = setSiblingHedgeForTests({ floorMs: 5, wakingFloorMs: 5, crossRegion: false });
		const quiet = spyOn(console, "warn").mockImplementation(() => {});
		try {
			// Partition 0 fails its window at once; 1 to 5 hold the gather's other slots, the rest wait.
			const { engine, seen } = region({ failing: 0, slowWindows: 30, dropped: 2 });
			await expect(engine.gatherSearchAsJson(OPTS, "rows")).rejects.toThrow("partition is out of order");
			await new Promise((resolve) => setTimeout(resolve, 60)); // the calls that were out land, one of them dropped
			// Partition 6 had the slot the failure freed before the gather could hear of it.
			expect(seen.asked.filter((a) => a.startsWith("keys:")).sort()).toEqual(
				[0, 1, 2, 3, 4, 5, 6].map((p) => `keys:${p}`),
			);
			expect(askedOf(seen, "rows")).toBe(0);
			expect(ISOLATE_KEYS.held).toBe(0);
		} finally {
			quiet.mockRestore();
			restoreHedge();
		}
	});

	test("a sibling that fails its window fails that page alone; the next is whole", async () => {
		const quiet = spyOn(console, "warn").mockImplementation(() => {});
		try {
			await expect(region({ failing: 4 }).engine.gatherSearchAsJson(OPTS, "rows")).rejects.toThrow();
			const page = await region().engine.gatherSearchAsJson(OPTS, "rows");
			expect(new TextDecoder().decode(page.cardsBytes)).toBe(PAGE);
		} finally {
			quiet.mockRestore();
		}
	});
});

describe("a later page of cards through the real coordinator (next-page.ts)", () => {
	const N = 12;
	const OWN = 9;
	const COUNT = 100;
	const LIMIT = 175;
	/** Rank `r` of the merged order is partition `r % 12`'s row `floor(r / 12)`; big enough to be framed. */
	const row = (rank: number) => new TextEncoder().encode(`{"rank":${rank},"text":"${"lorem ipsum ".repeat(200)}"}`);
	const rows = (p: number, vpids: number[]) => encodeRowPacket(vpids.map((v) => row(v * N + p)));
	const keys = (p: number, { offset, limit }: { offset: number; limit: number }) =>
		encodeKeyPacket({
			total: COUNT,
			entries: Array.from({ length: Math.min(COUNT, offset + limit) }, (_, i) => {
				const key = new Uint8Array(4);
				new DataView(key.buffer).setUint32(0, i * N + p);
				return { key, vpid: i };
			}),
		});
	const page = (offset: number) => {
		const ranks = Array.from({ length: Math.min(LIMIT, N * COUNT - offset) }, (_, i) => offset + i);
		return `[${ranks.map((r) => new TextDecoder().decode(row(r))).join(",")}]`;
	};
	const MANIFEST = {
		store_key: "card-store-v1-7.store",
		store_bytes: 10 * N,
		built_at: "7",
		card_count: N,
		partition_count: N,
		format_version: ARCHIVE_FORMAT_VERSION,
		partitions: Array.from({ length: N }, (_, p) => ({
			store_key: `card-store-v1-7-p${p}.store`,
			store_bytes: 10,
			chunk_count: 1,
			card_count: 1,
		})),
	};
	type Page = { totalCards: number; cardsBytes: Uint8Array; gatherReport?: string };
	type Coordinator = {
		gatherScryfallSearch(o: unknown, baseUrl: string): Promise<Page>;
		gatherSearchAsJson(o: unknown, shape: string): Promise<Page>;
		searchKeysGroup(...args: unknown[]): Promise<unknown>;
		searchKeys(o: unknown, inline: number, shaping: unknown): Promise<Record<string, unknown>>;
	};

	interface Region {
		cold?: boolean;
		old?: number[];
		stuck?: number[];
		landing?: Promise<void>;
		dropped?: number;
		broken?: boolean;
	}
	/** The coordinator and its siblings: `old` ones have never heard of `carry`; `stuck` is late with its
	 * first answer, until `landing` if given, and `dropped` loses it. */
	function region({ cold = false, old = [], stuck = [], landing, dropped = -1, broken = false }: Region = {}) {
		gatherStore = {
			ownLoad: Promise.resolve(),
			loaded: !cold,
			ownLoadMs: 0,
			events: [],
			manifest: MANIFEST,
			ops: {
				storeKey: `card-store-v1-7-p${OWN}.store`,
				sortKeyVersion: () => 1,
				queryKeys: (opts: { offset: number; limit: number }) => keys(OWN, opts),
				fetchRows: (vpids: number[]) => {
					if (broken) throw new Error("rows cannot be read");
					return rows(OWN, vpids);
				},
			},
		} as never;
		const seen = { asked: [] as string[], carries: [] as unknown[], groups: 0 };
		const sibling = (p: number) => ({
			async searchKeys(opts: { offset: number; limit: number }, inline: number, shaping: RowShaping) {
				const { carry } = structuredClone({ carry: shaping.carry });
				seen.asked.push(`keys:${p}`);
				seen.carries.push(carry);
				const first = seen.asked.filter((a) => a === `keys:${p}`).length === 1;
				await new Promise((resolve) => setTimeout(resolve, 1));
				if (p === dropped && first) throw Object.assign(new Error("Network connection lost."), { retryable: true });
				if (stuck.includes(p) && first) {
					setTimeout(() => {
						clock += 600;
					}, 3);
					await (landing ?? new Promise((resolve) => setTimeout(resolve, 40)));
				}
				const storeKey = `card-store-v1-7-p${p}.store`;
				const packed = keys(p, opts);
				const carried =
					carry && !old.includes(p)
						? carryRows(carry, p, storeKey, packed, (v) => rows(p, v), lz4Codec.encode)
						: undefined;
				expect(inline > 0).toBe(opts.limit === LIMIT); // rows ride with a first page's keys alone
				return { packed, storeKey, sortKeyVersion: 1, shape: shaping.shape, acquireMs: 0, ...(carried && { carried }) };
			},
			async fetchRows(vpids: number[], _fields: unknown, _key: unknown, shaping: RowShaping) {
				seen.asked.push(`rows:${p}`);
				return { rowsBytes: rows(p, vpids), shape: shaping.shape };
			},
		});
		const selfId = { name: `engine-enam-p${OWN}` };
		let engine: Coordinator;
		const env = {
			SEARCH_ENGINE: {
				idFromName: (name: string) => name,
				get: (id: string | typeof selfId) =>
					id !== selfId
						? sibling(Number((id as string).slice("engine-enam-p".length)))
						: {
								searchKeysGroup: (...args: unknown[]) => {
									seen.groups++;
									return engine.searchKeysGroup(...structuredClone(args));
								},
							},
			},
		};
		const live = JSON.stringify(MANIFEST);
		const sql = {
			exec: (query: string) => ({
				toArray: () => (query.trim().startsWith("SELECT json FROM live_manifest") ? [{ json: live }] : []),
			}),
		};
		engine = new SearchEngine({ waitUntil: () => {}, storage: { sql }, id: selfId } as never, env as never) as never;
		const get = async (query: string, offset: number, extra = {}) => {
			seen.asked.length = seen.carries.length = 0;
			const opts = { ...OPTS, ...extra, filterTreeJson: query, offset };
			const got = await engine.gatherScryfallSearch(opts, "https://x");
			expect(got.totalCards).toBe(N * COUNT);
			expect(new TextDecoder().decode(got.cardsBytes)).toBe(page(offset));
			const count = (kind: string) => seen.asked.filter((a) => a.startsWith(kind)).length;
			return {
				keys: count("keys"),
				rows: count("rows"),
				carries: seen.carries.filter(Boolean).length,
				report: got.gatherReport,
			};
		};
		return { engine, seen, get };
	}
	const OPTS = { unique: "card", prefer: "default", orderby: "name", direction: "asc", limit: LIMIT, fields: ["name"] };

	beforeEach(() => resetSiblingMemoryForTests());
	afterEach(() => {
		gatherStore = null;
		expect(ISOLATE_KEYS.held).toBe(0);
	});

	test("a walk: the first page as it was, each later one in one round, one asked out of turn in two", async () => {
		const { get } = region();
		expect(await get("walk", LIMIT)).toMatchObject({ keys: 11, rows: 11, carries: 0 });
		await get("walk", 0);
		for (const offset of [LIMIT, 2 * LIMIT, 3 * LIMIT]) {
			expect(await get("walk", offset)).toMatchObject({ keys: 11, rows: 0, carries: 11 });
		}
		expect(await get("walk", 5 * LIMIT)).toMatchObject({ keys: 11, rows: 11, carries: 0 });
		expect(await get("another", 4 * LIMIT)).toMatchObject({ keys: 11, rows: 11, carries: 0 });
	});

	test("a cold coordinator's second invocation passes the ask on, once for each sibling", async () => {
		await region().get("cold", LIMIT);
		resetSiblingMemoryForTests(); // nor has it heard from its siblings
		const { get, seen } = region({ cold: true });
		expect(await get("cold", 2 * LIMIT)).toMatchObject({ keys: 11, rows: 0, carries: 11 });
		expect(seen.groups).toBe(1);
	});

	for (const cold of [false, true]) {
		test(`${cold ? "cold" : "warm"}: a sibling on the build before is asked for its rows, and no other is`, async () => {
			const query = `mixed ${cold}`;
			await region().get(query, LIMIT);
			resetSiblingMemoryForTests();
			const { get, seen } = region({ cold, old: [2, 10] });
			expect(await get(query, 2 * LIMIT)).toMatchObject({ keys: 11, rows: 2 });
			expect(seen.asked.filter((a) => a.startsWith("rows"))).toEqual(["rows:2", "rows:10"]);
		});
	}

	test("a sibling that is hedged or asked again is asked for the same, and is the only call added", async () => {
		const restoreHedge = setSiblingHedgeForTests({ floorMs: 5, wakingFloorMs: 5, crossRegion: false });
		const quiet = spyOn(console, "warn").mockImplementation(() => {});
		try {
			for (const fault of [{ stuck: [4] }, { dropped: 4 }]) {
				const query = JSON.stringify(fault);
				await region().get(query, LIMIT);
				const { get, seen } = region(fault);
				expect(await get(query, 2 * LIMIT)).toMatchObject({ keys: 12, rows: 0, carries: 12 });
				expect(new Set(seen.carries.map((c) => JSON.stringify(c))).size).toBe(1);
				await new Promise((resolve) => setTimeout(resolve, 45)); // let the first call land
			}
		} finally {
			quiet.mockRestore();
			restoreHedge();
		}
	});

	test("a split gather's late rows count as rows sent ahead until they land", async () => {
		const restoreHedge = setSiblingHedgeForTests({ floorMs: 5, wakingFloorMs: 5, crossRegion: false });
		const quiet = spyOn(console, "warn").mockImplementation(() => {});
		const { promise: landing, resolve: land } = Promise.withResolvers<void>();
		try {
			await region().get("late", LIMIT);
			resetSiblingMemoryForTests();
			const { get, seen } = region({ cold: true, stuck: [10], landing });
			expect(await get("late", 2 * LIMIT)).toMatchObject({ keys: 12, rows: 0, carries: 12 });
			expect(seen.groups).toBe(1);
			// The page is out and p10's first call is not back: its rows are still to come, and are counted
			// once for the invocation that asked and once for the hedge.
			expect(ISOLATE_KEYS.ahead).toBe(carriedBytes(2));
			land();
			await new Promise((resolve) => setTimeout(resolve, 5));
			expect(ISOLATE_KEYS.held).toBe(0);
		} finally {
			land();
			quiet.mockRestore();
			restoreHedge();
		}
	});

	describe("no copy of a sibling's rows is asked for without room for it", () => {
		/** Runs `body` with every hedge at once, and gives the most rows ahead that were ever counted. */
		async function mostAhead(body: () => Promise<void>): Promise<number> {
			const restoreHedge = setSiblingHedgeForTests({ floorMs: 5, wakingFloorMs: 5, crossRegion: false });
			const quiet = spyOn(console, "warn").mockImplementation(() => {});
			const { hold } = ISOLATE_KEYS;
			let most = 0;
			const watched = spyOn(ISOLATE_KEYS, "hold").mockImplementation((...args) => {
				const lease = hold.apply(ISOLATE_KEYS, args);
				most = Math.max(most, ISOLATE_KEYS.ahead);
				return lease;
			});
			try {
				await body();
				await new Promise((resolve) => setTimeout(resolve, 45)); // let what is late land
				expect(ISOLATE_KEYS.held).toBe(0);
			} finally {
				watched.mockRestore();
				quiet.mockRestore();
				restoreHedge();
			}
			expect(most).toBeLessThanOrEqual(AHEAD_BUDGET_BYTES);
			return most;
		}

		// How many siblings' rows there is room for, and what the gather then asks. Eleven for the gather;
		// cold, six more for its second invocation; and one for the hedge.
		for (const [what, cold, room, asked] of [
			["warm, a hedge with room", false, 12, { keys: 12, rows: 0, carries: 12 }],
			["warm, a hedge without", false, 11, { keys: 12, rows: 1, carries: 11 }],
			["cold, a hedge with room", true, 18, { keys: 12, rows: 0, carries: 12 }],
			["cold, a hedge without", true, 17, { keys: 12, rows: 1, carries: 11 }],
			["cold, a second invocation without", true, 16, { keys: 12, rows: 6, carries: 5 }],
		] as const) {
			test(what, async () => {
				await region().get(what, LIMIT);
				resetSiblingMemoryForTests();
				const most = await mostAhead(async () => {
					const others = ISOLATE_KEYS.spare(AHEAD_BUDGET_BYTES - carriedBytes(room));
					const { get } = region({ cold, stuck: [10] });
					expect(await get(what, 2 * LIMIT)).toMatchObject(asked);
					others?.release();
				});
				expect(most).toBe(AHEAD_BUDGET_BYTES - (what.includes("invocation") ? carriedBytes(5) : 0));
			});
		}

		// Two leave each second invocation its room, to the last sibling, and three leave it none.
		for (const [pages, late] of [
			[2, 4],
			[3, 0],
		] as const) {
			test(`${pages} split pages at once, each with two late calls, beside all the keys there is room for`, async () => {
				const queries = Array.from({ length: pages }, (_, i) => `split ${i} of ${pages}`);
				for (const query of queries) await region().get(query, LIMIT);
				resetSiblingMemoryForTests();
				const { promise: landing, resolve: land } = Promise.withResolvers<void>();
				const most = await mostAhead(async () => {
					const regions = queries.map(() => region({ cold: true, stuck: [10, 11], landing }));
					await Promise.all(regions.map(({ get }, i) => get(queries[i] as string, 2 * LIMIT)));
					expect(regions.map(({ seen }) => seen.groups)).toEqual(queries.map(() => 1));
					// Every page is out, and its two late calls are not back.
					expect(ISOLATE_KEYS.ahead).toBe(carriedBytes(late));
					expect(ISOLATE_KEYS.keys).toBe(pages * 2 * keyBytes(3 * LIMIT));
					// Keys have all the room there is but for theirs, and rows only what is their own.
					const left = KEY_BUDGET_BYTES - ISOLATE_KEYS.keys;
					expect(ISOLATE_KEYS.take(left + 1, 1)).toBeNull();
					const keys = ISOLATE_KEYS.take(left, 1);
					expect(keys).not.toBeNull();
					expect(ISOLATE_KEYS.spare(1)).toBeNull();
					expect(ISOLATE_KEYS.held).toBe(KEY_BUDGET_BYTES + carriedBytes(late));
					keys?.release();
					land();
				});
				expect(most).toBe(carriedBytes(pages === 2 ? 34 : 33));
			});
		}
	});

	test("measured: what was known, asked, sent and used, with every row of the page accounted for", async () => {
		const { get } = region({ old: [3] });
		const fields = async (offset: number) => {
			const { report } = await get("measured", offset, { measureGather: true });
			return Object.fromEntries((report as string).split(" ").map((f) => f.split("="))) as Record<string, string>;
		};
		expect("next_known" in (await fields(0))).toBe(false);
		expect(await fields(3 * LIMIT)).toMatchObject({ next_known: "0", next_asked: "0", row_calls: "11" });
		const f = await fields(LIMIT);
		expect(f).toMatchObject({ next_known: "1", next_asked: "1", row_calls: "1", inline: "0" });
		expect(Number(f.next_rows)).toBe(10 * 26);
		expect(Number(f.own_rows) + Number(f.next_used) + Number(f.rows_asked)).toBe(Number(f.page));
		expect(Number(f.next_bytes)).toBeLessThan(Number(f.next_used_bytes));
		expect(Number(f.key_bytes)).toBeGreaterThan(Number(f.next_bytes));
	});

	test("the row shape of /search is asked for no rows ahead", async () => {
		const { engine, seen } = region();
		for (const offset of [0, LIMIT]) {
			await engine.gatherSearchAsJson({ ...OPTS, filterTreeJson: "rows", offset }, "rows");
		}
		expect(seen.carries.filter(Boolean)).toEqual([]);
	});

	test("a partition: its keys are the same bytes with the rows beside them, without, and when they fail", async () => {
		const opts = { ...OPTS, filterTreeJson: "own", offset: 0, limit: 2 * LIMIT };
		const from = Array.from({ length: N }, () => 15);
		const carry = { build: "7", from, rows: 26, accept: REPLY_LZ4 };
		const ask = (over: object, broken = false) =>
			region({ broken }).engine.searchKeys(opts, 0, { shape: "cards", baseUrl: "", carry: { ...carry, ...over } });
		const plain = await region().engine.searchKeys(opts, 0, { shape: "cards", baseUrl: "" });
		expect("carried" in plain).toBe(false);
		const sent = await ask({});
		expect(sent).toEqual({ ...plain, carried: expect.anything() });
		const { vpids, packed, encoding } = sent.carried as { vpids: number[]; packed: Uint8Array; encoding: string };
		expect(encoding).toBe(REPLY_LZ4);
		expect(vpids).toEqual(Array.from({ length: 26 }, (_, i) => 15 + i));
		expect(Bun.deepEquals(lz4Codec.decode(packed), rows(OWN, vpids))).toBe(true);
		expect(await ask({ build: "6" })).toEqual(plain);
		expect(await ask({ from: from.with(OWN, -1) })).toEqual(plain);
		const quiet = spyOn(console, "warn").mockImplementation(() => {});
		expect(await ask({}, true)).toEqual(plain);
		expect(quiet).toHaveBeenCalledTimes(1);
		quiet.mockRestore();
	});
});

describe("a coordinator whose sibling calls arrive late stops coordinating (x45)", () => {
	// DeckGen 2026-09-29 20:42–21:49, engine-wnam-p9: every gather took 3.2s or 6.3s for the life of
	// one isolate, on ~40ms of CPU, because some of its calls reached their sibling ~1s or ~3.1s
	// late; the siblings ran them in milliseconds and four other coordinators were unaffected.
	const WIDE = {
		store_key: "card-store-v1-7.store",
		store_bytes: 40,
		built_at: "7",
		card_count: 4,
		partition_count: 4,
		format_version: ARCHIVE_FORMAT_VERSION,
		partitions: [0, 1, 2, 3].map((p) => ({
			store_key: `card-store-v1-7-p${p}.store`,
			store_bytes: 10,
			chunk_count: 1,
			card_count: 1,
		})),
	};
	const row = (p: number) => new TextEncoder().encode(`{"name":"p${p}"}`);
	const packet = (p: number, inline: number) =>
		encodeKeyPacket({
			total: 1,
			entries: [{ key: new Uint8Array([p + 1]), vpid: 0 }],
			inlineRows: inline > 0 ? [row(p)] : [],
		});
	const OPTS = { filterTreeJson: "{}", unique: "printing", orderby: "name", limit: 4, offset: 0, fields: ["name"] };

	/** A warm coordinator `engine-oc-p0` with three siblings; `late` is how long the fake clock runs
	 * while each sibling's call is on its way (set per test, read per call). */
	function coordinator() {
		const late: Record<number, number> = {};
		/** x53: a sibling whose FIRST call each gather is on its way for `ms` of real time (the fake
		 * clock reading 600ms once the others have answered and 3,100ms when it lands), and whose
		 * second — the hedge — answers at once, or after `hedgeMs` of real time when that is set. */
		const stuck: Record<number, { ms: number; hedgeMs?: number }> = {};
		const calls: Record<number, number> = {};
		const asked: number[] = [];
		const rowsAsked: number[] = [];
		/** x55: the neighbour region's objects (oc's is apac-se) — the build they hold, every call they
		 * were sent, and how each stub to them was obtained. */
		const there = {
			build: "7",
			asked: [] as string[],
			gets: [] as { name: string; options: unknown }[],
			/** How long its first fetchRows stays out, the fake clock reading 600ms meanwhile; 0 for not at all. */
			rowsStuckMs: 0,
		};
		const neighbourSibling = (p: number) => ({
			async searchKeys(_opts: unknown, inline: number, shaping: { shape: string }) {
				there.asked.push(`keys:${p}`);
				return {
					packed: packet(p, inline),
					storeKey: `card-store-v1-${there.build}-p${p}.store`,
					sortKeyVersion: 1,
					shape: shaping.shape,
					acquireMs: 0,
				};
			},
			async fetchRows(_vpids: unknown, _fields: unknown, storeKey: string) {
				there.asked.push(`rows:${p}`);
				if (there.rowsStuckMs > 0 && there.asked.filter((a) => a === `rows:${p}`).length === 1) {
					await new Promise((resolve) => setTimeout(resolve, 1));
					clock += 600;
					await new Promise((resolve) => setTimeout(resolve, there.rowsStuckMs));
				}
				const held = `card-store-v1-${there.build}-p${p}.store`;
				if (storeKey !== held)
					throw new Error(`generation mismatch: rows asked from ${storeKey} but it serves ${held}`);
				return { rowsBytes: encodeRowPacket([row(p)]), shape: "cards" };
			},
		});
		gatherStore = {
			ownLoad: Promise.resolve(),
			loaded: true,
			ownLoadMs: 0,
			events: [],
			manifest: WIDE,
			ops: {
				storeKey: "card-store-v1-7-p0.store",
				sortKeyVersion: () => 1,
				queryKeys: () => packet(0, 0),
				fetchRows: () => encodeRowPacket([row(0)]),
			},
		};
		const sibling = (p: number) => ({
			async searchKeys(_opts: unknown, inline: number, shaping: { shape: string }) {
				asked.push(p);
				const held = stuck[p];
				if (held) {
					calls[p] = (calls[p] ?? 0) + 1;
					if ((calls[p] as number) % 2 === 1) {
						await new Promise((resolve) => setTimeout(resolve, 1));
						clock += 600;
						await new Promise((resolve) => setTimeout(resolve, held.ms));
						clock += 2_500;
					} else if (held.hedgeMs) {
						await new Promise((resolve) => setTimeout(resolve, held.hedgeMs));
					}
				}
				if (late[p]) {
					// The quick siblings answer (and are timed) first; only then does the clock run on
					// for the late one — as in production, where the others had long since replied.
					await new Promise((resolve) => setTimeout(resolve, 1));
					clock += late[p] as number;
				}
				return {
					packed: packet(p, inline),
					storeKey: `card-store-v1-7-p${p}.store`,
					sortKeyVersion: 1,
					shape: shaping.shape,
					acquireMs: 0,
				};
			},
			async fetchRows() {
				rowsAsked.push(p);
				return { rowsBytes: encodeRowPacket([row(p)]), shape: "cards" };
			},
		});
		const env = {
			SEARCH_ENGINE: {
				idFromName: (name: string) => name,
				get: (name: string, options?: unknown) => {
					if (name.startsWith("engine-oc-p")) return sibling(Number(name.slice("engine-oc-p".length)));
					there.gets.push({ name, options });
					return neighbourSibling(Number(name.slice(name.lastIndexOf("-p") + 2)));
				},
			},
		};
		const storage = { sql: { exec: () => ({ toArray: () => [] }) } };
		const engine = new SearchEngine(
			{ waitUntil: () => {}, storage, id: { name: "engine-oc-p0" } } as never,
			env as never,
		) as unknown as { fetch(request: Request): Promise<Response> };
		const gather = (sheddable: boolean, opts: typeof OPTS = OPTS) =>
			engine.fetch(
				new Request("https://engine/engine/payload", {
					method: "POST",
					body: JSON.stringify({
						call: "cards2",
						opts,
						baseUrl: "https://x",
						...(sheddable ? { sheddable } : {}),
					}),
				}),
			);
		return { late, stuck, calls, asked, rowsAsked, there, gather };
	}

	let lines: string[] = [];
	const realWarn = console.warn;
	beforeEach(() => {
		resetGatherHealthForTests();
		lines = [];
		console.warn = (...args: unknown[]) => lines.push(args.join(" "));
	});
	afterEach(() => {
		console.warn = realWarn;
		gatherStore = null;
		resetGatherHealthForTests();
	});

	test("two stalled gathers in a row: the next sheddable gather is refused at once, asking no sibling", async () => {
		const { late, asked, gather } = coordinator();
		late[2] = 3_100;
		expect((await gather(true)).status).toBe(200);
		expect(lines.filter((l) => l.includes("shedding gathers"))).toEqual([]);
		expect((await gather(true)).status).toBe(200);
		expect(lines.filter((l) => l.includes("shedding gathers"))).toEqual([
			"[engine-oc-p0] shedding gathers for 30000ms: 2 gathers in a row had sibling calls delivered late " +
				"(period 1); callers fail over to their neighbour region",
		]);
		asked.length = 0;
		const refused = await gather(true);
		expect(refused.status).toBe(503);
		expect(refused.headers.get("x-engine-error")).toBe("EngineShedError");
		expect(await refused.text()).toContain("engine-oc-p0 is not coordinating gathers for another 30000ms");
		expect(asked).toEqual([]);
	});

	test("each stalled gather logs one line naming the late call", async () => {
		const { late, gather } = coordinator();
		late[2] = 3_100;
		await gather(true);
		expect(lines).toHaveLength(1);
		expect(lines[0]?.replace(/isolate=\d+s$/, "isolate=Ns")).toBe(
			"[engine-oc-p0] slow gather: 3100ms, 3 sibling calls, median 0ms; searchKeys worst p2 3100ms, median 0ms; " +
				"fetchRows none; late: p2 searchKeys 3100ms; stalled=yes streak=1 shedding=no inflight=0 isolate=Ns",
		);
	});

	test("the line ends with the engine objects its isolate holds (x56)", async () => {
		// DeckGen 2026-10-02 12:57 UTC: engine-wnam-p8 began stalling the minute its store loaded into
		// engine-wnam-p10's isolate. Two labels on a stalled line are that finding without a join.
		const { late, gather } = coordinator();
		late[2] = 3_100;
		residentLabels = ["engine-oc-p0", "engine-oc-p3"];
		try {
			await gather(true);
		} finally {
			residentLabels = [];
		}
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatch(
			/stalled=yes streak=1 shedding=no inflight=0 isolate=\d+s holds=engine-oc-p0\+engine-oc-p3$/,
		);
	});

	test("a healthy gather logs nothing and is never refused", async () => {
		const { gather } = coordinator();
		for (let i = 0; i < 4; i++) expect((await gather(true)).status).toBe(200);
		expect(lines).toEqual([]);
	});

	test("the answer is the same bytes whether or not the gather may be shed", async () => {
		const { gather } = coordinator();
		const plain = new Uint8Array(await (await gather(false)).arrayBuffer());
		const sheddable = new Uint8Array(await (await gather(true)).arrayBuffer());
		expect(sheddable).toEqual(plain);
		expect(plain.byteLength).toBeGreaterThan(0);
	});

	test("a gather with no leave to refuse (a neighbour's hedge, a caller's last attempt) is always answered", async () => {
		const { late, gather } = coordinator();
		late[1] = 3_100;
		await gather(true);
		await gather(true);
		expect((await gather(true)).status).toBe(503);
		expect((await gather(false)).status).toBe(200);
	});

	test("a clean gather during the period ends it", async () => {
		const { late, gather } = coordinator();
		late[1] = 3_100;
		await gather(true);
		await gather(true);
		expect((await gather(true)).status).toBe(503);
		late[1] = 0;
		expect((await gather(false)).status).toBe(200); // not sheddable, so it ran — and ran clean
		expect((await gather(true)).status).toBe(200);
	});

	test("when the period runs out one gather is let through; still stalling, the next period is twice as long", async () => {
		const { late, gather } = coordinator();
		late[3] = 1_050;
		await gather(true);
		await gather(true);
		clock += 29_000;
		expect((await gather(true)).status).toBe(503);
		clock += 1_000;
		expect((await gather(true)).status).toBe(200); // the probe
		expect(lines.filter((l) => l.includes("shedding gathers")).at(-1)).toBe(
			"[engine-oc-p0] shedding gathers for 60000ms: 3 gathers in a row had sibling calls delivered late " +
				"(period 2, 1 refused in the last one); callers fail over to their neighbour region",
		);
		clock += 59_000;
		expect((await gather(true)).status).toBe(503);
	});

	test("a query that is slow in every partition is not a stall", async () => {
		const { late, gather } = coordinator();
		late[1] = late[2] = late[3] = 1_200;
		for (let i = 0; i < 3; i++) expect((await gather(true)).status).toBe(200);
		expect(lines.filter((l) => l.includes("shedding gathers"))).toEqual([]);
		// Slow enough to be worth a line, and the line says it did not stall.
		expect(lines.every((l) => l.includes("slow gather") && l.includes("stalled=no"))).toBe(true);
		expect(lines).toHaveLength(3);
	});

	describe("a late sibling call is asked a second time on a fresh stub (x53)", () => {
		// DeckGen 2026-10-02: 43 stalled gathers in 100 minutes, one to four siblings 3.11–3.40s late
		// and the rest at a median 8–121ms — and 14 of engine-wnam-p1's 15 on an isolate too young to
		// have shed anything. The floor is 500ms in production; 5ms of real time here.
		let restoreHedge = () => {};
		beforeEach(() => {
			// x53 as it shipped: no neighbour (x55 has its own suite below), no waking floor.
			restoreHedge = setSiblingHedgeForTests({ floorMs: 5, wakingFloorMs: 5, crossRegion: false });
		});
		afterEach(() => restoreHedge());

		test("the hedge's answer is the page, byte for byte, and the gather does not wait for the late call", async () => {
			const { stuck, asked, gather } = coordinator();
			const healthy = new Uint8Array(await (await gather(true)).arrayBuffer());
			expect(lines).toEqual([]);
			asked.length = 0;
			stuck[2] = { ms: 60 };
			const before = clock;
			const rescued = await gather(true);
			expect(rescued.status).toBe(200);
			expect(new Uint8Array(await rescued.arrayBuffer())).toEqual(healthy);
			// The late call is asked twice and nobody else is; the gather ended when the hedge
			// answered, with the first call still on its way.
			expect([...asked].sort()).toEqual([1, 2, 2, 3]);
			expect(clock - before).toBe(600);
			expect(lines).toEqual([
				"[engine-oc-p0] sibling hedge p2 searchKeys: fired at 600ms; won by hedge at 600ms (2 of 3 answered, median 0ms)",
				expect.stringMatching(
					/^\[engine-oc-p0\] slow gather: 600ms, 3 sibling calls, median 0ms; searchKeys worst p2 600ms, median 0ms; fetchRows none; late: none; hedged: p2 searchKeys at 600ms won by hedge 600ms \(original pending\); stalled=rescued streak=0 shedding=no inflight=0 isolate=\d+s$/,
				),
			]);
			await new Promise((resolve) => setTimeout(resolve, 70)); // let the first call land
		});

		test("gathers rescued by their hedge never shed", async () => {
			const { stuck, gather } = coordinator();
			stuck[2] = { ms: 30 };
			for (let i = 0; i < 4; i++) {
				expect((await gather(true)).status).toBe(200);
				await new Promise((resolve) => setTimeout(resolve, 35));
			}
			expect(lines.filter((l) => l.includes("shedding gathers"))).toEqual([]);
			expect(lines.filter((l) => l.includes("sibling hedge")).every((l) => l.includes("won by hedge"))).toBe(true);
			expect(lines.filter((l) => l.includes("stalled=rescued"))).toHaveLength(4);
		});

		test("a hedge that loses is a stall like any other: two in a row and the object sheds", async () => {
			const { stuck, gather } = coordinator();
			stuck[2] = { ms: 30, hedgeMs: 80 };
			expect((await gather(true)).status).toBe(200);
			expect((await gather(true)).status).toBe(200);
			expect(lines.filter((l) => l.includes("sibling hedge"))).toEqual([
				"[engine-oc-p0] sibling hedge p2 searchKeys: fired at 600ms; won by original at 3100ms (2 of 3 answered, median 0ms)",
				"[engine-oc-p0] sibling hedge p2 searchKeys: fired at 600ms; won by original at 3100ms (2 of 3 answered, median 0ms)",
			]);
			expect(lines.filter((l) => l.includes("slow gather"))[0]).toContain(
				"late: p2 searchKeys 3100ms; hedged: p2 searchKeys at 600ms won by original 3100ms; stalled=yes streak=1",
			);
			expect(lines.filter((l) => l.includes("shedding gathers"))).toHaveLength(1);
			expect((await gather(true)).status).toBe(503);
			await new Promise((resolve) => setTimeout(resolve, 90));
		});

		test("a rescued gather does not end a shedding period the way a clean one does", async () => {
			const { late, stuck, gather } = coordinator();
			late[1] = 3_100;
			await gather(true);
			await gather(true);
			expect((await gather(true)).status).toBe(503);
			late[1] = 0;
			stuck[1] = { ms: 30 };
			expect((await gather(false)).status).toBe(200); // not sheddable, so it ran — rescued, not clean
			expect(lines.at(-1)).toContain("stalled=rescued streak=2");
			expect((await gather(true)).status).toBe(503);
			await new Promise((resolve) => setTimeout(resolve, 35));
		});
	});

	describe("a late sibling call is also asked of the neighbour region's copy of the partition (x55)", () => {
		// DeckGen 2026-10-02 09:48–19:48: 53 second calls to the same object lost with the original
		// at ≥3s — the same stuck path — and 170 were spent on a sibling that was only waking.
		let restoreHedge = () => {};
		beforeEach(() => {
			resetSiblingMemoryForTests();
			restoreHedge = setSiblingHedgeForTests({ floorMs: 5, wakingFloorMs: 5, crossAfterMs: 10 });
		});
		afterEach(() => restoreHedge());

		const bytes = async (response: Response) => {
			expect(response.status).toBe(200);
			return new Uint8Array(await response.arrayBuffer());
		};
		const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

		test("the second call sticks too: the neighbour answers, and the page is the same bytes", async () => {
			const { stuck, asked, there, gather } = coordinator();
			const healthy = await bytes(await gather(true));
			expect(there.gets).toEqual([]);
			asked.length = 0;
			// The first call is out 60ms and the second 200ms: the path is stuck for both.
			stuck[2] = { ms: 60, hedgeMs: 200 };
			const before = clock;
			expect(await bytes(await gather(true))).toEqual(healthy);
			expect(clock - before).toBe(600);
			// This region's sibling was asked twice, the neighbour once — for that partition alone,
			// by the name and with the hint the Worker's own hedge uses.
			expect([...asked].sort()).toEqual([1, 2, 2, 3]);
			expect(there.asked).toEqual(["keys:2"]);
			expect(there.gets).toEqual([{ name: "engine-apac-se-p2", options: { locationHint: "apac-se" } }]);
			expect(lines[0]).toBe(
				"[engine-oc-p0] sibling hedge p2 searchKeys: fired at 600ms, to apac-se at 600ms; won by hedge to apac-se at 600ms (2 of 3 answered, median 0ms)",
			);
			expect(lines[1]).toContain(
				"late: none; hedged: p2 searchKeys at 600ms, to apac-se at 600ms won by hedge to apac-se 600ms (original pending); stalled=rescued",
			);
			await settle(210);
		});

		test("whichever call wins, the page is the same bytes", async () => {
			const { stuck, there, gather } = coordinator();
			const healthy = await bytes(await gather(true));
			// The original, the second call, the neighbour: each in turn is the one that answers.
			stuck[2] = { ms: 60, hedgeMs: 200 };
			const byNeighbour = await bytes(await gather(true));
			await settle(210);
			stuck[2] = { ms: 60 };
			const bySecondCall = await bytes(await gather(true));
			await settle(70);
			restoreHedge();
			restoreHedge = setSiblingHedgeForTests({ enabled: false, crossRegion: false });
			const byOriginal = await bytes(await gather(true));
			expect(byNeighbour).toEqual(healthy);
			expect(bySecondCall).toEqual(healthy);
			expect(byOriginal).toEqual(healthy);
			const won = lines.filter((l) => l.includes("sibling hedge")).map((l) => /won by [a-z -]+ at/.exec(l)?.[0]);
			expect(won).toEqual(["won by hedge to apac-se at", "won by hedge at"]);
			expect(there.asked).toEqual(["keys:2"]);
		});

		test("a neighbour on another build is not believed: its answer is discarded and the original waited for", async () => {
			const { stuck, there, gather } = coordinator();
			const healthy = await bytes(await gather(true));
			there.build = "8"; // mid-publish: the neighbour has swapped, this region has not
			stuck[2] = { ms: 30, hedgeMs: 80 };
			expect(await bytes(await gather(true))).toEqual(healthy);
			expect(there.asked).toEqual(["keys:2"]);
			expect(lines[0]).toBe(
				"[engine-oc-p0] sibling hedge p2 searchKeys: fired at 600ms, to apac-se at 600ms; won by original at 3100ms, " +
					"apac-se's answer discarded: build 8 where 7 is pinned (2 of 3 answered, median 0ms)",
			);
			expect(lines[1]).toContain("stalled=yes");
			await settle(90);
		});

		test("a sibling never heard from may be waking: it is given the waking floor, then the neighbour alone", async () => {
			restoreHedge();
			restoreHedge = setSiblingHedgeForTests({ floorMs: 5, wakingFloorMs: 25, crossAfterMs: 10 });
			const { stuck, calls, asked, there, gather } = coordinator();
			// This isolate's first gather: no sibling has answered it yet.
			stuck[2] = { ms: 60, hedgeMs: 200 };
			const first = await bytes(await gather(true));
			expect([...asked].sort()).toEqual([1, 2, 3]);
			expect(there.asked).toEqual(["keys:2"]);
			expect(lines[0]).toBe(
				"[engine-oc-p0] sibling hedge p2 searchKeys: fired at 600ms to apac-se; won by hedge to apac-se at 600ms (2 of 3 answered, median 0ms)",
			);
			await settle(70);
			// The original has landed 3.1s late: this isolate has now SEEN the stall, so its next late
			// call is hedged at the ordinary floor, to the same object first.
			asked.length = 0;
			calls[2] = 0; // the fixture's next call to p2 is a first call again
			stuck[2] = { ms: 60 };
			expect(await bytes(await gather(true))).toEqual(first);
			expect([...asked].sort()).toEqual([1, 2, 2, 3]);
			expect(there.asked).toEqual(["keys:2"]);
			expect(lines.filter((l) => l.includes("sibling hedge"))[1]).toContain("fired at 600ms; won by hedge at 600ms");
			await settle(70);
		});

		test("rows for keys the neighbour supplied are asked of the neighbour, and the page is the same bytes", async () => {
			const { stuck, rowsAsked, there, gather } = coordinator();
			// Past the first row, no rows ride with the keys: every partition on the page owes a fetchRows.
			const paged = { ...OPTS, offset: 1 };
			const healthy = await bytes(await gather(true, paged));
			expect([...rowsAsked].sort()).toEqual([1, 2, 3]);
			rowsAsked.length = 0;
			stuck[2] = { ms: 60, hedgeMs: 200 };
			expect(await bytes(await gather(true, paged))).toEqual(healthy);
			expect(there.asked).toEqual(["keys:2", "rows:2"]);
			expect([...rowsAsked].sort()).toEqual([1, 3]);
			await settle(210);
		});

		test("measured, a second ask of the neighbour's rows is a hedge and not a retry", async () => {
			const { stuck, there, gather } = coordinator();
			await bytes(await gather(true));
			stuck[2] = { ms: 60, hedgeMs: 200 };
			there.rowsStuckMs = 60;
			const sampled = { ...OPTS, offset: 1, measureGather: true };
			const page = await gather(true, sampled);
			expect(there.asked).toEqual(["keys:2", "rows:2", "rows:2"]);
			// Three keys and three rows wanted; p2's keys were hedged twice and its rows once; nothing failed.
			expect(page.headers.get("x-gather-report")).toMatch(/ calls=6 rpcs=9 retries=0 hedges=3 hedge_won=2 failed=0 /);
			await settle(210);
		});

		test("a region with no neighbour keeps the second call to the same object", async () => {
			// oc's neighbours are apac-se and apac; with both aliased away there is nowhere to ask.
			const { stuck, asked, there, gather } = coordinator();
			(gatherStore as { manifest: Record<string, unknown> }).manifest = {
				...WIDE,
				placement: { v: 1, alias: { "apac-se": { to: "enam", since: "1" }, apac: { to: "enam", since: "1" } } },
			};
			const healthy = await bytes(await gather(true));
			asked.length = 0;
			stuck[2] = { ms: 60 };
			expect(await bytes(await gather(true))).toEqual(healthy);
			expect([...asked].sort()).toEqual([1, 2, 2, 3]);
			expect(there.gets).toEqual([]);
			expect(lines[0]).toBe(
				"[engine-oc-p0] sibling hedge p2 searchKeys: fired at 600ms; won by hedge at 600ms (2 of 3 answered, median 0ms)",
			);
			await settle(70);
		});
	});
});

describe("the routed partition answers its bundle and, unranked, the plan in one call (x48)", () => {
	type RoutedDo = {
		scryfallNamedFuzzyRouted(
			folded: string,
			words: string[],
			limit: number,
			baseUrl: string,
			reportedShards?: number,
		): Promise<{ bundle: { exact: { rank: unknown } }; plan: { partitions: number[]; stage: string } | null }>;
	};
	const routedDo = () => makeDo() as unknown as RoutedDo;

	afterEach(() => {
		fuzzyPlanAnswer = null;
		bundleRank = null;
		bundlesAsked.length = 0;
	});

	test("a bundle that ranks nothing comes back with the plan — a miss is this one call", async () => {
		fuzzyPlanAnswer = { partitions: [], everywhere: false, stage: "miss", builtAt: "1" };
		const reply = await routedDo().scryfallNamedFuzzyRouted(
			"tap opponent mills",
			["tap", "opponent", "mills"],
			2,
			"https://x",
			1,
		);
		expect(reply.bundle.exact.rank).toBeNull();
		expect(reply.plan).toEqual(fuzzyPlanAnswer as never);
		// The bundle's own arguments; never a set (a set= needle is never planned).
		expect(bundlesAsked).toEqual([["tap opponent mills", "", ["tap", "opponent", "mills"], 2, "https://x"]]);
	});

	test("a ranked bundle — the hit path — plans nothing", async () => {
		bundleRank = [3, "lightningbolt", 1, "", 0.9];
		// Any plan asked for here would be this one, and the reply must not carry it.
		fuzzyPlanAnswer = { partitions: [4], everywhere: false, stage: "exact", builtAt: "1" };
		const reply = await routedDo().scryfallNamedFuzzyRouted("lightning bolt", ["lightning", "bolt"], 2, "https://x", 1);
		expect(reply.bundle.exact.rank).toEqual(bundleRank);
		expect(reply.plan).toBeNull();
	});

	test("no names index: the bundle alone, and the router asks for a plan as it did", async () => {
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		try {
			fuzzyPlanAnswer = null;
			const reply = await routedDo().scryfallNamedFuzzyRouted("zzqx", ["zzqx"], 2, "https://x", 1);
			expect(reply.bundle.exact.rank).toBeNull();
			expect(reply.plan).toBeNull();
		} finally {
			warn.mockRestore();
		}
	});
});

describe("a call that found no store loaded carries the object's own clock readings back (EngineWake)", () => {
	type RoutedDo = {
		scryfallNamedFuzzyRouted(
			folded: string,
			words: string[],
			limit: number,
			baseUrl: string,
			reportedShards?: number,
		): Promise<{ wake?: { startedAt: number; endedAt: number } }>;
	};
	const routedDo = () => makeDo() as unknown as RoutedDo;

	afterEach(() => {
		objectIsWarm = true;
		fuzzyPlanAnswer = null;
		planIoMs = 0;
		bundlesAsked.length = 0;
	});

	test("cold: when the call began here and when it returned, by this object's clock; warm: nothing", async () => {
		// The 2026-10-20 miss: unranked bundle, then the plan, whose printed names wait 24ms on KV.
		fuzzyPlanAnswer = { partitions: [], everywhere: false, stage: "miss", builtAt: "1" };
		planIoMs = 24;
		objectIsWarm = false;
		const began = clock;
		const cold = await routedDo().scryfallNamedFuzzyRouted("cards that give banding", ["cards"], 2, "https://x", 1);
		expect(cold.wake).toEqual({ startedAt: began, endedAt: began + 24 });

		// A warm call's reply keeps exactly the shape it had: an isolate on the build before the
		// rider reads every key it knows and finds no new one.
		objectIsWarm = true;
		const warm = await routedDo().scryfallNamedFuzzyRouted("cards that give banding", ["cards"], 2, "https://x", 1);
		expect("wake" in warm).toBe(false);
	});
});

describe("a collection batch's route says where the names it did not settle live (x47)", () => {
	type BatchDo = {
		scryfallCollectionBatch(
			batch: unknown,
			baseUrl: string,
			shardsOrRetired?: unknown,
			reportedShards?: number | null,
		): Promise<{
			packet: Uint8Array;
			located?: { builtAt: string; names: number[]; holders: number[][] };
			answeredFrom?: { build: string; commit: string };
			shards?: number;
		}>;
	};
	const batchDo = () => makeDo() as unknown as BatchDo;
	/** A packet as engine/wasm's `collection_batch` writes it: the header, then one empty slot per name. */
	const packetOf = (header: unknown, slots: number) => {
		const json = new TextEncoder().encode(JSON.stringify(header));
		const out = new Uint8Array(4 + json.length + 4 * slots);
		new DataView(out.buffer).setUint32(0, json.length, true);
		out.set(json, 4);
		return out;
	};
	const names = (...folded: string[]) => folded.map((f) => ({ folded: f, setCode: "" }));

	afterEach(() => {
		collectionPacket = new Uint8Array();
		collectionPacketArgs.length = 0;
		holdersAnswer = null;
		holdersAsked.length = 0;
		gatherStore = null;
	});

	test("x58: the reply says which store build and which commit wrote the packet, and nothing else moved", async () => {
		collectionPacket = packetOf([null], 1);
		const batch = { keys: [], trees: [], names: names("nope") };
		// The object's loaded store is build 1791026526: that, and this code's commit, ride beside
		// the packet — what the route compares with the build and commit it keys a kept answer on.
		gatherStore = {
			ownLoad: Promise.resolve(),
			loaded: true,
			ownLoadMs: 0,
			events: [],
			manifest: { built_at: "1791026526" },
			ops: null,
		};
		const reply = await batchDo().scryfallCollectionBatch(batch, "https://x", null, 1);
		expect(reply.answeredFrom).toEqual({ build: "1791026526", commit: BUILD_COMMIT });
		// An isolate on the code before x58 reads `packet` and `located` and the telemetry riders:
		// the same object, the same keys, one trailing key more.
		expect(reply.packet).toBe(collectionPacket);
		expect(Object.keys(reply).sort()).toEqual(["acquireMs", "answeredFrom", "load", "packet", "rate", "shards"]);

		// An object that cannot name its store names none, which is never the build a route is pinned to.
		gatherStore = null;
		const unnamed = await batchDo().scryfallCollectionBatch(batch, "https://x", null, 1);
		expect(unnamed.answeredFrom).toEqual({ build: "", commit: BUILD_COMMIT });
	});

	test("a `?q=` scope object in the third argument is taken and not read", async () => {
		// A Worker from before 2026-10-08 sent (batch, baseUrl, scope | null, shards). None can be
		// running; were one to call, the store is still handed the batch and the base URL alone —
		// the scope filters nothing, which is what the route answers on every build.
		collectionPacket = packetOf([null], 1);
		const batch = { keys: [], trees: [], names: names("nope") };
		const scope = { prefer: "atypical", filterTreeJson: '{"node_type":"TrueNode"}' };
		const loose = batchDo().scryfallCollectionBatch.bind(batchDo()) as unknown as (
			...args: unknown[]
		) => Promise<{ packet: unknown; shards: number }>;
		const scoped = await loose(batch, "https://x", scope, 3);
		const bare = await loose(batch, "https://x", null, 3);
		expect(scoped.packet).toBe(collectionPacket);
		expect(collectionPacketArgs).toHaveLength(2);
		for (const args of collectionPacketArgs) {
			expect(args).toHaveLength(3);
			expect(args.slice(1)).toEqual([batch, "https://x"]);
		}
		// Neither call reports a width: a scope object and a `null` are both no number.
		expect(scoped.shards).toBe(bare.shards);
		expect(Object.keys(scoped).sort()).toEqual(Object.keys(bare).sort());
	});

	test("the width is the third argument, and nothing that is not a number is read as one", async () => {
		// Step 3 of the retired slot's removal (2026-10-09): `(batch, baseUrl, shards)` on both
		// sides. Steps 1 and 2 made the object read either position and the Worker send it third.
		collectionPacket = packetOf([null], 1);
		const batch = { keys: [], trees: [], names: names("nope") };
		const loose = (...rest: unknown[]) =>
			(batchDo().scryfallCollectionBatch as (...args: unknown[]) => Promise<{ shards: number; packet: unknown }>)(
				batch,
				"https://x",
				...rest,
			);
		const third = await loose(4);
		expect(third.packet).toBe(collectionPacket);
		expect(third.shards).toBe(4);
		// No width reported — the hedge's call — is a width of 1.
		expect((await loose()).shards).toBe(1);
		expect((await loose(undefined)).shards).toBe(1);
		// Not a number, not a width: a `null`, a string, the scope object of a Worker long gone.
		expect((await loose(null)).shards).toBe(1);
		expect((await loose("4")).shards).toBe(1);
		expect((await loose({ prefer: "atypical", filterTreeJson: "{}" })).shards).toBe(1);
		// A fourth argument reaches nothing: an isolate older than step 2 would report 1.
		expect((await loose(null, 4)).shards).toBe(1);
		// Every shape answers the same batch with the same keys: only the width moved.
		expect(collectionPacketArgs.every((args) => args.length === 3 && args[1] === batch)).toBe(true);
	});

	test("an unsettled routed name comes back with its holders — none, for a name no card carries", async () => {
		// Three names; this store is the route of the first two. It ranks `lightning bolt` (settled)
		// and not `lightnig bolt`, which the filter never held: the index says nobody holds it.
		collectionPacket = packetOf(
			{ ranks: [[3, "lightningbolt", 1, "", 0.9], null, null], present: [true, false, false] },
			3,
		);
		holdersAnswer = {};
		const batch = {
			keys: [],
			trees: [],
			names: names("lightning bolt", "lightnig bolt", "opt"),
			presence: true,
			locate: [
				{ at: 0, hint: { sole: 4 } },
				{ at: 1, hint: { sole: 4 } },
			],
		};
		const reply = await batchDo().scryfallCollectionBatch(batch, "https://x", null, 1);
		expect(reply.packet).toBe(collectionPacket);
		expect(reply.located).toEqual({ builtAt: "1", names: [1], holders: [[]] });
		// Only the unsettled name was looked up: not the settled one, not the one routed elsewhere.
		expect(holdersAsked).toEqual([["lightnig bolt"]]);
	});

	test("a served answer another partition's extras may outrank is located too", async () => {
		// `chaos`: this store answers a served FACE (tier 2) and the hint says another holds it whole.
		collectionPacket = packetOf([[2, "orderchaos", 1, "", 0.5]], 1);
		holdersAnswer = { chaos: [1, 3] };
		const batch = {
			keys: [],
			trees: [],
			names: names("chaos"),
			locate: [{ at: 0, hint: { served: 3, rival: 3, needle: "chaos" } }],
		};
		const reply = await batchDo().scryfallCollectionBatch(batch, "https://x", null, 1);
		expect(reply.located).toEqual({ builtAt: "1", names: [0], holders: [[1, 3]] });
	});

	test("a batch whose routed names all settle never reads the index — the hit path", async () => {
		collectionPacket = packetOf({ ranks: [[3, "lightningbolt", 1, "", 0.9], null], present: [true, true] }, 2);
		holdersAnswer = {};
		const batch = {
			keys: [],
			trees: [],
			// The second is a sole route's miss that presence settles (the name is here, not in the set).
			names: [...names("lightning bolt"), { folded: "opt", setCode: "lea" }],
			presence: true,
			locate: [
				{ at: 0, hint: { sole: 4 } },
				{ at: 1, hint: { sole: 4 } },
			],
		};
		const reply = await batchDo().scryfallCollectionBatch(batch, "https://x", null, 1);
		expect(reply.located).toBeUndefined();
		expect(holdersAsked).toEqual([]);
	});

	test("no locate, or no names index: the packet alone, as before", async () => {
		collectionPacket = packetOf([null], 1);
		holdersAnswer = {};
		const plain = await batchDo().scryfallCollectionBatch(
			{ keys: [], trees: [], names: names("nope") },
			"https://x",
			null,
			1,
		);
		expect(plain.located).toBeUndefined();
		expect(holdersAsked).toEqual([]);
		holdersAnswer = null;
		const batch = { keys: [], trees: [], names: names("nope"), locate: [{ at: 0, hint: { sole: 4 } }] };
		expect((await batchDo().scryfallCollectionBatch(batch, "https://x", null, 1)).located).toBeUndefined();
	});
});

describe("an abandoned object gives its storage back only when nobody is calling it (x56)", () => {
	// ABANDONED_ENGINES (engine-namespace.ts) stops every stub being built for an object the platform
	// keeps on a bad machine. Its storage is released at a later publish — but an isolate that does
	// not carry the list yet still calls it, and releasing under that caller would have its next
	// call re-create the object and load a store from KV in front of a user.
	const QUIET_MS = 15 * 60 * 1000;
	type AbandonedDo = {
		searchCardsAsObjects(opts: unknown, reported?: number): Promise<unknown>;
		releaseAbandoned(quietMs: number): Promise<{ released: boolean; servedAgoMs: number | null }>;
	};
	function abandonedDo(name: string) {
		let deleted = 0;
		const storage = {
			sql: { databaseSize: 41_000_000, exec: () => ({ toArray: () => [] }) },
			deleteAll: async () => {
				deleted += 1;
			},
		};
		const engine = new SearchEngine(
			{ waitUntil: () => {}, storage, id: { name } } as never,
			{} as never,
		) as unknown as AbandonedDo;
		return { engine, deleted: () => deleted };
	}

	let warned: string[] = [];
	let logged: string[] = [];
	const realWarn = console.warn;
	const realLog = console.log;
	beforeEach(() => {
		warned = [];
		logged = [];
		console.warn = (...args: unknown[]) => warned.push(args.join(" "));
		console.log = (...args: unknown[]) => logged.push(args.join(" "));
	});
	afterEach(() => {
		console.warn = realWarn;
		console.log = realLog;
	});

	test("an object that served a call a moment ago refuses, and deletes nothing", async () => {
		const { engine, deleted } = abandonedDo("engine-wnam-p10");
		await engine.searchCardsAsObjects({ limit: 1 }, 1);
		clock += 4_000;
		expect(await engine.releaseAbandoned(QUIET_MS)).toEqual({ released: false, servedAgoMs: 4_000 });
		expect(deleted()).toBe(0);
		expect(warned).toEqual([
			"[engine-wnam-p10] is abandoned but served a call 4000ms ago: keeping its cached archives until a publish " +
				"finds it unused for 900000ms",
		]);
	});

	test("once it has gone the quiet period without a call it releases everything, with deleteAll", async () => {
		const { engine, deleted } = abandonedDo("engine-wnam-p8");
		await engine.searchCardsAsObjects({ limit: 1 }, 1);
		clock += QUIET_MS;
		expect(await engine.releaseAbandoned(QUIET_MS)).toEqual({ released: true, servedAgoMs: QUIET_MS });
		expect(deleted()).toBe(1);
		expect(logged).toEqual(["[engine-wnam-p8] abandoned: released its cached archives (41000000 bytes of storage)"]);
		// And the record went with the storage: asked again (a retried notify), it releases again.
		expect(await engine.releaseAbandoned(QUIET_MS)).toEqual({ released: true, servedAgoMs: null });
		expect(deleted()).toBe(2);
	});

	test("an object no call has reached in this isolate is released at once", async () => {
		const { engine, deleted } = abandonedDo("engine-wnam-p9");
		expect(await engine.releaseAbandoned(QUIET_MS)).toEqual({ released: true, servedAgoMs: null });
		expect(deleted()).toBe(1);
	});

	test("the release is the object's own storage, not a call to itself", async () => {
		// A wrapper that calls itself passes every other test here (wrapper-replacement): pin the body.
		const src = await Bun.file(new URL("../../src/engine/search-engine-do.ts", import.meta.url)).text();
		const body = src.slice(src.indexOf("async releaseAbandoned("), src.indexOf("async storageFootprint("));
		expect(body).toContain("await this.ctx.storage.deleteAll();");
		expect(body).not.toContain("this.releaseAbandoned(");
		// And every serving call is what marks the object as in use.
		const acquire = src.slice(src.indexOf("private async engine(vouched?: string): Promise<Engine> {"));
		expect(acquire.slice(0, 120)).toContain("lastServedAt.set(this.label, Date.now());");
	});
});

describe("LZ4 on a gather's card replies (reply-lz4.ts)", () => {
	const WIDTH = 12;
	const MANIFEST = {
		store_key: "card-store-v1-7.store",
		store_bytes: 10 * WIDTH,
		built_at: "7",
		card_count: WIDTH,
		partition_count: WIDTH,
		format_version: ARCHIVE_FORMAT_VERSION,
		partitions: Array.from({ length: WIDTH }, (_, p) => ({
			store_key: `card-store-v1-7-p${p}.store`,
			store_bytes: 10,
			chunk_count: 1,
			card_count: 1,
		})),
	};
	const OPTS = { filterTreeJson: "{}", unique: "card", orderby: "name", limit: WIDTH, offset: 0, fields: ["name"] };
	/** One card a partition, ~40KB of it repetitive: a packet inside the bounds. */
	const row = (p: number) =>
		new TextEncoder().encode(`{"object":"card","name":"p${p}","text":"${`p${p} draws a card. `.repeat(2_500)}"}`);
	const packet = (p: number, inline: number) =>
		encodeKeyPacket({
			total: 1,
			entries: [{ key: new Uint8Array([p + 1]), vpid: 0 }],
			inlineRows: inline > 0 ? [row(p)] : [],
		});
	const ops = (p: number) => ({
		storeKey: `card-store-v1-7-p${p}.store`,
		sortKeyVersion: () => 1,
		queryKeys: (_opts: unknown, inline: number) => packet(p, inline),
		fetchRows: () => encodeRowPacket([row(p)]),
	});
	type Shaping = Parameters<typeof encodeReply>[2];

	/** The coordinator engine-oc-p0, eleven siblings, and apac-se's copies of them. The `preLz4` ones are
	 * on a build that never heard of the encoding, so they ignore the ask. */
	function twelve({ cold = false, preLz4 = [] as number[], stuck = -1, pushed = MANIFEST, damaged = 0 } = {}) {
		gatherStore = {
			ownLoad: Promise.resolve(),
			loaded: !cold,
			ownLoadMs: 0,
			events: [],
			manifest: MANIFEST,
			ops: ops(0),
		};
		/** Every searchKeys a sibling was sent, `<region>:<partition>`, and the shaping with it. */
		const asks: { to: string; shaping: Shaping }[] = [];
		const encodings: (string | undefined)[] = [];
		const sibling = (region: string, p: number) => ({
			async searchKeys(_opts: unknown, inline: number, shaping: Shaping) {
				asks.push({ to: `${region}:${p}`, shaping });
				if (region === "oc" && p === stuck) {
					// The others answer first; then the fake clock shows this one late, and it stays out.
					await new Promise((resolve) => setTimeout(resolve, 2));
					clock += 600;
					await new Promise((resolve) => setTimeout(resolve, 60));
				}
				const packed = packet(p, inline);
				const reply = {
					...(preLz4.includes(p) ? { packed } : encodeReply(packed, inline, shaping, lz4Codec.encode)),
					storeKey: `card-store-v1-7-p${p}.store`,
					sortKeyVersion: 1,
					shape: shaping.shape,
					acquireMs: 0,
				};
				encodings.push(reply.encoding);
				// The declared raw length, off by one: a frame the codec refuses.
				if (asks.length <= damaged) reply.packed[0] = (reply.packed[0] as number) ^ 1;
				return reply;
			},
			async fetchRows() {
				return { rowsBytes: encodeRowPacket([row(p)]), shape: "cards" };
			},
		});
		const groups: Shaping[] = [];
		const id = { name: "engine-oc-p0" };
		type Engine = {
			gatherScryfallSearch(
				o: unknown,
				baseUrl: string,
			): Promise<{ totalCards: number; cardsBytes: Uint8Array; gatherReport?: string }>;
			gatherSearchAsJson(o: unknown, shape: string): Promise<{ cardsBytes: Uint8Array }>;
			fetch(request: Request): Promise<Response>;
			searchKeys(o: unknown, inline: number, s: unknown): Promise<{ packed: Uint8Array; encoding?: string }>;
			searchKeysGroup(o: unknown, i: number, s: Shaping, partitions: number[], width: number): Promise<unknown>;
		};
		let engine: Engine;
		const env = {
			SEARCH_ENGINE: {
				idFromName: (name: string) => name,
				get: (name: string | typeof id) => {
					if (name === id) {
						return {
							searchKeysGroup: (o: unknown, i: number, s: Shaping, partitions: number[], width: number) => {
								groups.push(s);
								return engine.searchKeysGroup(o, i, s, partitions, width);
							},
						};
					}
					const m = /^engine-(.+)-p(\d+)$/.exec(name as string) as RegExpExecArray;
					return sibling(m[1] as string, Number(m[2]));
				},
			},
		};
		const live = JSON.stringify(pushed);
		const storage = {
			sql: {
				exec: (query: string) => ({
					toArray: () => (query.trim().startsWith("SELECT json FROM live_manifest") ? [{ json: live }] : []),
				}),
			},
		};
		engine = new SearchEngine({ waitUntil: () => {}, storage, id } as never, env as never) as never;
		const page = async (opts: unknown = OPTS) => {
			const got = await engine.gatherScryfallSearch(opts, "https://x");
			return { total: got.totalCards, bytes: new TextDecoder().decode(got.cardsBytes) };
		};
		return { engine, asks, encodings, groups, page };
	}

	const WHOLE = {
		total: WIDTH,
		bytes: `[${Array.from({ length: WIDTH }, (_, p) => new TextDecoder().decode(row(p))).join(",")}]`,
	};
	const realWarn = console.warn;
	let restoreHedge = () => {};
	beforeEach(() => {
		resetGatherHealthForTests();
		resetSiblingMemoryForTests();
		// No call is late unless a test makes it so.
		restoreHedge = setSiblingHedgeForTests({ enabled: false, crossRegion: false });
		Object.assign(lz4Runs, { encoded: 0, decoded: 0 });
		console.warn = () => {};
	});
	afterEach(() => {
		console.warn = realWarn;
		restoreHedge();
		gatherStore = null;
		resetGatherHealthForTests();
		resetSiblingMemoryForTests();
	});

	test("eleven frames, decoded once each, the same page; its own partition is never encoded", async () => {
		const { asks, encodings, page } = twelve();
		expect(await page()).toEqual(WHOLE);
		expect(asks.map((a) => a.shaping.accept)).toEqual(Array(WIDTH - 1).fill(REPLY_LZ4));
		expect(encodings).toEqual(Array(WIDTH - 1).fill(REPLY_LZ4));
		expect(lz4Runs).toEqual({ encoded: WIDTH - 1, decoded: WIDTH - 1 });
	});

	test("beside siblings on a build from before LZ4: they answer raw, and the page is the same", async () => {
		const { encodings, page } = twelve({ preLz4: [2, 5, 11] });
		expect(await page()).toEqual(WHOLE);
		expect(encodings.filter((e) => e === undefined)).toHaveLength(3);
		expect(lz4Runs.decoded).toBe(WIDTH - 4);
	});

	test("a second page and a /search page are asked as they always were", async () => {
		const { engine, asks, page } = twelve();
		await page({ ...OPTS, offset: 1 });
		await engine.gatherSearchAsJson(OPTS, "rows");
		expect(asks).toHaveLength(2 * (WIDTH - 1));
		expect(asks.some((a) => "accept" in a.shaping)).toBe(false);
	});

	test("a CSV page's narrow rows are asked raw, and none of them is encoded", async () => {
		cardWriter = (rowJson) => rowJson;
		try {
			const { engine, asks } = twelve();
			const envelope = { csv: true, pretty: false, pageOffset: 0, noMatchDetails: "", beyondEndDetails: "" };
			const body = JSON.stringify({ call: "cards2", opts: OPTS, baseUrl: "https://x", cache: {}, envelope });
			const page = await engine.fetch(new Request("https://engine/engine/payload", { method: "POST", body }));
			expect(page.status).toBe(200);
			expect(asks.map((a) => a.shaping.shape)).toEqual(Array(WIDTH - 1).fill("rows"));
			expect(asks.some((a) => "accept" in a.shaping)).toBe(false);
			expect((await page.text()).trim().split("\n")).toHaveLength(1 + WIDTH);
			expect(lz4Runs).toEqual({ encoded: 0, decoded: 0 });
		} finally {
			cardWriter = null;
		}
	});

	test("a cold gather's second invocation offers it for its six siblings and relays their frames undecoded", async () => {
		const { asks, encodings, groups, page } = twelve({ cold: true });
		expect(await page()).toEqual(WHOLE);
		expect(groups).toEqual([{ shape: "cards", baseUrl: "https://x", accept: REPLY_LZ4 }]);
		expect(asks.map((a) => a.shaping.accept)).toEqual(Array(WIDTH - 1).fill(REPLY_LZ4));
		expect(encodings).toEqual(Array(WIDTH - 1).fill(REPLY_LZ4));
		expect(lz4Runs).toEqual({ encoded: WIDTH - 1, decoded: WIDTH - 1 });
	});

	test("a list or names gather answered from another build decodes nothing of it, then asks every partition", async () => {
		namesIndexAnswer = [1, 2];
		try {
			const name = JSON.stringify({
				node_type: "CardBinaryOperatorNode",
				kwargs: { op: ":", lhs: { node_type: "CardAttributeNode", kwargs: { attribute_name: "card_name" } } },
			});
			for (const [cold, chosen] of [
				// Cold: an object already holding another build than the list's does not try the list.
				[true, { gatherPartitions: { build: "8", partitions: [1, 2] } }],
				[false, { filterTreeJson: name, namesBuild: "8" }],
			] as const) {
				Object.assign(lz4Runs, { encoded: 0, decoded: 0 });
				resetSiblingMemoryForTests();
				const { asks, page } = twelve({ cold });
				expect(await page({ ...OPTS, ...chosen })).toEqual(WHOLE);
				expect(asks).toHaveLength(2 + WIDTH - 1);
				expect(lz4Runs).toEqual({ encoded: 2 + WIDTH - 1, decoded: WIDTH - 1 });
			}
		} finally {
			namesIndexAnswer = null;
		}
	});

	test("a measured gather reports the bytes that crossed, and the rows as decoded (gather-telemetry.ts)", async () => {
		const everySibling = Array.from({ length: WIDTH - 1 }, (_, i) => i + 1);
		const measured = async (preLz4: number[]) => {
			const { engine } = twelve({ preLz4 });
			const got = await engine.gatherScryfallSearch({ ...OPTS, measureGather: true }, "https://x");
			expect(new TextDecoder().decode(got.cardsBytes)).toBe(WHOLE.bytes);
			return Object.fromEntries((got.gatherReport ?? "").split(" ").map((f) => f.split("="))) as Record<string, string>;
		};
		const [raw, framed] = [await measured(everySibling), await measured([])];
		const rows = Array.from({ length: WIDTH - 1 }, (_, i) => row(i + 1).byteLength).reduce((a, b) => a + b);
		expect([raw.inline_bytes, framed.inline_bytes]).toEqual([String(rows), String(rows)]);
		expect(Number(raw.key_bytes)).toBeGreaterThan(rows);
		expect(Number(framed.key_bytes)).toBeLessThan(rows / 10);
	});

	describe("asked at a width the store turns out not to have", () => {
		const FIVE = { ...MANIFEST, card_count: 5, partition_count: 5, partitions: MANIFEST.partitions.slice(0, 5) };

		test("nothing of that pass is decoded, so a bad frame in it cannot stop the gather at the right width", async () => {
			for (const damaged of [0, 1]) {
				Object.assign(lz4Runs, { encoded: 0, decoded: 0 });
				resetSiblingMemoryForTests();
				const { asks, page } = twelve({ cold: true, pushed: FIVE, damaged });
				expect(await page()).toEqual(WHOLE);
				expect(asks).toHaveLength(4 + WIDTH - 1);
				expect(lz4Runs).toEqual({ encoded: 4 + WIDTH - 1, decoded: WIDTH - 1 });
			}
		});

		test("a store that is back at the first width by the next look is gathered again, not answered empty", async () => {
			const { asks, page } = twelve({ cold: true, pushed: FIVE });
			let looks = 0;
			Object.defineProperty(gatherStore, "manifest", { get: () => (looks++ === 0 ? MANIFEST : FIVE) });
			expect((await page()).total).toBe(5);
			expect(asks).toHaveLength(2 * 4);
			expect(lz4Runs.decoded).toBe(4);
		});

		test("at the right width a bad frame still fails the search", async () => {
			await expect(twelve({ damaged: 1 }).page()).rejects.toThrow("reply_lz4_decode");
		});
	});

	test("a late sibling's hedge and the neighbour's copy are offered it too, and one answer is decoded", async () => {
		restoreHedge();
		restoreHedge = setSiblingHedgeForTests({
			enabled: true,
			crossRegion: true,
			floorMs: 5,
			wakingFloorMs: 5,
			crossAfterMs: 5,
		});
		const { asks, page } = twelve({ stuck: 4 });
		expect(await page()).toEqual(WHOLE);
		await new Promise((resolve) => setTimeout(resolve, 80));
		const toFour = asks.filter((a) => a.to.endsWith(":4"));
		expect(toFour.map((a) => a.to)).toContain("apac-se:4");
		expect(toFour.length).toBeGreaterThan(1);
		expect(toFour.every((a) => a.shaping.accept === REPLY_LZ4)).toBe(true);
		expect(lz4Runs.decoded).toBe(WIDTH - 1);
	});

	test("a partition answers searchKeys with a labelled frame only when asked for one", async () => {
		const { engine } = twelve();
		const asked = await engine.searchKeys(OPTS, 1, { shape: "cards", baseUrl: "", accept: REPLY_LZ4 });
		expect(asked.encoding).toBe(REPLY_LZ4);
		expect(Bun.deepEquals(lz4Codec.decode(asked.packed), packet(0, 1))).toBe(true);
		for (const [inline, shaping] of [
			[1, { shape: "cards", baseUrl: "" }],
			[1, undefined],
			[0, { shape: "cards", baseUrl: "", accept: REPLY_LZ4 }],
			[1, { shape: "rows", baseUrl: "", accept: REPLY_LZ4 }],
		] as const) {
			const raw = await engine.searchKeys(OPTS, inline, shaping);
			expect("encoding" in raw).toBe(false);
			expect(raw.packed).toEqual(packet(0, inline));
		}
	});
});
