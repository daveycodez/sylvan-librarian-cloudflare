// The per-route RPC-count table (plan B5), pinned.
//
// Partitioned serving's cost model is the NUMBER of partition objects each route
// touches, and nothing at runtime asserts it: a fan-out sneaking into a route
// that should make one RPC would be invisible in results and only show up as N×
// duration on the meters. So the table in partitioned-engine.ts's header is a
// contract, and this file is where it is enforced — a fake engine per partition
// counts every call.

import { afterEach, describe, expect, test } from "bun:test";
import {
	type CatalogPart,
	type CatalogReply,
	catalogReply,
	mergeCatalogParts,
	sumCounts,
} from "../../src/engine/catalog-tables";
import { encodeOracleTagPartitions, OracleTagPartitions } from "../../src/engine/oracle-tag-partitions";
import { gatherPartitionOf, partitionOfOracleId } from "../../src/engine/partition";
import {
	beatsExactRank,
	catalogCacheUrl,
	firstDecided,
	mergeAutocomplete,
	nameReplySettles,
	PartitionedEngine,
	raceFuzzyCandidates,
	resetCatalogMemoForTests,
	setCatalogJoinForTests,
} from "../../src/engine/partitioned-engine";
import { type AlreadyWaited, EngineCallTimeoutError, type RemoteEngine } from "../../src/engine/remote-engine";
import {
	buildRoutingFilter,
	externalIdKey,
	illustrationIdKey,
	nameKey,
	ROUTING_FEATURE_NAME_KEYS,
	ROUTING_FEATURE_NAME_SERVED_PAIRS,
	ROUTING_FEATURE_NAME_TIERS,
	RoutingFilter,
	scryfallIdKey,
	setNumberKey,
} from "../../src/engine/routing-filter";
import { type CollectionBatch, type NameRank, StaleModulusError, type StoreManifest } from "../../src/engine/types";

const N = 4;

const utf8 = new TextDecoder();
const cardBytes = (card: Record<string, unknown> | null): Uint8Array | null =>
	card === null ? null : new TextEncoder().encode(JSON.stringify(card));
const cardOf = (bytes: Uint8Array | null): unknown => (bytes === null ? null : JSON.parse(utf8.decode(bytes)));

/** Every manifest is its own store generation: the engine's per-generation caches (extras sets,
 * catalog counts) are module-scoped, so a shared key would let one test's fan-out answer for
 * the next. The partition keys and built_at stay fixed — nothing here parses the top-level key. */
let generation = 0;

function manifestOf(n: number): StoreManifest {
	generation += 1;
	return {
		store_key: `card-store-v1-100-g${generation}.store`,
		built_at: "100",
		card_count: 40,
		printing_count: 100,
		upstream_commit: "abc",
		format_version: 1,
		store_bytes: 1000,
		chunk_count: n,
		partition_count: n,
		partition_hash: "fnv1a64/oracle_id/v1",
		partitions: Array.from({ length: n }, (_, k) => ({
			store_key: `card-store-v1-100-p${k}.store`,
			store_bytes: 1000 / n,
			chunk_count: 1,
			card_count: 10,
			printing_count: 25,
		})),
	};
}

/** One fake partition client: counts calls, answers what the test tells it to. */
function fakeRemote(partition: number, calls: string[], answers: Record<string, unknown> = {}) {
	const count = (name: string) => calls.push(`${name}:${partition}`);
	const val = <T>(name: string, fallback: T): T => (name in answers ? (answers[name] as T) : fallback);
	return {
		gatherSearchAsObjects: async () => {
			count("gatherSearchAsObjects");
			return { totalCards: 1, cards: [] };
		},
		gatherSearchAsJson: async () => {
			count("gatherSearchAsJson");
			return { totalCards: 1, cardsBytes: new Uint8Array(), rowCount: 0 };
		},
		gatherScryfallSearch: async () => {
			count("gatherScryfallSearch");
			return { totalCards: 1, cardsBytes: new Uint8Array(), rowCount: 0 };
		},
		searchCardsAsObjects: async (_opts: unknown, pinned?: number) => {
			count(`searchCardsAsObjects[${pinned ?? "-"}]`);
			if (answers.staleModulus) throw new StaleModulusError("cut at another count");
			return { totalCards: val("totalCards", 1), cards: [] };
		},
		searchCardsAsJson: async (_opts: unknown, _shape: unknown, pinned?: number) => {
			count(`searchCardsAsJson[${pinned ?? "-"}]`);
			return { totalCards: val("totalCards", 1), cardsBytes: new Uint8Array(), rowCount: 0 };
		},
		scryfallSearch: async (_opts: unknown, _base: unknown, pinned?: number) => {
			count(`scryfallSearch[${pinned ?? "-"}]`);
			return { totalCards: val("totalCards", 1), cardsBytes: new Uint8Array(), rowCount: 0 };
		},
		scryfallSearchPage: async (_o: unknown, _b: unknown, _e: unknown, _c: unknown, call = "cards", pinned?: number) => {
			count(`scryfallSearchPage[${call}${pinned === undefined ? "" : `,${pinned}`}]`);
			if (answers.staleModulus) throw new StaleModulusError("cut at another count");
			count("scryfallSearchPage");
			return new Response("{}");
		},
		// An object on the code before `catalogTables`, unless the test says what it answers.
		catalogTables: async () => {
			count("catalogTables");
			const reply = answers.catalogTables as (() => Promise<unknown>) | undefined;
			if (!reply) throw new TypeError('The RPC receiver does not implement the method "catalogTables".');
			return reply();
		},
		catalogPart: async () => {
			count("catalogPart");
			return {
				storeKey: val<string | undefined>("storeKey", `card-store-v1-100-g${generation}.store`),
				types: val("types", { creature: 1 }),
				keywords: val("keywords", { flying: 2 }),
				setsWithExtras: val("setsWithExtras", ["lea"]),
			};
		},
		cardCount: async () => {
			count("cardCount");
			return 10;
		},
		randomCardsAsObjects: async () => {
			count("randomCardsAsObjects");
			return [];
		},
		randomCardsAsJson: async () => {
			count("randomCardsAsJson");
			return { totalCards: 0, cardsBytes: new Uint8Array(), rowCount: 0 };
		},
		scryfallCardById: async () => {
			count("scryfallCardById");
			return val<Record<string, unknown> | null>("cardById", null);
		},
		scryfallCardByExternalId: async () => {
			count("scryfallCardByExternalId");
			return null;
		},
		scryfallFirstOfEach: async (filters: string[]) => {
			count("scryfallFirstOfEach");
			return filters.map(() => val<Record<string, unknown> | null>("firstOfEach", null));
		},
		scryfallFuzzyName: async () => {
			count("scryfallFuzzyName");
			return val("fuzzy", { status: "miss", card: null });
		},
		fuzzyCandidates: async () => {
			count("fuzzyCandidates");
			return val("candidates", []);
		},
		scryfallExactName: async () => {
			count("scryfallExactName");
			return val<Record<string, unknown> | null>("exact", null);
		},
		scryfallExactNameProbe: async () => {
			count("scryfallExactNameProbe");
			// The same answers the rank and the card give, in one reply; `present` overrides whether
			// this partition holds the name at all (defaults to "it answered").
			const rank = val<NameRank | null>("exactRank", "exact" in answers ? [3, "", 1, 0] : null);
			return {
				rank,
				present: val<boolean>("present", rank !== null),
				card: rank === null ? null : val<Record<string, unknown> | null>("exact", null),
			};
		},
		scryfallExactNameRank: async () => {
			count("scryfallExactNameRank");
			// A partition that can answer ranks; `exactRank` overrides the tier/score so a test
			// can make a LATER partition win.
			return val<NameRank | null>("exactRank", "exact" in answers ? [3, "", 1, 0] : null);
		},
		scryfallAutocomplete: async (_prefix: string, _limit: number, includeExtras = false) => {
			count("scryfallAutocomplete");
			// A partition asked with the flag answers its extras too (`namesWithExtras`).
			return includeExtras && "namesWithExtras" in answers
				? val<string[]>("namesWithExtras", [])
				: val<string[]>("names", []);
		},
		scryfallAutocompleteNames: async (prefix: string, limit: number, includeExtras = false) => {
			count("scryfallAutocompleteNames");
			// `namesFails` models an object that cannot answer from names: on the build before n8
			// (no such method) or with the blob gone from KV.
			if (answers.namesFails) throw new Error("no such method: scryfallAutocompleteNames");
			return val<string[]>("wholeCorpus", [`${prefix}:${limit}${includeExtras ? ":extras" : ""}`]);
		},
		scryfallNamesContaining: async () => {
			count("scryfallNamesContaining");
			return val<Record<string, unknown>[]>("containing", []);
		},
		scryfallCollectionBatch: async (batch: CollectionBatch) => {
			// The sub-batch's shape rides in the call record: which keys, and whether the trees
			// and names came along.
			const keys = batch.keys.map((k) => String(k.id)).join(",");
			count(`scryfallCollectionBatch[${keys}|t${batch.trees.length}|n${batch.names.length}]`);
			// `byKey` maps a key's id to this partition's card; `firstOfEach` answers every tree;
			// `collectionRanks` ranks each name and `collectionCard` is its local winner.
			const held = val<Record<string, Record<string, unknown>>>("byKey", {});
			const ranks = val<(NameRank | null)[]>("collectionRanks", []);
			const tree = val<Record<string, unknown> | null>("firstOfEach", null);
			// `byTree` answers per tree string, for a test that needs the English tree to miss.
			const byTree = val<Record<string, Record<string, unknown>> | null>("byTree", null);
			const card = val<Record<string, unknown> | null>("collectionCard", null);
			// `rankByName` ranks a name by its folded text — for the routed tests, where a partition is
			// sent only some of the names, so position is not identity; `presentNames` are the names
			// this partition holds even where it ranks none.
			const byName = val<Record<string, NameRank | null> | null>("rankByName", null);
			const present = val<string[]>("presentNames", []);
			const nameRanks = batch.names.map((n, i) => (byName ? (byName[n.folded] ?? null) : (ranks[i] ?? null)));
			const namePresent = batch.names.map((n, i) => nameRanks[i] !== null || present.includes(n.folded));
			// x47: `holders` is the names index beside this object — folded name → the partitions holding
			// it, a name it does not list held nowhere; absent, the object has no index (or is on the
			// build before x47) and says nothing. As the DO does, it locates only the routed names its
			// reply does not settle.
			const holders = val<Record<string, number[]> | null>("holders", null);
			const unsettled = (holders === null ? [] : (batch.locate ?? []))
				.filter(
					({ at, hint }) =>
						!nameReplySettles(hint, nameRanks[at] ?? null, batch.presence ? namePresent[at] === true : false),
				)
				.map(({ at }) => at);
			if (unsettled.length > 0) count(`located[${unsettled.map((at) => batch.names[at]?.folded).join(",")}]`);
			return {
				keys: batch.keys.map((k) => cardBytes(held[String(k.id)] ?? null)),
				trees: batch.trees.map((t) => cardBytes(byTree ? (byTree[t] ?? null) : tree)),
				names: nameRanks.map((rank, i) =>
					rank === null ? null : cardBytes(byName ? { p: partition, name: batch.names[i]?.folded } : card),
				),
				nameRanks,
				...(batch.presence ? { namePresent } : {}),
				...(unsettled.length > 0 && holders !== null
					? {
							nameHolders: {
								builtAt: val<string>("holdersBuiltAt", "100"),
								holders: batch.names.map((n, at) => (unsettled.includes(at) ? (holders[n.folded] ?? []) : null)),
							},
						}
					: {}),
				// x58: `answeredFrom` is what this object says wrote its reply; absent, it says nothing.
				...(answers.answeredFrom ? { answeredFrom: answers.answeredFrom } : {}),
			};
		},
	} as unknown as RemoteEngine;
}

function build(
	perPartition: Record<number, Record<string, unknown>> = {},
	reread?: () => Promise<StoreManifest | null>,
	routing?: RoutingFilter | null,
	manifest: StoreManifest = manifestOf(N),
) {
	const calls: string[] = [];
	const engine = new PartitionedEngine(
		(p) => fakeRemote(p, calls, perPartition[p] ?? {}),
		manifest,
		reread ?? (async () => manifestOf(N)),
		routing ?? null,
	);
	const of = (name: string) => calls.filter((c) => c.startsWith(`${name}:`));
	return { engine, calls, of };
}

const OPTS = {
	filterTreeJson: '{"t":"goblin"}',
	unique: "printing",
	prefer: "default",
	orderby: "name",
	direction: "asc",
	limit: 10,
	offset: 0,
	fields: ["name"],
};

describe("search and listing make ONE isolate RPC, to the gather", () => {
	test("searchCardsAsObjects", async () => {
		const { engine, of } = build();
		await engine.searchCardsAsObjects(OPTS);
		expect(of("gatherSearchAsObjects").length).toBe(1);
	});

	test("searchCardsAsJson", async () => {
		const { engine, of } = build();
		await engine.searchCardsAsJson(OPTS, "rows");
		expect(of("gatherSearchAsJson").length).toBe(1);
	});

	test("scryfallSearch and the whole-page transport", async () => {
		const { engine, of, calls } = build();
		await engine.scryfallSearch(OPTS, "https://x");
		await engine.scryfallSearchPage(OPTS, "https://x", { pretty: false, pageOffset: 0, noMatchDetails: "" }, {});
		expect(of("gatherScryfallSearch").length).toBe(1);
		expect(of("scryfallSearchPage").length).toBe(1);
		// Two RPCs; the third entry is the fake recording the page call's kind.
		expect(calls.filter((c) => !c.startsWith("scryfallSearchPage[")).length).toBe(2);
	});

	describe("a query pinned to one oracle id", () => {
		const oracleId = "aa686c34-cf28-4d4a-bcef-5a34cccdbf87";
		const pinnedOpts = {
			...OPTS,
			filterTreeJson: JSON.stringify({
				node_type: "CardBinaryOperatorNode",
				kwargs: {
					lhs: { node_type: "CardAttributeNode", kwargs: { attribute_name: "oracle_id" } },
					op: ":",
					rhs: { node_type: "StringValueNode", kwargs: { value: oracleId } },
				},
			}),
		};
		const owner = partitionOfOracleId(oracleId, N);

		test("goes to the owning partition's own store, once, carrying this isolate's N", async () => {
			const { engine, calls, of } = build();
			await engine.scryfallSearchPage(
				pinnedOpts,
				"https://x",
				{ pretty: false, pageOffset: 0, noMatchDetails: "" },
				{},
			);
			await engine.scryfallSearch(pinnedOpts, "https://x");
			await engine.searchCardsAsObjects(pinnedOpts);
			await engine.searchCardsAsJson(pinnedOpts, "rows");
			expect(calls).toContain(`scryfallSearchPage[cards,${N}]:${owner}`);
			expect(calls).toContain(`scryfallSearch[${N}]:${owner}`);
			expect(calls).toContain(`searchCardsAsObjects[${N}]:${owner}`);
			expect(calls).toContain(`searchCardsAsJson[${N}]:${owner}`);
			for (const gather of ["gatherScryfallSearch", "gatherSearchAsObjects", "gatherSearchAsJson"]) {
				expect(of(gather)).toEqual([]);
			}
			expect(calls.filter((c) => c.includes("[cards2"))).toEqual([]);
			expect(engine.pinnedAnswer).toBe(true);
		});

		test("an unpinned query still gathers", async () => {
			const { engine, calls } = build();
			await engine.scryfallSearchPage(OPTS, "https://x", { pretty: false, pageOffset: 0, noMatchDetails: "" }, {});
			expect(calls.some((c) => c.startsWith("scryfallSearchPage[cards2]"))).toBe(true);
			expect(calls.some((c) => c.startsWith("scryfallSearchPage[cards,"))).toBe(false);
			expect(engine.pinnedAnswer).toBe(false);
		});

		test("a partition cut at another count refuses, and the gather answers instead", async () => {
			const { engine, calls, of } = build({ [owner]: { staleModulus: true } });
			await engine.searchCardsAsObjects(pinnedOpts);
			expect(calls).toContain(`searchCardsAsObjects[${N}]:${owner}`);
			expect(of("gatherSearchAsObjects").length).toBe(1);
			// Asked of the owner, answered by the gather: not a pinned answer.
			expect(engine.pinnedAnswer).toBe(false);
			await engine.scryfallSearchPage(
				pinnedOpts,
				"https://x",
				{ pretty: false, pageOffset: 0, noMatchDetails: "" },
				{},
			);
			expect(calls.some((c) => c.startsWith("scryfallSearchPage[cards2]"))).toBe(true);
		});
	});

	test("the same query always picks the same gather partition", async () => {
		const a = build();
		const b = build();
		await a.engine.searchCardsAsObjects(OPTS);
		await b.engine.searchCardsAsObjects(OPTS);
		expect(a.calls).toEqual(b.calls);
	});
});

describe("point routes", () => {
	test("scryfall_id-keyed: N parallel, first non-null", async () => {
		const { engine, of } = build({ 2: { cardById: { name: "Hit" } } });
		const card = await engine.scryfallCardById("some-uuid", "https://x");
		expect(card).toEqual({ name: "Hit" });
		expect(of("scryfallCardById").length).toBe(N);
	});

	test("external ids: N", async () => {
		const { engine, of } = build();
		await engine.scryfallCardByExternalId("multiverse", 42, "https://x");
		expect(of("scryfallCardByExternalId").length).toBe(N);
	});

	test("random: ONE RPC, weighted by card_count", async () => {
		const { engine, of } = build();
		await engine.randomCardsAsObjects(1, ["name"]);
		expect(of("randomCardsAsObjects").length).toBe(1);
	});
});

/** A promise the test settles by hand — a partition that has not answered YET. */
function deferred<T>() {
	let resolve: (value: T) => void = () => {};
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

/** Whether `promise` has settled once the microtasks queued so far have run. */
async function settledYet(promise: Promise<unknown>): Promise<boolean> {
	let done = false;
	const mark = () => {
		done = true;
	};
	promise.then(mark, mark);
	for (let i = 0; i < 10; i++) await Promise.resolve();
	return done;
}

/** A partition that never answers: the object the 35s deadline was waiting on. */
const NEVER = new Promise<never>(() => {});

describe("a point lookup's fan-out answers when its answer is DECIDED, not when the slowest partition does", () => {
	// DeckGen, 2026-09-25: `/cards/plst/MMA-154` fanned out to ten weur partitions because its fresh
	// isolate's routing filter arrived 144ms after ROUTING_WAIT_MS. The owner answered in 258ms; the
	// request 500'd at +35.000s on a partition that never answered. `/cards/m13/54`, 20:39, likewise.

	describe("firstDecided", () => {
		test("lowest: a later partition's answer waits on the earlier ones, then wins over the ones after it", async () => {
			const p0 = deferred<string | null>();
			const decided = firstDecided([p0.promise, Promise.resolve("p1"), NEVER], "lowest");
			expect(await settledYet(decided)).toBe(false);
			p0.resolve(null);
			expect(await decided).toBe("p1");
		});

		test("lowest: the lower of two answers wins, whichever arrives first", async () => {
			const p0 = deferred<string | null>();
			const decided = firstDecided([p0.promise, Promise.resolve("p1")], "lowest");
			p0.resolve("p0");
			expect(await decided).toBe("p0");
		});

		test("lowest: a failure BEFORE the answer fails the lookup; one after it does not", async () => {
			const boom = new EngineCallTimeoutError("engine RPC did not answer within 35000ms");
			await expect(firstDecided([Promise.reject(boom), Promise.resolve("p1")], "lowest")).rejects.toBe(boom);
			expect(await firstDecided([Promise.resolve(null), Promise.resolve("p1"), Promise.reject(boom)], "lowest")).toBe(
				"p1",
			);
		});

		test("sole: the first answer wins while other partitions are still out", async () => {
			expect(await firstDecided([NEVER, NEVER, Promise.resolve("owner"), NEVER], "sole")).toBe("owner");
		});

		test("sole: a failure elsewhere does not fail an answer that arrives later", async () => {
			const owner = deferred<string | null>();
			const decided = firstDecided([Promise.reject(new Error("Network connection lost.")), owner.promise], "sole");
			expect(await settledYet(decided)).toBe(false);
			owner.resolve("owner");
			expect(await decided).toBe("owner");
		});

		test("a miss is reported only when EVERY partition answered null; a failure then is the error, not a 404", async () => {
			expect(await firstDecided([Promise.resolve(null), Promise.resolve(null)], "sole")).toBeNull();
			expect(await firstDecided([Promise.resolve(null), Promise.resolve(null)], "lowest")).toBeNull();
			const boom = new Error("Network connection lost.");
			await expect(firstDecided([Promise.resolve(null), Promise.reject(boom)], "sole")).rejects.toBe(boom);
			expect(await settledYet(firstDecided([Promise.resolve(null), NEVER], "sole"))).toBe(false);
			expect(await firstDecided([], "sole")).toBeNull();
		});
	});

	/** A partitioned engine with some partitions' methods replaced (a hang, a failure). */
	function buildWith(
		perPartition: Record<number, Record<string, unknown>>,
		overrides: Record<number, Record<string, () => Promise<unknown>>>,
		routing: RoutingFilter | null = null,
	) {
		return new PartitionedEngine(
			(p) => ({ ...fakeRemote(p, [], perPartition[p] ?? {}), ...(overrides[p] ?? {}) }) as unknown as RemoteEngine,
			manifestOf(N),
			async () => manifestOf(N),
			routing,
		);
	}

	const k = setNumberKey("plst", "MMA-154");
	const both = [{ id: "admirers" }, { id: "admirers" }];

	test("/cards/:set/:number with no filter: the owner's card, while another partition never answers", async () => {
		const engine = buildWith({ 2: { firstOfEach: { id: "admirers" } } }, { 0: { scryfallFirstOfEach: () => NEVER } });
		expect(await engine.scryfallFirstOfEach(["en", "any"], "https://x", k)).toEqual(both);
	});

	test("/cards/:set/:number with no filter: a partition that fails does not fail the owner's answer", async () => {
		const engine = buildWith(
			{ 3: { firstOfEach: { id: "admirers" } } },
			{ 1: { scryfallFirstOfEach: () => Promise.reject(new EngineCallTimeoutError("did not answer")) } },
		);
		expect(await engine.scryfallFirstOfEach(["en", "any"], "https://x", k)).toEqual(both);
	});

	test("/cards/:set/:number: a hinted miss's fan-out answers the same way", async () => {
		const engine = buildWith(
			{ 3: { firstOfEach: { id: "admirers" } } },
			{ 2: { scryfallFirstOfEach: () => NEVER } },
			filterOf([{ key: k, partition: 1 }]),
		);
		expect(await engine.scryfallFirstOfEach(["en", "any"], "https://x", k)).toEqual(both);
	});

	test("/cards/:set/:number: with no card anywhere and a partition failed, the failure is the answer, never a 404", async () => {
		const boom = new EngineCallTimeoutError("did not answer");
		const engine = buildWith({}, { 1: { scryfallFirstOfEach: () => Promise.reject(boom) } });
		await expect(engine.scryfallFirstOfEach(["en", "any"], "https://x", k)).rejects.toBe(boom);
	});

	test("a bare id keeps the LOWEST answer: a partition after it never answering does not matter", async () => {
		const engine = buildWith({ 1: { cardById: { name: "Hit" } } }, { 3: { scryfallCardById: () => NEVER } });
		expect(await engine.scryfallCardById("some-uuid", "https://x")).toEqual({ name: "Hit" });
	});

	test("a bare id still waits on a partition BEFORE its answer, which could hold the lower copy", async () => {
		const p0 = deferred<Record<string, unknown> | null>();
		const engine = buildWith({ 2: { cardById: { name: "Upper" } } }, { 0: { scryfallCardById: () => p0.promise } });
		const answer = engine.scryfallCardById("some-uuid", "https://x");
		expect(await settledYet(answer)).toBe(false);
		p0.resolve({ name: "Lower" });
		expect(await answer).toEqual({ name: "Lower" });
	});
});

/** A routing filter placing the given ids, built at the fake manifest's identity. */
function filterOf(entries: { key: string; partition: number }[], features = 0): RoutingFilter {
	const bytes = buildRoutingFilter(
		entries,
		{
			builtAt: "100",
			partitionCount: N,
			partitionHash: "fnv1a64/oracle_id/v1",
		},
		features,
	);
	const parsed = RoutingFilter.parse(bytes, {
		builtAt: "100",
		partitionCount: N,
		partitionHash: "fnv1a64/oracle_id/v1",
	});
	if ("reason" in parsed) throw new Error(parsed.reason);
	return parsed.filter;
}

describe("a fresh isolate waits briefly for the colo's filter (backlog n1)", () => {
	const CARD = "0001c639-8bd0-426f-89cb-4ca61f3cc054";
	function waiting(answer: RoutingFilter | null, perPartition: Record<number, Record<string, unknown>> = {}) {
		const calls: string[] = [];
		let asked = 0;
		const engine = new PartitionedEngine(
			(p) => fakeRemote(p, calls, perPartition[p] ?? {}),
			manifestOf(N),
			async () => manifestOf(N),
			null,
			async () => {
				asked += 1;
				return answer;
			},
		);
		return { engine, calls, asked: () => asked };
	}

	test("the first routed lookup takes the colo's filter and asks ONE partition", async () => {
		const routing = filterOf([{ key: scryfallIdKey(CARD), partition: 2 }]);
		const { engine, calls, asked } = waiting(routing, { 2: { cardById: { name: "Hit" } } });
		expect(await engine.scryfallCardById(CARD, "https://x")).toEqual({ name: "Hit" });
		expect(calls).toEqual(["scryfallCardById:2"]);
		// Once per request: a second routed lookup reuses what the first one got.
		await engine.scryfallCardById(CARD, "https://x");
		expect(asked()).toBe(1);
	});

	test("an empty wait (the colo had no copy in time) fans out exactly as before, and is not retried", async () => {
		const { engine, calls, asked } = waiting(null);
		await engine.scryfallCardById(CARD, "https://x");
		expect(calls.length).toBe(N);
		await engine.scryfallCardById(CARD, "https://x");
		expect(asked()).toBe(1);
	});

	test("a route the filter cannot help never waits", async () => {
		const { engine, asked } = waiting(filterOf([]));
		await engine.searchCardsAsJson(OPTS, "rows");
		expect(asked()).toBe(0);
	});
});

describe("the routing filter collapses the bare-id fan-out", () => {
	const CARD = "0001c639-8bd0-426f-89cb-4ca61f3cc054";
	const ART = "7eb65d52-deea-4693-9111-9f95a3b0c915";

	test("a known scryfall_id costs ONE RPC, to the partition the filter names", async () => {
		const routing = filterOf([{ key: scryfallIdKey(CARD), partition: 2 }]);
		const { engine, of, calls } = build({ 2: { cardById: { name: "Hit" } } }, undefined, routing);
		expect(await engine.scryfallCardById(CARD, "https://x")).toEqual({ name: "Hit" });
		expect(of("scryfallCardById")).toEqual(["scryfallCardById:2"]);
		expect(calls.length).toBe(1);
	});

	test("external ids collapse the same way", async () => {
		const routing = filterOf([{ key: externalIdKey("multiverse", 634752), partition: 1 }]);
		const { engine, of } = build({ 1: {} }, undefined, routing);
		// The partition answers null here, so this is the WORST case — see the fallback test below
		// for what that costs.
		await engine.scryfallCardByExternalId("multiverse", 634752, "https://x");
		expect(of("scryfallCardByExternalId")[0]).toBe("scryfallCardByExternalId:1");
	});

	test("a hint that comes back empty falls back to the REST — never more than the fan-out", async () => {
		// The filter names partition 0; the card is actually in 3. This is what an id
		// the filter never saw looks like from the inside, and the answer must still
		// be the fan-out's answer.
		const routing = filterOf([{ key: scryfallIdKey(CARD), partition: 0 }]);
		const { engine, of } = build({ 3: { cardById: { name: "Elsewhere" } } }, undefined, routing);
		expect(await engine.scryfallCardById(CARD, "https://x")).toEqual({ name: "Elsewhere" });
		const asked = of("scryfallCardById");
		expect(asked.length).toBe(N);
		expect(asked[0]).toBe("scryfallCardById:0");
		expect(new Set(asked).size).toBe(N);
	});

	test("an unknown id whose nibble names no partition skips straight to the fan-out", async () => {
		// 4 partitions, 16 nibble values: most garbage lands outside the range and is
		// recognised as garbage without spending an RPC on it. Whichever way this
		// particular id falls, the total must not exceed N.
		const routing = filterOf([{ key: scryfallIdKey(ART), partition: 1 }]);
		const { engine, of } = build({}, undefined, routing);
		expect(await engine.scryfallCardById(CARD, "https://x")).toBeNull();
		expect(of("scryfallCardById").length).toBeLessThanOrEqual(N);
	});

	test("with no filter at all the routes fan out exactly as before", async () => {
		const { engine, of } = build({ 2: { cardById: { name: "Hit" } } }, undefined, null);
		expect(await engine.scryfallCardById(CARD, "https://x")).toEqual({ name: "Hit" });
		expect(of("scryfallCardById").length).toBe(N);
	});
});

describe("the key-shaped collection identifiers are ONE batch per partition asked", () => {
	// oracle_id, illustration_id, mtgo_id and multiverse_id used to be resolved one RPC per
	// identifier — 75 x N Durable Object requests for a batch of misses. They ride
	// scryfallCollectionBatch now, which the per-kind batch methods were folded into.
	const ext = (id: number) => ({ kind: "external" as const, namespace: "multiverse", id });
	const keysOf = (keys: CollectionBatch["keys"]): CollectionBatch => ({ keys, trees: [], names: [] });
	const idsOf = (got: { keys: (Uint8Array | null)[] }) =>
		got.keys.map((b) => (cardOf(b) as { id: string | number } | null)?.id ?? null);

	test("hinted identifiers go to their partitions, one call each, however many there are", async () => {
		const ids = Array.from({ length: 75 }, (_, i) => 1000 + i);
		const routing = filterOf(ids.map((id, i) => ({ key: externalIdKey("multiverse", id), partition: i % 2 })));
		const held = (parity: number) =>
			Object.fromEntries(ids.filter((_, i) => i % 2 === parity).map((id) => [String(id), { id }]));
		const { engine, calls } = build({ 0: { byKey: held(0) }, 1: { byKey: held(1) } }, undefined, routing);
		expect(idsOf(await engine.scryfallCollectionBatch(keysOf(ids.map(ext)), "https://x"))).toEqual(ids);
		expect(calls.map((c) => c.slice(c.lastIndexOf(":"))).sort()).toEqual([":0", ":1"]);
	});

	test("an illustration id the filter knows is ONE call", async () => {
		const art = "7eb65d52-deea-4693-9111-9f95a3b0c915";
		const routing = filterOf([{ key: illustrationIdKey(art), partition: 3 }]);
		const { engine, calls } = build({ 3: { byKey: { [art]: { id: "art" } } } }, undefined, routing);
		const got = await engine.scryfallCollectionBatch(keysOf([{ kind: "illustration_id", id: art }]), "https://x");
		expect(idsOf(got)).toEqual(["art"]);
		expect(calls).toEqual([`scryfallCollectionBatch[${art}|t0|n0]:3`]);
	});

	test("unhinted identifiers cost the fan-out once, never per identifier", async () => {
		const ids = Array.from({ length: 75 }, (_, i) => 5000 + i);
		const { engine, calls } = build({}, undefined, filterOf([]));
		const got = await engine.scryfallCollectionBatch(keysOf(ids.map(ext)), "https://x");
		expect(got.keys.every((c) => c === null)).toBe(true);
		expect(calls.length).toBe(N);
	});

	test("without a routing filter, an unhinted id still reaches a partition round 1 asked for oracle ids", async () => {
		// The first request of every cold isolate has no filter yet. Partition p is asked for an
		// oracle id it owns; the multiverse id ALSO lives in p. The unhinted id must ride along to
		// every partition — including p — or it is reported not_found while the card exists.
		const oracleId = "aa686c34-cf28-4d4a-bcef-5a34cccdb001";
		const p = partitionOfOracleId(oracleId, N);
		const { engine, calls } = build(
			{ [p]: { byKey: { [oracleId]: { id: oracleId }, "9999": { id: 9999 } } } },
			undefined,
			null,
		);
		const got = await engine.scryfallCollectionBatch(
			keysOf([{ kind: "oracle_id", id: oracleId }, ext(9999)]),
			"https://x",
		);
		expect(idsOf(got)).toEqual([oracleId, 9999]);
		// One round: every partition asked once, none twice.
		expect(calls.length).toBe(N);
		expect(new Set(calls).size).toBe(N);
	});

	test("oracle ids group by their arithmetic owner: one call per owner", async () => {
		const oracle = (i: number) => `aa686c34-cf28-4d4a-bcef-5a34cccdb${String(i).padStart(3, "0")}`;
		const ids = Array.from({ length: 20 }, (_, i) => oracle(i));
		const owners = new Set(ids.map((id) => partitionOfOracleId(id, N)));
		const perPartition: Record<number, Record<string, unknown>> = {};
		for (const id of ids) {
			const p = partitionOfOracleId(id, N);
			perPartition[p] ??= { byKey: {} };
			(perPartition[p].byKey as Record<string, unknown>)[id] = { id };
		}
		const { engine, calls } = build(perPartition, undefined, filterOf([]));
		const got = await engine.scryfallCollectionBatch(
			keysOf(ids.map((id) => ({ kind: "oracle_id" as const, id }))),
			"https://x",
		);
		expect(idsOf(got)).toEqual(ids);
		expect(calls.length).toBe(owners.size);
	});
});

describe("a collection batch is ONE round of at most N calls", () => {
	// The route's only engine call for POST /cards/collection. Before it, a batch of names cost N
	// rank calls plus up to N materialize calls, and its {set, collector_number} identifiers and
	// ids each cost their own fan-out on top.
	const names = (...folded: string[]) => folded.map((f) => ({ folded: f, setCode: "" }));
	const sid = (id: string) => ({ kind: "scryfall_id" as const, id });
	const answer = (a: { keys: (Uint8Array | null)[]; trees: (Uint8Array | null)[]; names: (Uint8Array | null)[] }) => ({
		keys: a.keys.map(cardOf),
		trees: a.trees.map(cardOf),
		names: a.names.map(cardOf),
	});

	test("the engine names the build it is pinned to: what the route keys a kept answer on (x58)", () => {
		const { engine } = build({});
		expect(engine.storeBuild).toBe("100");
	});

	test("it collects what wrote each reply — every round's, and silence as silence (x58)", async () => {
		const from = (build: string, commit = "c1") => ({ answeredFrom: { build, commit } });
		const said = (engine: { collectionBuilds: Set<string>; collectionCommits: Set<string> }) => ({
			builds: [...engine.collectionBuilds].sort(),
			commits: [...engine.collectionCommits].sort(),
		});
		const everyone = { keys: [sid("u")], trees: [], names: names("x") };

		// Four partitions on the pinned build and one commit: one value each.
		const settled = build({ 0: from("100"), 1: from("100"), 2: from("100"), 3: from("100") });
		await settled.engine.scryfallCollectionBatch(everyone, "https://x");
		expect(said(settled.engine)).toEqual({ builds: ["100"], commits: ["c1"] });

		// One object has not swapped yet, another runs the previous commit, a third says nothing
		// (the code before x58): each is seen, and the silent one is "" in both.
		const mixed = build({ 0: from("100"), 1: from("99"), 2: from("100", "c0"), 3: {} });
		await mixed.engine.scryfallCollectionBatch(everyone, "https://x");
		expect(said(mixed.engine)).toEqual({ builds: ["", "100", "99"], commits: ["", "c0", "c1"] });

		// A REPAIR round's replies count: the hinted partition misses, and the card comes from an
		// object asked only in round two, which is the one still on the old build.
		const routing = filterOf([{ key: scryfallIdKey("a"), partition: 0 }]);
		const repaired = build(
			{ 0: from("100"), 1: from("100"), 2: { ...from("99"), byKey: { a: { id: "a" } } }, 3: from("100") },
			undefined,
			routing,
		);
		const got = await repaired.engine.scryfallCollectionBatch({ keys: [sid("a")], trees: [], names: [] }, "https://x");
		expect(answer(got).keys).toEqual([{ id: "a" }]);
		expect(repaired.engine.collectionRounds).toBe(2);
		expect(said(repaired.engine)).toEqual({ builds: ["100", "99"], commits: ["c1"] });

		// Per batch, not per engine: the next batch starts from nothing.
		await mixed.engine.scryfallCollectionBatch({ keys: [], trees: [], names: [] }, "https://x");
		expect(said(mixed.engine)).toEqual({ builds: [], commits: [] });
	});

	test("every kind at once: N calls, each partition asked once, every key riding along", async () => {
		const routing = filterOf([
			{ key: scryfallIdKey("a"), partition: 1 },
			{ key: scryfallIdKey("b"), partition: 1 },
		]);
		const { engine, calls } = build(
			{
				1: {
					byKey: { a: { id: "a" }, b: { id: "b" } },
					collectionRanks: [[2, "", 1, 0], null],
					collectionCard: { p: 1 },
				},
				2: {
					collectionRanks: [
						[3, "", 1, 0],
						[3, "", 1, 0],
					],
					collectionCard: { p: 2 },
					firstOfEach: { tree: 2 },
				},
				3: { firstOfEach: { tree: 3 } },
			},
			undefined,
			routing,
		);
		const got = await engine.scryfallCollectionBatch(
			{ keys: [sid("a"), sid("b")], trees: ["en", "any"], names: names("x", "y") },
			"https://x",
		);
		// Names and trees call every partition, so the ids ride along to all of them: no partition
		// is called twice, and no hint has to be trusted.
		expect(calls.sort()).toEqual([0, 1, 2, 3].map((p) => `scryfallCollectionBatch[a,b|t2|n2]:${p}`));
		expect(answer(got)).toEqual({
			keys: [{ id: "a" }, { id: "b" }],
			// First in PARTITION order: 2 before 3.
			trees: [{ tree: 2 }, { tree: 2 }],
			// Partition 2's whole-name tier beats partition 1's face match, and its card comes with it.
			names: [{ p: 2 }, { p: 2 }],
		});
		expect(got.nameRanks).toEqual([
			[3, "", 1, 0],
			[3, "", 1, 0],
		]);
	});

	test("without a routing filter, an id rides to every partition, and the first by partition order wins", async () => {
		// Every cold isolate's first request has no filter yet.
		const { engine, calls } = build({ 1: { byKey: { u: { id: "u", p: 1 } } }, 3: { byKey: { u: { id: "u", p: 3 } } } });
		const got = await engine.scryfallCollectionBatch({ keys: [sid("u")], trees: [], names: names("x") }, "https://x");
		expect(answer(got).keys).toEqual([{ id: "u", p: 1 }]);
		expect(calls.sort()).toEqual([0, 1, 2, 3].map((p) => `scryfallCollectionBatch[u|t0|n1]:${p}`));
	});

	test("a batch of hinted ids alone asks only the partitions they name", async () => {
		const routing = filterOf([
			{ key: scryfallIdKey("a"), partition: 0 },
			{ key: scryfallIdKey("b"), partition: 3 },
		]);
		const { engine, calls } = build(
			{ 0: { byKey: { a: { id: "a" } } }, 3: { byKey: { b: { id: "b" } } } },
			undefined,
			routing,
		);
		const got = await engine.scryfallCollectionBatch({ keys: [sid("a"), sid("b")], trees: [], names: [] }, "https://x");
		expect(answer(got).keys).toEqual([{ id: "a" }, { id: "b" }]);
		// Each partition called is asked for every key: one probe each, and no second round.
		expect(calls.sort()).toEqual(["scryfallCollectionBatch[a,b|t0|n0]:0", "scryfallCollectionBatch[a,b|t0|n0]:3"]);
	});

	test("an id hinted wrong is found in ANOTHER hinted partition, in the same round", async () => {
		// The filter says b lives in 3; it lives in 0, which a's hint calls anyway. The per-kind
		// scryfallCardsByIds asked 0 only about a and then skipped every hinted partition in its
		// second round, so it answered b not_found.
		const routing = filterOf([
			{ key: scryfallIdKey("a"), partition: 0 },
			{ key: scryfallIdKey("b"), partition: 3 },
		]);
		const { engine, calls } = build({ 0: { byKey: { a: { id: "a" }, b: { id: "b" } } } }, undefined, routing);
		const got = await engine.scryfallCollectionBatch({ keys: [sid("a"), sid("b")], trees: [], names: [] }, "https://x");
		expect(answer(got).keys).toEqual([{ id: "a" }, { id: "b" }]);
		expect(calls.length).toBe(2);
	});

	test("an oracle id goes to its arithmetic owner", async () => {
		const oracleId = "aa686c34-cf28-4d4a-bcef-5a34cccdb001";
		const p = partitionOfOracleId(oracleId, N);
		const { engine, calls } = build({ [p]: { byKey: { [oracleId]: { id: oracleId } } } }, undefined, filterOf([]));
		const got = await engine.scryfallCollectionBatch(
			{ keys: [{ kind: "oracle_id", id: oracleId }], trees: [], names: [] },
			"https://x",
		);
		expect(answer(got).keys).toEqual([{ id: oracleId }]);
		expect(calls).toEqual([`scryfallCollectionBatch[${oracleId}|t0|n0]:${p}`]);
	});

	test("a name tie keeps the LOWEST partition, and that partition's card", async () => {
		const { engine } = build({
			1: { collectionRanks: [[3, "", 1, 5]], collectionCard: { p: 1 } },
			3: { collectionRanks: [[3, "", 1, 5]], collectionCard: { p: 3 } },
		});
		const got = await engine.scryfallCollectionBatch({ keys: [], trees: [], names: names("x") }, "https://x");
		expect(answer(got).names).toEqual([{ p: 1 }]);
	});

	test("a hinted miss asks only the partitions round 1 did not call — N calls in all", async () => {
		// The filter says 1; the card lives in 3 (a filter from another build).
		const routing = filterOf([{ key: scryfallIdKey("a"), partition: 1 }]);
		const { engine, calls } = build({ 3: { byKey: { a: { id: "a" } } } }, undefined, routing);
		const got = await engine.scryfallCollectionBatch({ keys: [sid("a")], trees: [], names: [] }, "https://x");
		expect(answer(got).keys).toEqual([{ id: "a" }]);
		expect(calls.length).toBe(N);
		expect(calls.filter((c) => c.endsWith(":1"))).toEqual(["scryfallCollectionBatch[a|t0|n0]:1"]);
	});

	describe("a {set, collector_number} address is routed like a key", () => {
		const k = setNumberKey("lea", "161");
		const pair = { trees: ["en", "any"], treeAddresses: [k, k] };

		test("a lone address is ONE call — 74% of DeckGen's collection POSTs", async () => {
			const { engine, calls } = build(
				{ 2: { firstOfEach: { id: "bolt" } } },
				undefined,
				filterOf([{ key: k, partition: 2 }]),
			);
			const got = await engine.scryfallCollectionBatch({ keys: [], names: [], ...pair }, "https://x");
			expect(answer(got).trees).toEqual([{ id: "bolt" }, { id: "bolt" }]);
			expect(calls).toEqual(["scryfallCollectionBatch[|t2|n0]:2"]);
		});

		test("an English miss with a lang-less hit is an ANSWER, not a reason to ask again", async () => {
			const { engine, calls } = build(
				{ 2: { byTree: { any: { id: "hoc-95", lang: "dw" } } } },
				undefined,
				filterOf([{ key: k, partition: 2 }]),
			);
			const got = await engine.scryfallCollectionBatch({ keys: [], names: [], ...pair }, "https://x");
			expect(answer(got).trees).toEqual([null, { id: "hoc-95", lang: "dw" }]);
			expect(calls.length).toBe(1);
		});

		test("an address hinted wrong asks only the partitions round 1 did not call", async () => {
			const { engine, calls } = build(
				{ 3: { firstOfEach: { id: "bolt" } } },
				undefined,
				filterOf([{ key: k, partition: 1 }]),
			);
			const got = await engine.scryfallCollectionBatch({ keys: [], names: [], ...pair }, "https://x");
			expect(answer(got).trees).toEqual([{ id: "bolt" }, { id: "bolt" }]);
			expect(calls.length).toBe(N);
			expect(calls.filter((c) => c.endsWith(":1"))).toEqual(["scryfallCollectionBatch[|t2|n0]:1"]);
		});

		test("addresses and ids share the round: each called partition answers both", async () => {
			const routing = filterOf([
				{ key: k, partition: 2 },
				{ key: scryfallIdKey("a"), partition: 0 },
			]);
			const { engine, calls } = build(
				{ 0: { byKey: { a: { id: "a" } } }, 2: { firstOfEach: { id: "bolt" } } },
				undefined,
				routing,
			);
			const got = await engine.scryfallCollectionBatch({ keys: [sid("a")], names: [], ...pair }, "https://x");
			expect(answer(got)).toEqual({ keys: [{ id: "a" }], trees: [{ id: "bolt" }, { id: "bolt" }], names: [] });
			expect(calls.sort()).toEqual(["scryfallCollectionBatch[a|t2|n0]:0", "scryfallCollectionBatch[a|t2|n0]:2"]);
		});

		test("a batch with names still asks every partition, once", async () => {
			const { engine, calls } = build(
				{ 2: { firstOfEach: { id: "bolt" } } },
				undefined,
				filterOf([{ key: k, partition: 2 }]),
			);
			await engine.scryfallCollectionBatch({ keys: [], names: names("x"), ...pair }, "https://x");
			expect(calls.length).toBe(N);
		});

		test("without the address in the filter, the lookup is the old fan-out, still one round", async () => {
			const { engine, calls } = build({ 2: { firstOfEach: { id: "bolt" } } });
			const got = await engine.scryfallCollectionBatch({ keys: [], names: [], ...pair }, "https://x");
			expect(answer(got).trees).toEqual([{ id: "bolt" }, { id: "bolt" }]);
			expect(calls.length).toBe(N);
		});

		test("/cards/:set/:number: the routed partition alone, then the rest only on a miss", async () => {
			const routed = build({ 2: { firstOfEach: { id: "bolt" } } }, undefined, filterOf([{ key: k, partition: 2 }]));
			expect(await routed.engine.scryfallFirstOfEach(["en", "any"], "https://x", k)).toEqual([
				{ id: "bolt" },
				{ id: "bolt" },
			]);
			expect(routed.calls).toEqual(["scryfallFirstOfEach:2"]);

			const stale = build({ 3: { firstOfEach: { id: "bolt" } } }, undefined, filterOf([{ key: k, partition: 1 }]));
			expect(await stale.engine.scryfallFirstOfEach(["en", "any"], "https://x", k)).toEqual([
				{ id: "bolt" },
				{ id: "bolt" },
			]);
			expect(stale.calls.length).toBe(N);

			const nowhere = build({}, undefined, filterOf([{ key: k, partition: 1 }]));
			expect(await nowhere.engine.scryfallFirstOfEach(["en", "any"], "https://x", k)).toEqual([null, null]);
			expect(nowhere.calls.length).toBe(N);
		});
	});

	test("nothing to resolve costs nothing", async () => {
		const { engine, calls } = build();
		await engine.scryfallCollectionBatch({ keys: [], trees: [], names: [] }, "https://x");
		expect(calls).toEqual([]);
	});
});

describe("the stale-modulus retry (Decision 3b)", () => {
	const oracleId = "aa686c34-cf28-4d4a-bcef-5a34cccdbf87";
	const oracleKey = (id: string): CollectionBatch => ({ keys: [{ kind: "oracle_id", id }], trees: [], names: [] });

	test("a miss re-reads the manifest and asks ONCE more when the modulus moved the target", async () => {
		// The card lives where a FRESH modulus says; the pinned manifest's N is stale.
		// Search for an id the modulus change MOVES (about half of them, but not any
		// fixed one — hardcoding an id would couple the test to the hash function).
		const freshN = N * 2;
		let moved = oracleId;
		for (let i = 0; partitionOfOracleId(moved, freshN) === partitionOfOracleId(moved, N); i++) {
			moved = `aa686c34-cf28-4d4a-bcef-${String(i).padStart(12, "0")}`;
		}
		const freshOwner = partitionOfOracleId(moved, freshN);
		const staleOwner = partitionOfOracleId(moved, N);
		expect(freshOwner).not.toBe(staleOwner);
		const { engine, calls } = build({ [freshOwner]: { byKey: { [moved]: { name: "Moved" } } } }, async () =>
			manifestOf(freshN),
		);
		const got = await engine.scryfallCollectionBatch(oracleKey(moved), "https://x");
		expect(got.keys.map(cardOf)).toEqual([{ name: "Moved" }]);
		expect(calls).toEqual([
			`scryfallCollectionBatch[${moved}|t0|n0]:${staleOwner}`,
			`scryfallCollectionBatch[${moved}|t0|n0]:${freshOwner}`,
		]);
	});

	test("a genuine miss with an unchanged manifest does NOT retry", async () => {
		const { engine, calls } = build({}, async () => manifestOf(N));
		expect((await engine.scryfallCollectionBatch(oracleKey(oracleId), "https://x")).keys).toEqual([null]);
		expect(calls.length).toBe(1);
	});

	test("a changed N that maps to the SAME partition does not re-ask it", async () => {
		// Find an n where the owner stays put.
		let sameN = N;
		for (let n = N + 1; n < N + 32; n++) {
			if (partitionOfOracleId(oracleId, n) === partitionOfOracleId(oracleId, N)) {
				sameN = n;
				break;
			}
		}
		const { engine, calls } = build({}, async () => manifestOf(sameN));
		expect((await engine.scryfallCollectionBatch(oracleKey(oracleId), "https://x")).keys).toEqual([null]);
		expect(calls.length).toBe(1);
	});
});

describe("batches and catalogs", () => {
	test("firstOfEach: one batch RPC per partition, per-position first non-null", async () => {
		const { engine, of } = build({ 2: { firstOfEach: { name: "X" } } });
		const cards = await engine.scryfallFirstOfEach(["f1", "f2"], "https://x");
		expect(cards).toEqual([{ name: "X" }, { name: "X" }]);
		expect(of("scryfallFirstOfEach").length).toBe(N);
	});

	test("collection names: each identifier comes back from the partition that won IT", async () => {
		const { engine, calls } = build({
			1: { collectionRanks: [[3, "", 1, 0], null], collectionCard: { name: "p1" } },
			2: { collectionRanks: [null, [3, "", 1, 0]], collectionCard: { name: "p2" } },
		});
		const got = await engine.scryfallCollectionBatch(
			{
				keys: [],
				trees: [],
				names: [
					{ folded: "a", setCode: "" },
					{ folded: "b", setCode: "" },
				],
			},
			"https://x",
		);
		expect(got.names.map(cardOf)).toEqual([{ name: "p1" }, { name: "p2" }]);
		expect(calls.length).toBe(N);
	});

	test("collection names: a needle no partition ranks is a null IN PLACE, and costs no second round", async () => {
		const { engine, calls } = build();
		const got = await engine.scryfallCollectionBatch(
			{ keys: [], trees: [], names: [{ folded: "zzz", setCode: "" }] },
			"https://x",
		);
		expect(got.names).toEqual([null]);
		expect(got.nameRanks).toEqual([null]);
		expect(calls.length).toBe(N);
	});

	test("catalog: N summed, ONCE per store generation — types and keywords share the fan-out", async () => {
		const { engine, of } = build({ 0: { types: { creature: 5 } } });
		const types = await engine.cardTypeCounts();
		expect(types).toEqual({ creature: 8 }); // 5 + 1 + 1 + 1
		expect(of("catalogPart").length).toBe(N);
		// The keywords ride the same fan-out, and a second ask of either costs nothing.
		expect(await engine.cardKeywordCounts()).toEqual({ flying: 8 });
		expect(await engine.cardTypeCounts()).toEqual({ creature: 8 });
		expect(of("catalogPart").length).toBe(N);
	});

	test("catalog: the cache is per store generation, shared across the per-request engines", async () => {
		// Two engines on the SAME manifest (one request after another): one fan-out between them.
		const manifest = manifestOf(N);
		const calls: string[] = [];
		const first = new PartitionedEngine(
			(p) => fakeRemote(p, calls),
			manifest,
			async () => manifest,
			null,
		);
		const second = new PartitionedEngine(
			(p) => fakeRemote(p, calls),
			manifest,
			async () => manifest,
			null,
		);
		await first.cardTypeCounts();
		await second.cardKeywordCounts();
		expect(calls.filter((c) => c.startsWith("catalogPart:")).length).toBe(N);
		// A new generation (a nightly publish) is a new key, so it fans out again.
		const { engine, of } = build();
		await engine.cardTypeCounts();
		expect(of("catalogPart").length).toBe(N);
	});

	test("catalog: a failed fan-out is not remembered", async () => {
		const manifest = manifestOf(N);
		let fail = true;
		const calls: string[] = [];
		const remote = (p: number) => {
			const inner = fakeRemote(p, calls);
			return {
				...inner,
				catalogPart: async () => {
					if (fail) throw new Error("partition down");
					return inner.catalogPart();
				},
			} as unknown as RemoteEngine;
		};
		const engine = new PartitionedEngine(remote, manifest, async () => manifest, null);
		expect(engine.cardTypeCounts()).rejects.toThrow(/partition down/);
		fail = false;
		expect(await engine.cardTypeCounts()).toEqual({ creature: 4 });
	});

	// x57: the memo holds the in-flight PROMISE, which is the request's that began it. Were that
	// request cancelled mid-read the promise would never settle, and every set-scoped search in the
	// isolate (the extras gate asks for setsWithExtras) would wait on it for as long as its client did.
	test("catalog: a read whose request was cancelled does not hold the next request", async () => {
		setCatalogJoinForTests(20);
		try {
			const manifest = manifestOf(N);
			const calls: string[] = [];
			// The cancelled request's engine: its partitions never answer.
			const lost = new PartitionedEngine(
				(p) =>
					({ ...fakeRemote(p, calls), catalogPart: () => new Promise<never>(() => {}) }) as unknown as RemoteEngine,
				manifest,
				async () => manifest,
				null,
			);
			void lost.cardTypeCounts();
			const next = new PartitionedEngine(
				(p) => fakeRemote(p, calls),
				manifest,
				async () => manifest,
				null,
			);
			const started = Date.now();
			expect(await next.setsWithExtras()).toEqual(["lea"]);
			expect(Date.now() - started).toBeLessThan(1_000);
			expect(calls.filter((c) => c.startsWith("catalogPart:")).length).toBe(N);
			// The isolate is whole again: the read that answered is the memo, and nothing fans out twice.
			expect(await next.cardTypeCounts()).toEqual({ creature: 4 });
			const third = new PartitionedEngine(
				(p) => fakeRemote(p, calls),
				manifest,
				async () => manifest,
				null,
			);
			expect(await third.cardKeywordCounts()).toEqual({ flying: 8 });
			expect(calls.filter((c) => c.startsWith("catalogPart:")).length).toBe(N);
		} finally {
			setCatalogJoinForTests(3_000);
		}
	});

	describe("catalog: the colo's copy", () => {
		const g = globalThis as { caches?: unknown };
		afterEach(() => {
			delete g.caches;
			resetCatalogMemoForTests();
		});
		/** A Map-backed stand-in for `caches.default`, as in edge-cache.test.ts. */
		function installFakeCaches() {
			const entries = new Map<string, string>();
			const puts: string[] = [];
			const matches: string[] = [];
			Object.assign(globalThis, {
				caches: {
					default: {
						match: async (key: string) => {
							matches.push(key);
							const body = entries.get(key);
							return body === undefined ? undefined : new Response(body);
						},
						put: async (key: string, res: Response) => {
							puts.push(key);
							entries.set(key, await res.text());
						},
					},
				},
			});
			return { entries, puts, matches };
		}

		test("the first isolate in a colo fans out and stores; the next cold one asks no partition", async () => {
			const c = installFakeCaches();
			const manifest = manifestOf(N);
			const first: string[] = [];
			const a = new PartitionedEngine(
				(p) => fakeRemote(p, first, p === 0 ? { types: { creature: 5 } } : {}),
				manifest,
				async () => manifest,
				null,
			);
			expect(await a.cardTypeCounts()).toEqual({ creature: 8 });
			expect(await a.setsWithExtras()).toEqual(["lea"]);
			expect(first.filter((x) => x.startsWith("catalogPart:")).length).toBe(N);
			expect(c.puts).toEqual([catalogCacheUrl(manifest.store_key)]);
			// A second cold isolate: the memo is empty, the colo entry is not.
			resetCatalogMemoForTests();
			const second: string[] = [];
			const b = new PartitionedEngine(
				(p) => fakeRemote(p, second),
				manifest,
				async () => manifest,
				null,
			);
			expect(await b.cardTypeCounts()).toEqual({ creature: 8 });
			expect(await b.cardKeywordCounts()).toEqual({ flying: 8 });
			expect(await b.setsWithExtras()).toEqual(["lea"]);
			expect(second).toEqual([]);
		});

		/** An isolate's engine over `n` partitions, one of which can coordinate: what it sends is `reply`. */
		function isolate(
			manifest: StoreManifest,
			reply: () => Promise<unknown>,
			part: (p: number) => Record<string, unknown> = () => ({}),
			defer?: (p: Promise<unknown>) => void,
		) {
			const calls: string[] = [];
			const engine = new PartitionedEngine(
				(p) => fakeRemote(p, calls, { storeKey: manifest.store_key, ...part(p), catalogTables: reply }),
				manifest,
				async () => manifest,
				null,
				null,
				null,
				() => false,
				defer,
			);
			return { engine, calls };
		}
		const TABLES = { types: { creature: 4 }, keywords: { flying: 8 }, setsWithExtras: ["lea"] };
		const run = (first: number, count: number, storeKey: string | null, tables: unknown = TABLES) => ({
			first,
			count,
			bytes: new TextEncoder().encode(JSON.stringify(tables)),
			storeKey,
		});
		const merged = (storeKey: string | null, partitions = N, tables: unknown = TABLES) => ({
			partitions,
			runs: [run(0, partitions, storeKey, tables)],
		});
		const asked = (calls: string[]) => ({
			coordinator: calls.filter((c) => c.startsWith("catalogTables:")).length,
			parts: calls.filter((c) => c.startsWith("catalogPart:")).length,
		});

		test("one object merges the tables: one call, and the colo keeps the bytes it sent", async () => {
			const c = installFakeCaches();
			const manifest = manifestOf(N);
			const deferred: Promise<unknown>[] = [];
			const a = isolate(
				manifest,
				async () => merged(manifest.store_key),
				undefined,
				(p) => deferred.push(p),
			);
			// `keyword:` beside `set:` in one search asks for two tables; both come from the one call.
			expect(await Promise.all([a.engine.cardKeywordCounts(), a.engine.setsWithExtras()])).toEqual([
				{ flying: 8 },
				["lea"],
			]);
			expect(asked(a.calls)).toEqual({ coordinator: 1, parts: 0 });
			expect(deferred.length).toBe(1);
			await Promise.all(deferred);
			expect(c.entries.get(catalogCacheUrl(manifest.store_key))).toBe(JSON.stringify(TABLES));
			// The next request in the isolate, then the next isolate in the colo: nothing is asked.
			const b = isolate(manifest, async () => merged(manifest.store_key));
			expect(await b.engine.cardTypeCounts()).toEqual({ creature: 4 });
			resetCatalogMemoForTests();
			expect(await b.engine.cardTypeCounts()).toEqual({ creature: 4 });
			const d = isolate(manifest, async () => merged(manifest.store_key));
			expect(await d.engine.cardTypeCounts()).toEqual({ creature: 4 });
			expect([asked(b.calls), asked(d.calls)]).toEqual([
				{ coordinator: 0, parts: 0 },
				{ coordinator: 0, parts: 0 },
			]);
		});

		// Around a publish: the isolate still holds the old manifest, or some of the objects do.
		for (const [what, storeKey] of [
			["another build's", "card-store-v1-101.store"],
			["mixed or unnamed", null],
		] as const) {
			test(`${what} tables answer the request that read them, and neither cache keeps them`, async () => {
				const c = installFakeCaches();
				const manifest = manifestOf(N);
				const a = isolate(manifest, async () => merged(storeKey));
				expect(await a.engine.cardTypeCounts()).toEqual({ creature: 4 });
				expect(await a.engine.cardKeywordCounts()).toEqual({ flying: 8 });
				// One read for the request, whatever it asked; no second fan-out on top of it.
				expect(asked(a.calls)).toEqual({ coordinator: 1, parts: 0 });
				expect(c.puts).toEqual([]);
				const b = isolate(manifest, async () => merged(manifest.store_key));
				await b.engine.cardTypeCounts();
				expect(asked(b.calls)).toEqual({ coordinator: 1, parts: 0 });
				expect(c.puts).toEqual([catalogCacheUrl(manifest.store_key)]);
			});
		}

		// The nightly publish, seen by an isolate already on the new manifest: partition 2 still holds the
		// build before, so the read under way will come back with shares of two builds.
		for (const [how, missing, parts] of [
			["merged by one object", false, 0],
			["with the late share asked for again", true, 1],
		] as const) {
			test(`requests waiting on one read share its mixed-build answer, ${how}; the next request reads again`, async () => {
				const c = installFakeCaches();
				const before = manifestOf(N);
				const manifest = manifestOf(N);
				const url = catalogCacheUrl(manifest.store_key);
				/** Partition p's share of a build: every count says which build it came from. */
				const share = (p: number, build: StoreManifest): CatalogPart => ({
					storeKey: build.store_key,
					types: { creature: build === before ? 1_000 : 1, [build === before ? "summon" : "battle"]: 1 },
					keywords: { flying: build === before ? 500 : 2 },
					setsWithExtras: [build === before ? "old" : "new", `p${p}`],
				});
				const shares = (old: number[]) =>
					Array.from({ length: N }, (_, p) => share(p, old.includes(p) ? before : manifest));
				const mixed = mergeCatalogParts(shares([2])).tables;
				const fresh = mergeCatalogParts(shares([])).tables;
				expect([mixed.types, fresh.types]).toEqual([
					{ creature: 1_003, battle: 3, summon: 1 },
					{ creature: 4, battle: 4 },
				]);
				const readAll = async (engine: PartitionedEngine) => ({
					types: await engine.cardTypeCounts(),
					keywords: await engine.cardKeywordCounts(),
					setsWithExtras: await engine.setsWithExtras(),
				});

				// Three requests of this isolate, the second and third arriving while the first's read is out.
				const reached = Promise.withResolvers<void>();
				const answer = Promise.withResolvers<CatalogReply>();
				const reader = isolate(
					manifest,
					() => {
						reached.resolve();
						return answer.promise;
					},
					(p) => ({ ...share(p, p === 2 ? before : manifest) }),
				);
				const refuse = async () => {
					throw new Error("a request that waits must not read");
				};
				const waiters = [isolate(manifest, refuse), isolate(manifest, refuse)];
				const pending = [reader, ...waiters].map((r) => readAll(r.engine));
				await reached.promise;
				// One pinned to the build before, at the same moment: another key, so another read, not this one.
				const elsewhere = isolate(before, async () => catalogReply(shares([0, 1, 2, 3])));
				expect((await elsewhere.engine.cardTypeCounts()).creature).toBe(4_000);
				expect(asked(elsewhere.calls)).toEqual({ coordinator: 1, parts: 0 });

				answer.resolve(catalogReply(shares([2]).map((s, p) => (missing && p === 2 ? 0 : s))));
				expect(await Promise.all(pending)).toEqual([mixed, mixed, mixed]);
				// One look in the colo and one read of the objects between the three.
				expect(asked(reader.calls)).toEqual({ coordinator: 1, parts });
				expect(waiters.map((w) => asked(w.calls))).toEqual([
					{ coordinator: 0, parts: 0 },
					{ coordinator: 0, parts: 0 },
				]);
				expect(c.matches.filter((key) => key === url)).toHaveLength(1);
				// Each keeps the answer it got for as long as the request lasts, and the colo keeps none of it.
				expect(await waiters[0]?.engine.cardTypeCounts()).toEqual(mixed.types);
				expect([c.puts.includes(url), c.entries.has(url)]).toEqual([false, false]);

				// Partition 2 has the new build. The next request looks in the colo and reads: no memo held the sum.
				const next = isolate(manifest, async () => catalogReply(shares([])));
				expect(await readAll(next.engine)).toEqual(fresh);
				expect(asked(next.calls)).toEqual({ coordinator: 1, parts: 0 });
				expect(c.matches.filter((key) => key === url)).toHaveLength(2);
				expect(c.puts.filter((key) => key === url)).toHaveLength(1);
				expect(JSON.parse(c.entries.get(url) ?? "null")).toEqual(fresh);

				// Kept in both: nothing is asked by a later request here, or by the colo's next isolate.
				const later = isolate(manifest, refuse);
				expect(await readAll(later.engine)).toEqual(fresh);
				expect(c.matches.filter((key) => key === url)).toHaveLength(2);
				resetCatalogMemoForTests();
				const other = isolate(manifest, refuse);
				expect(await readAll(other.engine)).toEqual(fresh);
				expect([asked(later.calls), asked(other.calls)]).toEqual([
					{ coordinator: 0, parts: 0 },
					{ coordinator: 0, parts: 0 },
				]);
			});
		}

		test("the isolate's own merge is kept only when every partition names the manifest's build", async () => {
			const refuses = async () => {
				throw new Error("sibling down");
			};
			for (const [p2, kept] of [
				[{}, true],
				[{ storeKey: "card-store-v1-101.store" }, false],
				[{ storeKey: undefined }, false],
			] as const) {
				const c = installFakeCaches();
				resetCatalogMemoForTests();
				const manifest = manifestOf(N);
				const a = isolate(manifest, refuses, (p) => (p === 2 ? p2 : {}));
				expect(await a.engine.cardTypeCounts()).toEqual({ creature: 4 });
				expect(asked(a.calls)).toEqual({ coordinator: 1, parts: N });
				expect(c.puts.length).toBe(kept ? 1 : 0);
				const b = isolate(manifest, refuses);
				await b.engine.cardTypeCounts();
				expect(asked(b.calls).parts).toBe(kept ? 0 : N);
			}
			// Every partition on the code before: no share names a build, so agreeing on none is not agreeing.
			const c = installFakeCaches();
			resetCatalogMemoForTests();
			await isolate(manifestOf(N), refuses, () => ({ storeKey: undefined })).engine.cardTypeCounts();
			expect(c.puts).toEqual([]);
		});

		test("a sum over another partition count, or a reply that is not the tables, is not used at all", async () => {
			for (const reply of [
				(key: string) => merged(key, N - 1, { types: { creature: 3 }, keywords: {}, setsWithExtras: [] }),
				(key: string) => merged(key, N, { types: {} }),
				// Runs that overlap, are out of order, or run past the end.
				(key: string) => ({ partitions: N, runs: [run(0, 2, key), run(1, N - 1, key)] }),
				(key: string) => ({ partitions: N, runs: [run(2, 1, key), run(0, 1, key)] }),
				(key: string) => ({ partitions: N, runs: [run(1, N, key)] }),
				// An empty run past the end would be summed on top of a reply that is whole without it.
				(key: string) => ({ partitions: N, runs: [run(0, N, key), run(N, 0, key)] }),
				(key: string) => ({ partitions: N, runs: [run(0, 0, key), run(0, N, key)] }),
				// Not a number of partitions, or not a place to start.
				(key: string) => ({ partitions: N, runs: [run(0, N, key), run(N, -1, key)] }),
				(key: string) => ({ partitions: N, runs: [run(0, 1.5, key), run(1.5, N - 1.5, key)] }),
				(key: string) => ({ partitions: N, runs: [run(0, N - 0.5, key)] }),
				(key: string) => ({ partitions: N, runs: [run(0.5, 1, key)] }),
				(key: string) => ({ partitions: N, runs: [run(Number.NaN, N, key)] }),
				(key: string) => ({ partitions: N, runs: [run(0, Number.NaN, key)] }),
			]) {
				const c = installFakeCaches();
				resetCatalogMemoForTests();
				const manifest = manifestOf(N);
				const a = isolate(manifest, async () => reply(manifest.store_key));
				expect(await a.engine.cardTypeCounts()).toEqual({ creature: 4 });
				expect(asked(a.calls)).toEqual({ coordinator: 1, parts: N });
				// What the caches keep is every partition's own answer, nothing of the reply.
				expect(JSON.parse(c.entries.get(catalogCacheUrl(manifest.store_key)) ?? "{}")).toEqual(TABLES);
				const b = isolate(manifest, async () => reply(manifest.store_key));
				expect(await b.engine.cardTypeCounts()).toEqual({ creature: 4 });
				expect(asked(b.calls)).toEqual({ coordinator: 0, parts: 0 });
			}
		});

		describe("shares the object did not get", () => {
			const manifest = manifestOf(N);
			const KEY = manifest.store_key;
			/** Partition p's share: a type of its own, and one it shares, so both sums and key order show. */
			const share = (p: number, storeKey: string | undefined = KEY): CatalogPart => ({
				...(storeKey ? { storeKey } : {}),
				types: { [`only${N - p}`]: p + 1, creature: 1 },
				keywords: p % 2 ? { flying: p } : { trample: 1 },
				setsWithExtras: p === 2 ? ["zzz", "lea"] : ["khm"],
			});
			const all = Array.from({ length: N }, (_, p) => share(p));
			const whole = JSON.stringify(mergeCatalogParts(all).tables);
			/** An isolate whose coordinator lacks `lost`; partition p answers for itself with `later(p)`. */
			const lacking = (lost: number[], later: (p: number) => unknown = share, held = all, sent: object = {}) => {
				resetCatalogMemoForTests();
				const c = installFakeCaches();
				const reply = {
					...catalogReply(held.map((s, p) => (lost.includes(p) ? 900 + p : s))),
					...sent,
				} as CatalogReply;
				const calls: string[] = [];
				const silences: (number | undefined)[] = [];
				const engine = new PartitionedEngine(
					(p) => {
						const remote = fakeRemote(p, calls, { catalogTables: async () => reply });
						return Object.assign(remote as object, {
							catalogPart: async (waited: AlreadyWaited) => {
								calls.push(`catalogPart:${p}${waited.neighbourFirst ? " neighbour first" : ""}`);
								silences.push(waited.silentMs);
								return later(p);
							},
						}) as never;
					},
					manifest,
					async () => manifest,
					null,
				);
				const stored = () => c.entries.get(catalogCacheUrl(KEY));
				return { engine, calls, stored, silences };
			};

			test("only those are asked, and the tables are byte for byte the ones every share gives", async () => {
				for (let mask = 1; mask < 1 << N; mask++) {
					const lost = all.map((_, p) => p).filter((p) => mask & (1 << p));
					const { engine, calls, stored } = lacking(lost);
					expect(JSON.stringify(await engine.cardTypeCounts())).toBe(JSON.stringify(JSON.parse(whole).types));
					expect(await engine.setsWithExtras()).toEqual(["khm", "lea", "zzz"]);
					expect(calls.filter((c) => c.startsWith("catalogPart"))).toEqual(lost.map((p) => `catalogPart:${p}`));
					// Whole and of one build: kept, as if nothing had been missing.
					expect(stored()).toBe(whole);
				}
			});

			test("kept only when they are the build the rest are, whichever side does not say so", async () => {
				for (const [later, held] of [
					[(p: number) => share(p, "card-store-v1-101.store"), all],
					[(p: number) => share(p, ""), all],
					[share, all.map((_, p) => share(p, p === 3 ? "card-store-v1-101.store" : KEY))],
					[share, all.map((_, p) => share(p, p === 0 ? "" : KEY))],
				] as const) {
					const { engine, calls, stored } = lacking([1], later, held as typeof all);
					expect((await engine.cardTypeCounts()).creature).toBe(N);
					expect(calls.filter((c) => c.startsWith("catalogPart"))).toEqual(["catalogPart:1"]);
					expect(stored()).toBeUndefined();
				}
			});

			test("each is asked with the time the object saw it silent, and none where that cannot be so", async () => {
				const lost = [0, 2];
				for (const [silentMs, given] of [
					[{}, [900, 902]],
					[{ silentMs: { 0: 0, 2: 350 } }, [0, 350]],
					// The Worker waits 2s for the object, so nothing the object asked has been out longer.
					[{ silentMs: { 0: 2_001, 2: -1 } }, [0, 0]],
					[{ silentMs: { 0: Number.NaN, 2: "x" } }, [0, 0]],
					[{ silentMs: {} }, [0, 0]],
					[{ silentMs: undefined }, [0, 0]],
				] as const) {
					const { engine, silences } = lacking(lost, share, all, silentMs);
					expect((await engine.cardTypeCounts()).creature).toBe(N);
					expect(silences).toEqual([...given]);
				}
			});

			test("one that fails again fails the read: never a part of the tables, and nothing is kept", async () => {
				const { engine, calls, stored } = lacking([1], async () => {
					throw new Error("partition 1 is down");
				});
				await expect(engine.cardTypeCounts()).rejects.toThrow("partition 1 is down");
				// Not on to asking all N: the one that failed has had its own retry and its neighbour already.
				expect(calls.filter((c) => c.startsWith("catalogPart"))).toEqual(["catalogPart:1"]);
				expect(stored()).toBeUndefined();
			});

			test("an object that was silent has its own share asked of the neighbour; one that failed does not", async () => {
				for (const [err, first] of [
					[new EngineCallTimeoutError("did not answer within 2000ms"), 1],
					[new Error("Network connection lost."), 0],
				] as const) {
					const { engine, calls } = lacking([]);
					const inner = engine as unknown as { engines: Map<number, object>; at(p: number): object };
					for (let p = 0; p < N; p++) Object.assign(inner.at(p), { catalogTables: () => Promise.reject(err) });
					expect((await engine.cardTypeCounts()).creature).toBe(N);
					const parts = calls.filter((c) => c.startsWith("catalogPart"));
					expect([parts.length, parts.filter((c) => c.endsWith("neighbour first")).length]).toEqual([N, first]);
				}
			});
		});

		test("a colo entry that is not the tables' shape falls through to the fan-out", async () => {
			const c = installFakeCaches();
			const manifest = manifestOf(N);
			c.entries.set(catalogCacheUrl(manifest.store_key), '{"types":{}}');
			const calls: string[] = [];
			const engine = new PartitionedEngine(
				(p) => fakeRemote(p, calls),
				manifest,
				async () => manifest,
				null,
			);
			expect(await engine.cardTypeCounts()).toEqual({ creature: 4 });
			expect(calls.filter((x) => x.startsWith("catalogPart:")).length).toBe(N);
		});
	});

	test("cardCount: N summed", async () => {
		const { engine } = build();
		expect(await engine.cardCount()).toBe(N * 10);
	});
});

describe("name-route combination rules", () => {
	const cand = (score: number, oracleId: string, foldedName: string, vpid = 0, served = true) => ({
		score,
		served,
		oracleId,
		vpid,
		foldedName,
	});

	test("fuzzy: candidates race globally, the winning partition materializes", async () => {
		const { engine, of } = build({
			1: {
				candidates: [cand(0.9, "o-1", "shock")],
				fuzzy: { status: "hit", card: { name: "Shock" } },
			},
			2: { candidates: [cand(0.5, "o-2", "sock")] },
		});
		expect(await engine.scryfallFuzzyName("shok", "https://x")).toEqual({
			status: "hit",
			card: { name: "Shock" },
		});
		expect(of("fuzzyCandidates").length).toBe(N); // phase 1 fans to every partition
		expect(of("scryfallFuzzyName")).toEqual(["scryfallFuzzyName:1"]); // only the WINNER materializes
	});

	test("fuzzy: the LEAD rule races ACROSS partitions — near-tied distinct cards are ambiguous, a clear lead is a hit", () => {
		// Two distinct-name, distinct-card candidates within the lead: ambiguous, exactly as one
		// store would say. (The old {status,card} combine could never see the scores.)
		expect(raceFuzzyCandidates([[cand(0.9, "o-1", "shock")], [cand(0.88, "o-2", "sock")]], 0.05).status).toBe(
			"ambiguous",
		);
		// The same shapes with a clear lead: the winner's partition is named.
		expect(raceFuzzyCandidates([[cand(0.9, "o-1", "shock")], [cand(0.5, "o-2", "sock")]], 0.05)).toEqual({
			status: "hit",
			winner: 0,
		});
	});

	test("fuzzy: a card never competes with itself, and shared names are one answer", () => {
		// Same card's English and foreign names (same oracleId): a hit, never ambiguous.
		expect(raceFuzzyCandidates([[cand(0.9, "o-1", "shock")], [cand(0.89, "o-1", "shokku")]], 0.05).status).toBe("hit");
		// Two cards sharing ONE name: one answer, the pre-partition rule.
		expect(raceFuzzyCandidates([[cand(0.9, "o-1", "shock")], [cand(0.9, "o-2", "shock")]], 0.05).status).toBe("hit");
		// Nothing above the floor anywhere: miss.
		expect(raceFuzzyCandidates([[], []], 0.05).status).toBe("miss");
	});

	test("fuzzy: on a score tie the SERVED card leads the extras-only card of the same name", () => {
		// `fuzzy=earth rumbel`: the tla sorcery and the jtla memorabilia front card share the
		// name, so they share the score. The front card sorts first on oracle id AND sits in the
		// lower partition — the served flag is the only thing that makes the sorcery's
		// partition the winner, which is what api.scryfall.com answers (2026-09-15).
		expect(
			raceFuzzyCandidates([[cand(0.9, "o-1", "earth rumble", 0, false)], [cand(0.9, "o-2", "earth rumble")]], 0.05),
		).toEqual({ status: "hit", winner: 1 });
		// Still one answer, not two: the served/extras split never reads as ambiguity.
		expect(
			raceFuzzyCandidates([[cand(0.9, "o-1", "earth rumble", 0, false)], [cand(0.9, "o-2", "earth rumble")]], 0.95)
				.status,
		).toBe("hit");
	});

	test("fuzzy (x25): with no lead a tie answers — the card first printed most recently, then the name that sorts last", () => {
		// `fuzzy=sculptor`: Storm and Soul Sculptor score 8/14 alike; api.scryfall.com answers Storm
		// Sculptor (first printed 2017, Soul 1998). Soul sorts first on oracle id AND partition, so
		// only the date can name Storm's partition.
		const dated = (score: number, oracleId: string, name: string, firstReleased: number) => ({
			...cand(score, oracleId, name),
			firstReleased,
		});
		expect(
			raceFuzzyCandidates(
				[[dated(0.5714, "o-1", "soul sculptor", 19981012)], [dated(0.5714, "o-2", "storm sculptor", 20170929)]],
				0,
			),
		).toEqual({ status: "hit", winner: 1 });
		// `fuzzy=parallax`: the Wave and the Tide were first printed the same day; the Wave answers.
		expect(
			raceFuzzyCandidates(
				[[dated(0.5714, "o-1", "parallax wave", 20000214)], [dated(0.5714, "o-0", "parallax tide", 20000214)]],
				0,
			),
		).toEqual({ status: "hit", winner: 0 });
		// Served still comes first: an extras-only card first printed later does not take the tie.
		expect(
			raceFuzzyCandidates(
				[
					[{ ...dated(0.9, "o-1", "earth rumble", 20251121), served: false }],
					[dated(0.9, "o-2", "earth rumble", 20251114)],
				],
				0,
			),
		).toEqual({ status: "hit", winner: 1 });
	});

	test("exact: every partition probed ONCE — rank and card together, no materialize round", async () => {
		const { engine, of } = build({ 3: { exact: { name: "Opt" } } });
		expect(await engine.scryfallExactName("opt", "", "https://x")).toEqual({ name: "Opt" });
		// N probes, where rank-then-materialize was N + 1.
		expect(of("scryfallExactNameProbe").length).toBe(N);
		expect(of("scryfallExactNameRank")).toEqual([]);
		expect(of("scryfallExactName")).toEqual([]);
	});

	test("exact: a WHOLE-name match in a later partition beats a face match in an earlier one", async () => {
		// THE REGRESSION THIS PROTOCOL EXISTS FOR. Before the rank pass, `scryfallExactName` took
		// the first non-null answer in partition order, on the premise that only one partition
		// could answer. `exact_card_by_name` matches FACE and FLAVOR names too, so a needle is
		// routinely one card's whole name and another card's face name — and those cards hash
		// apart. Measured on the ten-partition store: `exact=Ancestral Recall` answered
		// `Emeritus of Ideation // Ancestral Recall`, and `exact=Brainstorm` answered
		// `Harmonized Trio // Brainstorm`, while single-archive production answered both
		// correctly because there the ranking was global by construction.
		const { engine, of } = build({
			1: {
				exact: { name: "Emeritus of Ideation // Ancestral Recall" },
				exactRank: [2, "emeritusofideationancestralrecall", 1, 9.9],
			},
			3: { exact: { name: "Ancestral Recall" }, exactRank: [3, "ancestralrecall", 1, 0.1] },
		});
		expect(await engine.scryfallExactName("ancestralrecall", "", "https://x")).toEqual({
			name: "Ancestral Recall",
		});
		// The face match sits in the LOWER partition index and carries the HIGHER score, so it
		// wins under both of the rules this replaced.
		expect(of("scryfallExactNameProbe").length).toBe(N);
	});

	test("exact: with no whole-name match anywhere, the first name in order wins, then the best prefer_score", async () => {
		// `exact=Fire` — no card is named just "Fire", so every candidate is a face match, and
		// "fireice" comes before "startfire". Scryfall answers `Fire // Ice`; the port answered
		// `Start // Fire` purely because it hashed to a lower partition.
		const { engine } = build({
			0: { exact: { name: "Start // Fire" }, exactRank: [2, "startfire", 0, 9.9] },
			3: { exact: { name: "Fire // Ice" }, exactRank: [2, "fireice", 1, 0.7] },
		});
		expect(await engine.scryfallExactName("fire", "", "https://x")).toEqual({ name: "Fire // Ice" });
		// One name in two partitions: the score decides.
		const scored = build({
			0: { exact: { name: "Lower score" }, exactRank: [2, "x", 1, 0.2] },
			3: { exact: { name: "Higher score" }, exactRank: [2, "x", 1, 0.7] },
		});
		expect(await scored.engine.scryfallExactName("x", "", "https://x")).toEqual({ name: "Higher score" });
	});

	test("exact: an exact tie keeps the lowest partition index", async () => {
		const { engine } = build({
			1: { exact: { name: "Lower" }, exactRank: [2, "tie", 1, 0.5] },
			3: { exact: { name: "Higher" }, exactRank: [2, "tie", 1, 0.5] },
		});
		expect(await engine.scryfallExactName("tie", "", "https://x")).toEqual({ name: "Lower" });
	});

	test("exact: on ONE tier a served card beats an extras-only card, whatever the scores", async () => {
		// `exact=Earth Rumble` on the ten-partition store: the jtla memorabilia front card is a
		// whole-name match with the higher prefer_score in the lower partition, and it is what
		// production answered on every name route (2026-09-15). Both are whole names, and the
		// served flag breaks the tier's tie: the tla sorcery.
		const { engine, of } = build({
			0: { exact: { name: "Earth Rumble (jtla front card)" }, exactRank: [3, "earthrumble", 0, 9.9] },
			3: { exact: { name: "Earth Rumble" }, exactRank: [3, "earthrumble", 1, 0.1] },
		});
		expect(await engine.scryfallExactName("earthrumble", "", "https://x")).toEqual({ name: "Earth Rumble" });
		expect(of("scryfallExactNameProbe").length).toBe(N);
		// With NO served card anywhere the extras-only card still answers: a fallback, not an
		// exclusion (`exact=Cabbages` is jtla/39 on api.scryfall.com).
		const alone = build({ 2: { exact: { name: "Cabbages" }, exactRank: [3, "cabbages", 0, 9.9] } });
		expect(await alone.engine.scryfallExactName("cabbages", "", "https://x")).toEqual({ name: "Cabbages" });
	});

	test("exact: ACROSS tiers the tier decides — an extras-only WHOLE name beats a served FACE in another partition", async () => {
		// `exact=chaos` (and `fuzzy=chaos`, and `{"name":"Chaos"}`) is the fj25 front card Chaos on
		// api.scryfall.com, 2026-09-26 — not Order // Chaos, which the port answered while served led
		// the rank. The two hash apart (dmr/212 and fj25/46 are in partitions 5 and 2 of the 09-25
		// build), the face match scores higher, and it sits in the higher partition, so neither the
		// score nor partition order can answer the front card by accident.
		const { engine, of } = build({
			1: { exact: { name: "Chaos" }, exactRank: [3, "chaos", 0, 0.1] },
			3: { exact: { name: "Order // Chaos" }, exactRank: [2, "orderchaos", 1, 9.9] },
		});
		expect(await engine.scryfallExactName("chaos", "", "https://x")).toEqual({ name: "Chaos" });
		expect(of("scryfallExactNameProbe").length).toBe(N);
		// `exact=blood`: the tinr Blood token (whole) over Flesh // Blood (served, a face) — the
		// same shape the other way round in partition order.
		const blood = build({
			1: { exact: { name: "Flesh // Blood" }, exactRank: [2, "fleshblood", 1, 9.9] },
			3: { exact: { name: "Blood" }, exactRank: [3, "blood", 0, 0.1] },
		});
		expect(await blood.engine.scryfallExactName("blood", "", "https://x")).toEqual({ name: "Blood" });
		// `exact=jump`: Jump m10/59 (whole) over Encouraging Aviator // Jump (a back face, whose
		// name comes first), and `exact=start`: Start // Finish over Start // Fire (both faces;
		// "startfinish" comes first).
		const jump = build({
			0: { exact: { name: "Encouraging Aviator // Jump" }, exactRank: [2, "encouragingaviatorjump", 1, 9.9] },
			3: { exact: { name: "Jump" }, exactRank: [3, "jump", 1, 0.1] },
		});
		expect(await jump.engine.scryfallExactName("jump", "", "https://x")).toEqual({ name: "Jump" });
		const start = build({
			0: { exact: { name: "Start // Fire" }, exactRank: [2, "startfire", 0, 9.9] },
			3: { exact: { name: "Start // Finish" }, exactRank: [2, "startfinish", 1, 0.1] },
		});
		expect(await start.engine.scryfallExactName("start", "", "https://x")).toEqual({ name: "Start // Finish" });
	});

	// n8: a build that publishes card names is answered by ONE object — any partition can, from the
	// corpus-wide blob — chosen by the prefix, so a keystroke's repeats land on the same object.
	describe("autocomplete from the card-names blob (n8)", () => {
		const named = (perPartition: Record<number, Record<string, unknown>> = {}) => {
			const calls: string[] = [];
			const manifest = {
				...manifestOf(N),
				names_key: "store:card-names-v1-100.store:0",
				names_bytes: 4321,
			};
			const engine = new PartitionedEngine(
				(p) => fakeRemote(p, calls, perPartition[p] ?? {}),
				manifest,
				async () => manifest,
				null,
			);
			return { engine, calls };
		};

		test("one call, to gatherPartitionOf(prefix), whose answer is the answer", async () => {
			const { engine, calls } = named();
			expect(await engine.scryfallAutocomplete("lig", 20)).toEqual(["lig:20"]);
			expect(calls.length).toBe(1);
			const [call] = calls;
			expect(call).toBe(`scryfallAutocompleteNames:${gatherPartitionOf("autocomplete:lig", N)}`);
			// The same prefix, the same object; the prefixes spread across the partitions.
			await engine.scryfallAutocomplete("lig", 20);
			expect(calls[1]).toBe(call);
			const spread = new Set<string>();
			for (const prefix of ["ab", "bo", "ch", "dr", "el", "fi", "go", "he", "is", "ja", "ki", "li"]) {
				const one = named();
				await one.engine.scryfallAutocomplete(prefix, 20);
				spread.add(one.calls[0] as string);
			}
			expect(spread.size).toBeGreaterThan(1);
		});

		test("an object that cannot answer from names costs 1 + N, and the fan-out's answer", async () => {
			const everywhere = Object.fromEntries(
				Array.from({ length: N }, (_, p) => [p, { namesFails: true, names: p === 1 ? ["Shock"] : [] }]),
			);
			const { engine, calls } = named(everywhere);
			expect(await engine.scryfallAutocomplete("sho", 20)).toEqual(["Shock"]);
			expect(calls.filter((c) => c.startsWith("scryfallAutocompleteNames:")).length).toBe(1);
			expect(calls.filter((c) => c.startsWith("scryfallAutocomplete:")).length).toBe(N);
		});

		test("include_extras reaches the object that answers, on the names path and on the fan-out", async () => {
			const { engine, calls } = named();
			expect(await engine.scryfallAutocomplete("lig", 20, true)).toEqual(["lig:20:extras"]);
			expect(await engine.scryfallAutocomplete("lig", 20, false)).toEqual(["lig:20"]);
			expect(await engine.scryfallAutocomplete("lig", 20)).toEqual(["lig:20"]);
			// The flag is not part of which object answers: the same prefix, the same partition.
			expect(new Set(calls).size).toBe(1);
			// An object that cannot answer from names (a format-1 blob refuses the flag) costs the
			// fan-out, and every partition is asked WITH the flag.
			const everywhere = Object.fromEntries(
				Array.from({ length: N }, (_, p) => [
					p,
					{ namesFails: true, names: [], namesWithExtras: p === 1 ? ["Shark"] : [] },
				]),
			);
			const fanned = named(everywhere);
			expect(await fanned.engine.scryfallAutocomplete("sha", 20, true)).toEqual(["Shark"]);
			expect(await fanned.engine.scryfallAutocomplete("sha", 20)).toEqual([]);
		});

		test("a manifest naming no blob fans out exactly as before n8", async () => {
			const { engine, of } = build({ 0: { names: ["Shock"] }, 2: { names: ["Aftershock"] } });
			expect(await engine.scryfallAutocomplete("sho", 20)).toEqual(["Shock", "Aftershock"]);
			expect(of("scryfallAutocomplete").length).toBe(N);
			expect(of("scryfallAutocompleteNames").length).toBe(0);
		});

		test("a malformed names_key or names_bytes reads as no blob", async () => {
			for (const bad of [
				{ names_key: "card-names-v1-100", names_bytes: 10 },
				{ names_key: "store:card-names-v1-100.store:0", names_bytes: 0 },
				{ names_key: "store:card-names-v1-100.store:0" },
			]) {
				const calls: string[] = [];
				const manifest = { ...manifestOf(N), ...bad } as StoreManifest;
				const engine = new PartitionedEngine(
					(p) => fakeRemote(p, calls),
					manifest,
					async () => manifest,
					null,
				);
				await engine.scryfallAutocomplete("sho", 20);
				expect(calls.filter((c) => c.startsWith("scryfallAutocompleteNames:")).length).toBe(0);
				expect(calls.length).toBe(N);
			}
		});
	});

	test("autocomplete: merged prefix-first, deduped, capped", () => {
		expect(
			mergeAutocomplete(
				[
					["Shock", "Shocker"],
					["Aftershock", "Shock"],
				],
				"sho",
				3,
			),
		).toEqual(["Shock", "Shocker", "Aftershock"]);
	});

	// The merge key is `pg_trgm` similarity, not name length — the two shapes where the two
	// disagree, both taken from api.scryfall.com's own answers (2026-08-17) and pinned against
	// the single-store engine by core_api's autocomplete_merge_key_matches_the_single_store.
	test("autocomplete: a repeated trigram outranks being shorter", () => {
		// `igh` and `ght` each occur twice in "Light Up the Night", so its trigram SET is smaller
		// than that of the shorter "Lightning Angel".
		expect(mergeAutocomplete([["Lightning Angel"], ["Light Up the Night"]], "lig", 2)).toEqual([
			"Light Up the Night",
			"Lightning Angel",
		]);
	});

	test("autocomplete: sharing the query's closing window outranks being shorter", () => {
		// "Serra Avenger" ends in `er` and so carries the `er ` window `ser` closes with;
		// "Serenity" does not, and is five characters shorter for nothing.
		expect(mergeAutocomplete([["Serenity"], ["Serra Avenger"]], "ser", 2)).toEqual(["Serra Avenger", "Serenity"]);
	});

	// The prefix rank is asked of the COLLATED name: api.scryfall.com answers `q=gob` with
	// `_____ Goblin` first, which is a prefix match only once the underscores are gone.
	test("autocomplete: the prefix rank is collated", () => {
		expect(mergeAutocomplete([["Goblin Welder"], ["_____ Goblin", "Gobsmacked"]], "gob", 3)).toEqual([
			"_____ Goblin",
			"Gobsmacked",
			"Goblin Welder",
		]);
	});

	test("namesContaining: distinct names survive the cross-partition dedupe", async () => {
		const { engine } = build({
			0: { containing: [{ name: "Fire Bolt Two" }] },
			2: { containing: [{ name: "Bolt of Fire" }, { name: "Fire Bolt Two" }] },
		});
		const cards = await engine.scryfallNamesContaining(["fire", "bolt"], "", 2, "https://x");
		expect(cards.length).toBe(2); // two DISTINCT names → the caller reads ambiguous
	});

	// The whole-name rank is GLOBAL, and each partition can only apply it locally: the card the
	// query names sits in one archive and a name that merely carries its letters in another, so a
	// dedupe that only counts distinct names reads the pair as ambiguous. Scryfall answers the
	// card — `fuzzy=lightningbolt` is Lightning Bolt, not a tie with "Emeritus of Conflict //
	// Lightning Bolt" (measured 2026-08-16).
	test("namesContaining: a name that IS the query wins across partitions", async () => {
		const { engine } = build({
			0: { containing: [{ name: "Emeritus of Conflict // Lightning Bolt" }] },
			2: { containing: [{ name: "Lightning Bolt" }] },
		});
		const cards = await engine.scryfallNamesContaining(["lightning", "bolt"], "", 2, "https://x");
		expect(cards.map((c) => c.name)).toEqual(["Lightning Bolt"]);
	});

	// Separators and diacritics are folded on both sides, and a PRINTED name counts too: the
	// German printing of Lightning Bolt answers `fuzzy=blitzschlag` even when another partition
	// returns a card whose name merely contains those letters.
	test("namesContaining: the whole-name rank reads printed names, folded", async () => {
		const { engine } = build({
			0: { containing: [{ name: "Blitzschlag Storm" }] },
			2: { containing: [{ name: "Unmoored Ego", printed_name: "Ego à Deriva" }] },
		});
		const cards = await engine.scryfallNamesContaining(["ego", "a", "deriva"], "", 2, "https://x");
		expect(cards.map((c) => c.name)).toEqual(["Unmoored Ego"]);
	});

	test("histogram summing is key-wise", () => {
		expect(
			sumCounts([
				{ a: 1, b: 2 },
				{ b: 3, c: 4 },
			]),
		).toEqual({ a: 1, b: 5, c: 4 });
	});
});

describe("exact names route through the filter (backlog n6)", () => {
	// A name key's value: its one partition, N + its one SERVED partition (N + 4s + t in a filter
	// with tiers, t the other partitions' highest extras tier), or 255. The builders write `ns:` for
	// a served row, `nw:`/`nm:`/`nf:` for an extra's whole, face and flavor names and `na:` for an art
	// series' (`nm:` on every extra before x26); all hash as `nm:`.
	const named = (entries: { key: string; partition: number }[]) => filterOf(entries, ROUTING_FEATURE_NAME_KEYS);
	const tiered = (entries: { key: string; partition: number }[]) =>
		filterOf(entries, ROUTING_FEATURE_NAME_KEYS | ROUTING_FEATURE_NAME_TIERS);
	const SOLE = named([{ key: "ns:lightningbolt", partition: 2 }]);
	// The real card in 2, its art-series face in 0: several hold it, one holds it served.
	const SERVED = named([
		{ key: "ns:brainstorm", partition: 2 },
		{ key: "nm:brainstorm", partition: 0 },
	]);
	// Served in two partitions: nothing the filter can decide.
	const TWO_SERVED = named([
		{ key: "ns:fire", partition: 1 },
		{ key: "ns:fire", partition: 3 },
	]);

	// x26: Order // Chaos served in 3 and the fj25 front card Chaos (a whole-name extra) in 1; Night
	// // Day served in 3 and an extra naming `night` by a face in 0; Delver of Secrets // Insectile
	// Aberration served in 2 and its art-series faces in 0 — the keys the builders write for them
	// (`name_routing_keys_are_spelled_like_the_router_spells_them`). x27: the real `night` extra, the
	// Day // Night double-faced TOKEN, writes `ns:night` — see DFC_KEYS.
	const CHAOS_KEYS = [
		{ key: "ns:chaos", partition: 3 },
		{ key: "nw:chaos", partition: 1 },
		{ key: "ns:night", partition: 3 },
		{ key: "nm:night", partition: 0 },
		{ key: "ns:delverofsecrets", partition: 2 },
		{ key: "na:delverofsecrets", partition: 0 },
		{ key: "ns:lightningbolt", partition: 2 },
	];
	const CHAOS = tiered(CHAOS_KEYS);
	const chaosStores = {
		1: { exact: { name: "Chaos" }, exactRank: [3, "chaos", 0, 0.1] },
		3: { exact: { name: "Order // Chaos" }, exactRank: [2, "orderchaos", 1, 9.9] },
	};

	test("the spelling: collated, and not routed when non-ASCII survives the fold", () => {
		expect(nameKey("lim-dul's vault")).toBe("nm:limdulsvault");
		expect(nameKey("fire // ice")).toBe("nm:fireice");
		// Typographic quotes both sides drop are fine; a letter the two collations may disagree on is not.
		expect(nameKey("urza’s saga")).toBe("nm:urzassaga");
		expect(nameKey("アクスガルドの自慢屋")).toBeNull();
		expect(nameKey("   ")).toBeNull();
	});

	test("the seal: sole, served, ambiguous — and a filter without the feature answers nothing", () => {
		expect(SOLE.lookupName("nm:lightningbolt")).toEqual({ sole: 2 });
		expect(SERVED.lookupName("nm:brainstorm")).toEqual({ served: 2 });
		expect(TWO_SERVED.lookupName("nm:fire")).toBeNull();
		const unstamped = filterOf([{ key: "ns:lightningbolt", partition: 2 }]);
		expect(unstamped.lookupName("nm:lightningbolt")).toBeNull();
		// With tiers, a served name also says how high any other partition's extras hold it.
		expect(CHAOS.lookupName("nm:chaos")).toEqual({ served: 3, rival: 3 });
		expect(CHAOS.lookupName("nm:night")).toEqual({ served: 3, rival: 2 });
		expect(CHAOS.lookupName("nm:delverofsecrets")).toEqual({ served: 2, rival: 0 });
		expect(CHAOS.lookupName("nm:lightningbolt")).toEqual({ sole: 2 });
	});

	test("exact: a served FACE answer another partition's WHOLE-name extra outranks asks the rest, and answers the extra", async () => {
		// `exact=chaos` routes to 3, the one served holder — whose face answer is not final, because
		// the filter says another partition holds `chaos` whole (rival 3). The merge answers fj25.
		const { engine, calls } = build(chaosStores, undefined, CHAOS);
		expect(await engine.scryfallExactName("chaos", "", "https://x")).toEqual({ name: "Chaos" });
		expect(calls[0]).toBe("scryfallExactNameProbe:3");
		expect(calls.length).toBe(N);
	});

	test("exact: a served FACE answer another partition's extra ties on its tier asks the rest — the first NAME wins", async () => {
		// `exact=night` (and `day`) is the tvow Day // Night token on api.scryfall.com, 2026-09-26: both
		// cards carry the needle as a face, "daynight" comes before "nightday", and the served flag
		// and the score (Night // Day's is higher) never get a say.
		const { engine, calls } = build(
			{
				0: { exact: { name: "Day // Night" }, exactRank: [2, "daynight", 0, 0.1] },
				3: { exact: { name: "Night // Day" }, exactRank: [2, "nightday", 1, 9.9] },
			},
			undefined,
			CHAOS,
		);
		expect(await engine.scryfallExactName("night", "", "https://x")).toEqual({ name: "Day // Night" });
		expect(calls[0]).toBe("scryfallExactNameProbe:3");
		expect(calls.length).toBe(N);
	});

	test("exact: a served FACE answer settles on ONE probe when the others hold only art series", async () => {
		const { engine, calls } = build(
			{
				0: { exact: { name: "Delver of Secrets // Delver of Secrets (art series)" }, exactRank: [0, "", 0, 9.9] },
				2: {
					exact: { name: "Delver of Secrets // Insectile Aberration" },
					exactRank: [2, "delverofsecretsinsectileaberration", 1, 0.1],
				},
			},
			undefined,
			CHAOS,
		);
		expect(await engine.scryfallExactName("delver of secrets", "", "https://x")).toEqual({
			name: "Delver of Secrets // Insectile Aberration",
		});
		expect(calls).toEqual(["scryfallExactNameProbe:2"]);
	});

	// x27: a double-faced token's faces are WHOLE names, and the builders spell a face its own name
	// sorts before as SERVED. The Day // Night token in 0 (`nw:day`, `ns:night`) beside the served
	// Night // Day in 3; City's Blessing // Elemental in 1 (`ns:elemental`) beside a served card named
	// Elemental in 2; the served token Undercity // The Initiative in 2 beside an extra named Undercity
	// in 1 (a card the corpus does not hold: a served token's own joined name must not settle).
	const DFC = tiered([
		{ key: "nw:daynight", partition: 0 },
		{ key: "nw:day", partition: 0 },
		{ key: "ns:night", partition: 0 },
		{ key: "ns:nightday", partition: 3 },
		{ key: "ns:night", partition: 3 },
		{ key: "ns:day", partition: 3 },
		{ key: "nw:citysblessingelemental", partition: 1 },
		{ key: "nw:citysblessing", partition: 1 },
		{ key: "ns:elemental", partition: 1 },
		{ key: "ns:elemental", partition: 2 },
		{ key: "ns:undercitytheinitiative", partition: 2 },
		{ key: "ns:undercity", partition: 2 },
		{ key: "nw:undercity", partition: 1 },
	]);
	const elementalStores = {
		1: { exact: { name: "City's Blessing // Elemental" }, exactRank: [3, "citysblessingelemental", 0, "R 0 0 ", 0.1] },
		2: { exact: { name: "Elemental" }, exactRank: [3, "elemental", 1, "R 0 0 ", 9.9] },
	};
	const dayNightStores = {
		0: { exact: { name: "Day // Night" }, exactRank: [3, "daynight", 0, "", 0.1] },
		3: { exact: { name: "Night // Day" }, exactRank: [2, "nightday", 1, "", 9.9] },
	};

	test("exact: a double-faced token's face that comes first by name is spelled served — the name asks everyone", async () => {
		expect(DFC.lookupName("nm:night")).toBeNull();
		expect(DFC.lookupName("nm:elemental")).toBeNull();
		expect(DFC.lookupName("nm:day")).toEqual({ served: 3, rival: 3 });
		// `exact=elemental` is City's Blessing // Elemental on api.scryfall.com (2026-09-26), over
		// every card named Elemental; a served one would be no different.
		const elemental = build(elementalStores, undefined, DFC);
		expect(await elemental.engine.scryfallExactName("elemental", "", "https://x")).toEqual({
			name: "City's Blessing // Elemental",
		});
		expect(elemental.calls.length).toBe(N);
		const night = build(dayNightStores, undefined, DFC);
		expect(await night.engine.scryfallExactName("night", "", "https://x")).toEqual({ name: "Day // Night" });
		expect(night.calls.length).toBe(N);
		// `day`: the token is a whole-name rival (rival 3) of the served FACE answer, which asks the rest.
		const day = build(dayNightStores, undefined, DFC);
		expect(await day.engine.scryfallExactName("day", "", "https://x")).toEqual({ name: "Day // Night" });
		expect(day.calls[0]).toBe("scryfallExactNameProbe:3");
		expect(day.calls.length).toBe(N);
	});

	test("exact: a served whole-name answer settles only under the needle's own name", async () => {
		const { engine, calls } = build(
			{
				1: { exact: { name: "Undercity" }, exactRank: [3, "undercity", 0, "", 0.1] },
				2: { exact: { name: "Undercity // The Initiative" }, exactRank: [3, "undercitytheinitiative", 1, "", 9.9] },
			},
			undefined,
			DFC,
		);
		expect(DFC.lookupName("nm:undercity")).toEqual({ served: 2, rival: 3 });
		expect(await engine.scryfallExactName("undercity", "", "https://x")).toEqual({ name: "Undercity" });
		expect(calls[0]).toBe("scryfallExactNameProbe:2");
		expect(calls.length).toBe(N);
	});

	test("exact: a filter built before the tiers keeps the served route's old rule until a build republishes it", async () => {
		// The same keys, sealed without tiers (`#nm1` batches): the served holder's served reply
		// settles as it always did — the face answer, one probe — and nothing else changes.
		const { engine, calls } = build(
			chaosStores,
			undefined,
			named(CHAOS_KEYS.map((e) => ({ ...e, key: e.key.replace(/^n[wa]:/, "nm:") }))),
		);
		expect(await engine.scryfallExactName("chaos", "", "https://x")).toEqual({ name: "Order // Chaos" });
		expect(calls).toEqual(["scryfallExactNameProbe:3"]);
	});

	test("nameReplySettles: a served route with tiers settles on a HIGHER tier than the rival's — or on the whole-name tier served", () => {
		const whole = { served: 3, rival: 3, needle: "x" };
		const face = { served: 3, rival: 2, needle: "x" };
		const flavor = { served: 3, rival: 1, needle: "x" };
		const art = { served: 3, rival: 0, needle: "x" };
		// On the whole-name tier every rival is named the needle or sorts after it (a double-faced
		// token whose name sorts first is spelled served), so the served card NAMED THE NEEDLE decides.
		expect(nameReplySettles(whole, [3, "x", 1, "", 0], false)).toBe(true);
		expect(nameReplySettles(whole, [3, "x", 0, "", 9], false)).toBe(false);
		expect(nameReplySettles(whole, [2, "x", 1, "", 9], false)).toBe(false);
		// ...and no other: a served double-faced token answering under its own joined name, or a
		// route that carries no needle, asks the rest.
		expect(nameReplySettles(whole, [3, "xy", 1, "", 0], false)).toBe(false);
		expect(nameReplySettles({ served: 3, rival: 3 }, [3, "x", 1, "", 0], false)).toBe(false);
		expect(nameReplySettles(face, [3, "x", 0, "", 0], true)).toBe(true);
		expect(nameReplySettles(face, [3, "ax", 0, "", 0], true)).toBe(true);
		// On a face tie a rival's name may come first, served or not.
		expect(nameReplySettles(face, [2, "a", 1, "", 0], true)).toBe(false);
		expect(nameReplySettles(flavor, [2, "x", 0, "", 9], true)).toBe(true);
		expect(nameReplySettles(flavor, [1, "", 1, "", 0], true)).toBe(false);
		expect(nameReplySettles(art, [1, "", 0, "", 0], true)).toBe(true);
		expect(nameReplySettles(art, [0, "", 1, "", 0], true)).toBe(false);
		// A miss never settles a served route; a filter without tiers keeps the served-only rule.
		expect(nameReplySettles(whole, null, true)).toBe(false);
		expect(nameReplySettles({ served: 3 }, [2, "x", 1, "", 0], false)).toBe(true);
		expect(nameReplySettles({ served: 3 }, [3, "x", 0, "", 0], false)).toBe(false);
	});

	test("beatsExactRank: the higher tier, then the LOWER name, then served, then the LOWER tie key, then the higher score", () => {
		expect(beatsExactRank([3, "chaos", 0, "", 0.1], [2, "orderchaos", 1, "", 9.9])).toBe(true);
		expect(beatsExactRank([2, "daynight", 0, "", 0.1], [2, "nightday", 1, "", 9.9])).toBe(true);
		expect(beatsExactRank([2, "nightday", 1, "", 9.9], [2, "daynight", 0, "", 0.1])).toBe(false);
		expect(beatsExactRank([3, "citysblessingelemental", 0, "", 0.1], [3, "elemental", 0, "", 9.9])).toBe(true);
		expect(beatsExactRank([3, "earthrumble", 1, "Z", 0.1], [3, "earthrumble", 0, "", 9.9])).toBe(true);
		// x27: of one name and served class the lower tie key — `exact=armed` is the fmsc front card,
		// "(Theme color: {B})", over fj25's "(Theme color: {W})" that outscores it.
		expect(beatsExactRank([3, "armed", 0, " 0 0 themecolorb", 0.1], [3, "armed", 0, " 0 0 themecolorw", 9.9])).toBe(
			true,
		);
		expect(beatsExactRank([3, "armed", 0, " 0 0 themecolorw", 9.9], [3, "armed", 0, " 0 0 themecolorb", 0.1])).toBe(
			false,
		);
		// Colors first: "" (colorless) < "B" < "G" < "R" < "RG".
		expect(beatsExactRank([3, "ox", 0, "G 2c01 2c01 ", 0.1], [3, "ox", 0, "W 2c00 2c01 ", 9.9])).toBe(true);
		expect(beatsExactRank([3, "x", 0, "R 0 0 ", 0.1], [3, "x", 0, "RG 0 0 ", 9.9])).toBe(true);
		expect(beatsExactRank([3, "x", 1, "", 0.2], [3, "x", 1, "", 0.1])).toBe(true);
		expect(beatsExactRank([3, "x", 1, "", 0.1], [3, "x", 1, "", 0.1])).toBe(false);
		expect(beatsExactRank([0, "", 0, "", 0], null)).toBe(true);
	});

	test("exact: a name ONE partition holds is ONE probe", async () => {
		const { engine, calls } = build({ 2: { exact: { name: "Lightning Bolt" } } }, undefined, SOLE);
		expect(await engine.scryfallExactName("lightning bolt", "", "https://x")).toEqual({ name: "Lightning Bolt" });
		expect(calls).toEqual(["scryfallExactNameProbe:2"]);
	});

	test("exact: a set-restricted miss where the name lives is the answer — it holds the name, so no one else does", async () => {
		const { engine, calls } = build({ 2: { exactRank: null, present: true } }, undefined, SOLE);
		expect(await engine.scryfallExactName("lightning bolt", "lea", "https://x")).toBeNull();
		expect(calls).toEqual(["scryfallExactNameProbe:2"]);
	});

	test("exact: a sole hint the partition cannot confirm asks the rest — N probes, never a wrong answer", async () => {
		// The filter was never built with this name (its bytes read "1" by chance), and the card is in 3.
		const garbage = named([{ key: "ns:lightningbolt", partition: 1 }]);
		const { engine, calls } = build({ 3: { exact: { name: "Real" } } }, undefined, garbage);
		expect(await engine.scryfallExactName("lightning bolt", "", "https://x")).toEqual({ name: "Real" });
		expect(calls.length).toBe(N);
		expect(calls[0]).toBe("scryfallExactNameProbe:1");
	});

	test("exact: the one SERVED holder answering served is the answer, whatever the others hold", async () => {
		const { engine, calls } = build(
			{
				0: { exact: { name: "Brainstorm // Brainstorm (art series)" }, exactRank: [2, "", 0, 9.9] },
				2: { exact: { name: "Brainstorm" }, exactRank: [3, "", 1, 0.1] },
			},
			undefined,
			SERVED,
		);
		expect(await engine.scryfallExactName("brainstorm", "", "https://x")).toEqual({ name: "Brainstorm" });
		expect(calls).toEqual(["scryfallExactNameProbe:2"]);
	});

	test("exact: a served route that answers only an extra asks the rest and merges in partition order", async () => {
		// `set=` admitted only the served holder's memorabilia printing; the art-series card in 0
		// scores higher on the same served-0 footing and wins, as the fan-out would have said.
		const { engine, calls } = build(
			{
				0: { exact: { name: "art series" }, exactRank: [2, "", 0, 9.9] },
				2: { exact: { name: "memorabilia" }, exactRank: [3, "", 0, 0.1] },
			},
			undefined,
			SERVED,
		);
		expect(await engine.scryfallExactName("brainstorm", "wc98", "https://x")).toEqual({ name: "memorabilia" });
		expect(calls.length).toBe(N);
		// A tie between the routed reply and a later one keeps the LOWER partition, routed or not.
		const tie = build(
			{
				0: { exact: { name: "lower" }, exactRank: [3, "", 0, 5] },
				2: { exact: { name: "routed" }, exactRank: [3, "", 0, 5] },
			},
			undefined,
			SERVED,
		);
		expect(await tie.engine.scryfallExactName("brainstorm", "", "https://x")).toEqual({ name: "lower" });
	});

	// Backlog n13: a printing whose flavor names sit on its FACES is keyed by their join, and the
	// builders emit that join as one more name key — so the needle routes like any other name. The
	// keys are the literal lines `name_routing_keys_of` writes for sld/1079 and sld/1807
	// (`a_face_flavor_name_is_one_joined_key` in engine/builder/src/transform.rs).
	test("exact: a face-level flavor name is ONE probe, to the partition holding its printing", async () => {
		const FACES = named([
			{ key: "ns:blightsteelcolossusblightsteelcolossus", partition: 3 },
			{ key: "ns:blightsteelcolossus", partition: 3 },
			{ key: "ns:megatronmegatron", partition: 3 },
			{ key: "ns:kardurdoomscourgekardurdoomscourge", partition: 1 },
			{ key: "ns:kardurdoomscourge", partition: 1 },
			{ key: "ns:chucky", partition: 1 },
		]);
		const megatron = build(
			{ 3: { exact: { name: "Blightsteel Colossus // Blightsteel Colossus" } } },
			undefined,
			FACES,
		);
		expect(await megatron.engine.scryfallExactName("megatron // megatron", "", "https://x")).toEqual({
			name: "Blightsteel Colossus // Blightsteel Colossus",
		});
		expect(megatron.calls).toEqual(["scryfallExactNameProbe:3"]);
		const chucky = build({ 1: { exact: { name: "Kardur, Doomscourge // Kardur, Doomscourge" } } }, undefined, FACES);
		expect(await chucky.engine.scryfallExactName("chucky", "", "https://x")).toEqual({
			name: "Kardur, Doomscourge // Kardur, Doomscourge",
		});
		expect(chucky.calls).toEqual(["scryfallExactNameProbe:1"]);
		// A set-restricted miss is settled there too: the partition holds the name (`present`).
		const scoped = build({ 1: { exactRank: null, present: true } }, undefined, FACES);
		expect(await scoped.engine.scryfallExactName("chucky", "lea", "https://x")).toBeNull();
		expect(scoped.calls).toEqual(["scryfallExactNameProbe:1"]);
	});

	test("exact: an undecidable name, or a filter without name keys, probes every partition once", async () => {
		const two = build({ 1: { exact: { name: "Fire // Ice" }, exactRank: [2, "", 1, 0.7] } }, undefined, TWO_SERVED);
		expect(await two.engine.scryfallExactName("fire", "", "https://x")).toEqual({ name: "Fire // Ice" });
		expect(two.calls.length).toBe(N);
		const old = build(
			{ 2: { exact: { name: "Lightning Bolt" } } },
			undefined,
			filterOf([{ key: "ns:lightningbolt", partition: 2 }]),
		);
		await old.engine.scryfallExactName("lightning bolt", "", "https://x");
		expect(old.calls.length).toBe(N);
	});

	describe("collection names", () => {
		const names = (...folded: string[]) => folded.map((f) => ({ folded: f, setCode: "" }));
		const MANY = named([
			{ key: "ns:lightningbolt", partition: 2 },
			{ key: "ns:counterspell", partition: 2 },
			{ key: "ns:opt", partition: 3 },
			// Served in two partitions: no route.
			{ key: "ns:mystery", partition: 1 },
			{ key: "ns:mystery", partition: 3 },
		]);
		const names0 = (got: { names: (Uint8Array | null)[] }) => got.names.map(cardOf);

		test("routed names go to their own partitions only, each asked for its own names — one round", async () => {
			const { engine, calls } = build(
				{
					2: { rankByName: { "lightning bolt": [3, "", 1, 0], counterspell: [3, "", 1, 0] } },
					3: { rankByName: { opt: [3, "", 1, 0] } },
				},
				undefined,
				MANY,
			);
			const got = await engine.scryfallCollectionBatch(
				{ keys: [], trees: [], names: names("lightning bolt", "opt", "counterspell") },
				"https://x",
			);
			expect(names0(got)).toEqual([
				{ p: 2, name: "lightning bolt" },
				{ p: 3, name: "opt" },
				{ p: 2, name: "counterspell" },
			]);
			expect(calls.sort()).toEqual(["scryfallCollectionBatch[|t0|n1]:3", "scryfallCollectionBatch[|t0|n2]:2"]);
		});

		test("a routed name its partition does not settle is asked of every other one, and merged in order", async () => {
			const garbage = named([{ key: "ns:lightningbolt", partition: 1 }]);
			const { engine, calls } = build({ 3: { rankByName: { "lightning bolt": [3, "", 1, 0] } } }, undefined, garbage);
			const got = await engine.scryfallCollectionBatch(
				{ keys: [], trees: [], names: names("lightning bolt") },
				"https://x",
			);
			expect(names0(got)).toEqual([{ p: 3, name: "lightning bolt" }]);
			expect(calls.length).toBe(N);
			expect(calls.filter((c) => c.endsWith(":1"))).toEqual(["scryfallCollectionBatch[|t0|n1]:1"]);
		});

		test("a served name another partition holds WHOLE as an extra is merged tier-first; a face-only rival settles", async () => {
			// `{"name":"Chaos"}` is the fj25 front card on api.scryfall.com (2026-09-26), like `exact=`.
			const { engine, calls } = build(
				{
					1: { rankByName: { chaos: [3, "", 0, 0] } },
					2: { rankByName: { "delver of secrets": [2, "", 1, 0] } },
					3: { rankByName: { chaos: [2, "", 1, 9] } },
				},
				undefined,
				CHAOS,
			);
			const got = await engine.scryfallCollectionBatch(
				{ keys: [], trees: [], names: names("chaos", "delver of secrets") },
				"https://x",
			);
			expect(names0(got)).toEqual([
				{ p: 1, name: "chaos" },
				{ p: 2, name: "delver of secrets" },
			]);
			// Round 1 asks each name's route (3 and 2); only `chaos` is unsettled, and the repair
			// round asks it of every partition round 1 did not ask it of — 0, 1 and 2.
			expect(calls.sort()).toEqual([
				"scryfallCollectionBatch[|t0|n1]:0",
				"scryfallCollectionBatch[|t0|n1]:1",
				"scryfallCollectionBatch[|t0|n1]:2",
				"scryfallCollectionBatch[|t0|n1]:2",
				"scryfallCollectionBatch[|t0|n1]:3",
			]);
		});

		test("a sole partition's miss is settled by presence — no second round", async () => {
			const { engine, calls } = build({ 2: { rankByName: {}, presentNames: ["lightning bolt"] } }, undefined, SOLE);
			const got = await engine.scryfallCollectionBatch(
				{ keys: [], trees: [], names: [{ folded: "lightning bolt", setCode: "lea" }] },
				"https://x",
			);
			expect(names0(got)).toEqual([null]);
			expect(calls).toEqual(["scryfallCollectionBatch[|t0|n1]:2"]);
		});

		test("one unrouted name calls every partition — but the routed names still go only to theirs", async () => {
			const { engine, calls } = build(
				{
					1: { rankByName: { mystery: [3, "", 1, 0] } },
					2: { rankByName: { "lightning bolt": [3, "", 1, 0] } },
				},
				undefined,
				MANY,
			);
			const got = await engine.scryfallCollectionBatch(
				{ keys: [], trees: [], names: names("lightning bolt", "mystery") },
				"https://x",
			);
			expect(names0(got)).toEqual([
				{ p: 2, name: "lightning bolt" },
				{ p: 1, name: "mystery" },
			]);
			expect(calls.sort()).toEqual([
				"scryfallCollectionBatch[|t0|n1]:0",
				"scryfallCollectionBatch[|t0|n1]:1",
				"scryfallCollectionBatch[|t0|n1]:3",
				"scryfallCollectionBatch[|t0|n2]:2",
			]);
		});

		// x20: a name beside a SET can miss on its route — the served card may have no printing in
		// it — and that miss proves nothing about the other partitions' extras of the name, so the
		// router used to ask them in a second round. Measured on the batch-wide `?q=` filter the
		// route had until 2026-10-08, which missed the same way: DeckGen's `?q=(is:commander)` deck
		// lists of 60–75 names cost 19–20 calls on ten partitions for 515 of 841 batches (09-26),
		// where one round is 10. `{name, set}` is what is left that rides.
		const inSet = (...folded: string[]) => folded.map((f) => ({ folded: f, setCode: "ice" }));

		test("a 70-name `{name, set}` list missing most names is ONE round of N calls, and the fan-out's answer", async () => {
			const deck = Array.from({ length: 70 }, (_, i) => `card ${i}`);
			const owner = (i: number) => i % N;
			// Every seventh name is also an extras-only card (an art-series face) one partition over.
			const served = (i: number) => i % 7 === 0;
			const routing = named(
				deck.flatMap((name, i) => [
					{ key: `ns:${name.replace(" ", "")}`, partition: owner(i) },
					...(served(i) ? [{ key: `nm:${name.replace(" ", "")}`, partition: (owner(i) + 1) % N }] : []),
				]),
			);
			// The set holds every fifth name where it lives; card 7's served card is not in it and its
			// extra is, card 35's served card and its extra both are.
			const perPartition: Record<number, Record<string, unknown>> = {};
			for (let p = 0; p < N; p++) perPartition[p] = { rankByName: {}, presentNames: [] };
			const at = (p: number) => perPartition[p] as { rankByName: Record<string, NameRank>; presentNames: string[] };
			for (const [i, name] of deck.entries()) {
				at(owner(i)).presentNames.push(name);
				if (i % 5 === 0) at(owner(i)).rankByName[name] = [3, "", 1, 0];
			}
			at((owner(7) + 1) % N).rankByName["card 7"] = [3, "", 0, 0];
			at((owner(35) + 1) % N).rankByName["card 35"] = [3, "", 0, 9];

			const routed = build(perPartition, undefined, routing);
			const got = await routed.engine.scryfallCollectionBatch(
				{ keys: [], trees: [], names: inSet(...deck) },
				"https://x",
			);
			expect(routed.calls.length).toBe(N);
			expect(routed.engine.collectionRounds).toBe(1);

			// Parity: exactly what asking every partition for every name answers.
			const fanOut = build(perPartition, undefined, null);
			const everywhere = await fanOut.engine.scryfallCollectionBatch(
				{ keys: [], trees: [], names: inSet(...deck) },
				"https://x",
			);
			expect(names0(got)).toEqual(names0(everywhere));
			expect(got.nameRanks).toEqual(everywhere.nameRanks);
			expect(names0(got).filter((c) => c !== null).length).toBe(15);
			expect(names0(got)[7]).toEqual({ p: (owner(7) + 1) % N, name: "card 7" });
			expect(names0(got)[35]).toEqual({ p: owner(35), name: "card 35" });
		});

		test("a served name rides only calls round 1 makes anyway: alone it is its route, then the rest", async () => {
			const { engine, calls } = build({ 0: { rankByName: { brainstorm: [3, "", 0, 0] } } }, undefined, SERVED);
			const got = await engine.scryfallCollectionBatch(
				{ keys: [], trees: [], names: inSet("brainstorm") },
				"https://x",
			);
			expect(names0(got)).toEqual([{ p: 0, name: "brainstorm" }]);
			// Round 1 is its route (2); the repair round the three partitions that have not answered it.
			expect(calls.slice(0, 1)).toEqual(["scryfallCollectionBatch[|t0|n1]:2"]);
			expect(calls.slice(1).sort()).toEqual([
				"scryfallCollectionBatch[|t0|n1]:0",
				"scryfallCollectionBatch[|t0|n1]:1",
				"scryfallCollectionBatch[|t0|n1]:3",
			]);
			expect(engine.collectionRounds).toBe(2);
		});

		test("a served name with a set rides beside another route's call; one with no set stays on its route", async () => {
			// Beside a name routed to 0, a served name routed to 2: with a set it is sent to 0 as well.
			const routing = named([
				{ key: "ns:brainstorm", partition: 2 },
				{ key: "nm:brainstorm", partition: 0 },
				{ key: "ns:opt", partition: 0 },
			]);
			const perPartition = {
				0: { rankByName: { opt: [3, "", 1, 0] } },
				2: { rankByName: { brainstorm: [3, "", 1, 0] } },
			};
			const withSet = build(perPartition, undefined, routing);
			await withSet.engine.scryfallCollectionBatch(
				{ keys: [], trees: [], names: [...names("opt"), { folded: "brainstorm", setCode: "ice" }] },
				"https://x",
			);
			expect(withSet.calls.sort()).toEqual(["scryfallCollectionBatch[|t0|n1]:2", "scryfallCollectionBatch[|t0|n2]:0"]);

			const plain = build(perPartition, undefined, routing);
			// No set: the served card always answers on its route.
			await plain.engine.scryfallCollectionBatch(
				{ keys: [], trees: [], names: names("opt", "brainstorm") },
				"https://x",
			);
			expect(plain.calls.sort()).toEqual(["scryfallCollectionBatch[|t0|n1]:0", "scryfallCollectionBatch[|t0|n1]:2"]);
			expect(plain.engine.collectionRounds).toBe(1);
		});

		// ── x47: the route says where a name it did not settle lives ───────────────────────────────
		//
		// The filter reads a hint for most names no card carries, so one misspelt name in a deck list
		// went to the partition named by accident and then, in a second round, to every other one:
		// 299 of DeckGen's 14,526 batches on 2026-09-30 (`n=60 ... calls=21 rounds=2 found=59`).

		/** A build that publishes a names index: the router then tells each partition its routes. */
		const indexed = () => ({ ...manifestOf(N), names_key: "store:card-names-v1-100.store:0", names_bytes: 10 });
		const batches = (calls: string[]) => calls.filter((c) => c.startsWith("scryfallCollectionBatch"));
		/** Every partition's fake with the same names index beside it. */
		const withIndex = (perPartition: Record<number, Record<string, unknown>>, holders: Record<string, number[]>) =>
			Object.fromEntries(Array.from({ length: N }, (_, p) => [p, { ...(perPartition[p] ?? {}), holders }]));

		test("x47: a name no card carries ends in round one, behind whatever hint the filter read", async () => {
			for (const hint of [{ sole: 1 }, { served: 1, rival: 0 }, { served: 1, rival: 3 }]) {
				const keys =
					"sole" in hint
						? [{ key: "ns:lightnigbolt", partition: 1 }]
						: [
								{ key: "ns:lightnigbolt", partition: 1 },
								{ key: `${hint.rival === 0 ? "na" : "nw"}:lightnigbolt`, partition: 2 },
							];
				const garbage = tiered(keys);
				expect(garbage.lookupName("nm:lightnigbolt")).toEqual(hint);
				const batch = { keys: [], trees: [], names: names("lightnig bolt") };
				const { engine, calls } = build(withIndex({}, {}), undefined, garbage, indexed());
				const got = await engine.scryfallCollectionBatch(batch, "https://x");
				expect(names0(got)).toEqual([null]);
				expect(got.nameRanks).toEqual([null]);
				expect(batches(calls)).toEqual(["scryfallCollectionBatch[|t0|n1]:1"]);
				expect(engine.collectionRounds).toBe(1);
				expect(engine.collectionRepair).toBeNull();
				expect(engine.collectionLocated).toBe(1);

				// The build before x47 (its objects say nothing): the same answer, in two rounds of N calls.
				const before = build({}, undefined, garbage, indexed());
				const old = await before.engine.scryfallCollectionBatch(batch, "https://x");
				expect(names0(old)).toEqual(names0(got));
				expect(old.nameRanks).toEqual(got.nameRanks);
				expect(before.calls.length).toBe(N);
				expect(before.engine.collectionRounds).toBe(2);
				expect(before.engine.collectionRepair).toBe("name:1");
				expect(before.engine.collectionLocated).toBe(0);
			}
		});

		test("x47: production's shape — a deck list with misspelt names is one round, and the fan-out's answer", async () => {
			// 60 names over the four partitions; six of them misspelt, each behind a hint to some
			// partition. Before: every partition in round 1, every partition again in round 2.
			const deck = Array.from({ length: 60 }, (_, i) => (i % 10 === 3 ? `typo ${i}` : `card ${i}`));
			const owner = (i: number) => (i * 7) % N;
			const routing = named(deck.map((name, i) => ({ key: `ns:${name.replace(" ", "")}`, partition: owner(i) })));
			const perPartition: Record<number, { rankByName: Record<string, NameRank> }> = {};
			for (let p = 0; p < N; p++) perPartition[p] = { rankByName: {} };
			const holders: Record<string, number[]> = {};
			for (const [i, name] of deck.entries()) {
				if (name.startsWith("typo")) continue;
				(perPartition[owner(i)] as { rankByName: Record<string, NameRank> }).rankByName[name] = [3, "", 1, 0];
				holders[name] = [owner(i)];
			}
			const batch = { keys: [], trees: [], names: names(...deck) };
			const now = build(withIndex(perPartition, holders), undefined, routing, indexed());
			const got = await now.engine.scryfallCollectionBatch(batch, "https://x");
			expect(batches(now.calls).length).toBe(N);
			expect(now.engine.collectionRounds).toBe(1);
			expect(now.engine.collectionLocated).toBe(6);
			expect(names0(got).filter((c) => c === null).length).toBe(6);

			const before = build(perPartition, undefined, routing, indexed());
			const old = await before.engine.scryfallCollectionBatch(batch, "https://x");
			expect(before.calls.length).toBe(2 * N);
			expect(before.engine.collectionRounds).toBe(2);
			expect(before.engine.collectionRepair).toBe("name:6");
			const fanOut = build(perPartition, undefined, null);
			const everywhere = await fanOut.engine.scryfallCollectionBatch(batch, "https://x");
			for (const answer of [old, everywhere]) {
				expect(names0(got)).toEqual(names0(answer));
				expect(got.nameRanks).toEqual(answer.nameRanks);
			}
		});

		test("x47: a hint that named the wrong partition asks the one that holds the name, not all of them", async () => {
			const garbage = named([{ key: "ns:lightningbolt", partition: 1 }]);
			const stores = { 3: { rankByName: { "lightning bolt": [3, "", 1, 0] } } };
			const { engine, calls } = build(withIndex(stores, { "lightning bolt": [3] }), undefined, garbage, indexed());
			const got = await engine.scryfallCollectionBatch(
				{ keys: [], trees: [], names: names("lightning bolt") },
				"https://x",
			);
			expect(names0(got)).toEqual([{ p: 3, name: "lightning bolt" }]);
			expect(batches(calls)).toEqual(["scryfallCollectionBatch[|t0|n1]:1", "scryfallCollectionBatch[|t0|n1]:3"]);
			expect(engine.collectionRounds).toBe(2);
			expect(engine.collectionRepair).toBe("name:1");
			expect(engine.collectionLocated).toBe(1);
		});

		test("x47: a served answer another partition's extras outrank asks only the holders — the same card", async () => {
			const stores = {
				1: { rankByName: { chaos: [3, "", 0, 0] } },
				2: { rankByName: { "delver of secrets": [2, "", 1, 0] } },
				3: { rankByName: { chaos: [2, "", 1, 9] } },
			};
			const batch = { keys: [], trees: [], names: names("chaos", "delver of secrets") };
			const { engine, calls } = build(withIndex(stores, { chaos: [1, 3] }), undefined, CHAOS, indexed());
			const got = await engine.scryfallCollectionBatch(batch, "https://x");
			expect(names0(got)).toEqual([
				{ p: 1, name: "chaos" },
				{ p: 2, name: "delver of secrets" },
			]);
			// Round 1: each name's route (3 and 2). The repair: `chaos` of partition 1 alone — where it
			// was 0, 1 and 2 (the test above).
			expect(batches(calls).sort()).toEqual([
				"scryfallCollectionBatch[|t0|n1]:1",
				"scryfallCollectionBatch[|t0|n1]:2",
				"scryfallCollectionBatch[|t0|n1]:3",
			]);
			// Only the unsettled name was located: `delver of secrets` settled on its route.
			expect(calls.filter((c) => c.startsWith("located"))).toEqual(["located[chaos]:3"]);
			const before = build(stores, undefined, CHAOS, indexed());
			const old = await before.engine.scryfallCollectionBatch(batch, "https://x");
			expect(names0(old)).toEqual(names0(got));
			expect(old.nameRanks).toEqual(got.nameRanks);
		});

		test("x47: holders from another build, or naming a partition this build has not, are not used", async () => {
			const garbage = named([{ key: "ns:lightningbolt", partition: 1 }]);
			const stores = { 3: { rankByName: { "lightning bolt": [3, "", 1, 0] } } };
			for (const lie of [
				{ holders: {}, holdersBuiltAt: "99" },
				{ holders: { "lightning bolt": [N] } },
				{ holders: { "lightning bolt": [1.5] } },
			]) {
				const perPartition = Object.fromEntries(
					Array.from({ length: N }, (_, p) => [p, { ...((stores as Record<number, object>)[p] ?? {}), ...lie }]),
				);
				const { engine, calls } = build(perPartition, undefined, garbage, indexed());
				const got = await engine.scryfallCollectionBatch(
					{ keys: [], trees: [], names: names("lightning bolt") },
					"https://x",
				);
				// Every other partition is asked, as before, and the card is found.
				expect(names0(got)).toEqual([{ p: 3, name: "lightning bolt" }]);
				expect(batches(calls).length).toBe(N);
				expect(engine.collectionLocated).toBe(0);
			}
		});

		test("x47: only a route is asked to locate — not an unrouted name's partitions, a riding name's, or a build with no index", async () => {
			const holders = {};
			// An unrouted name (served in two partitions) beside a routed miss: every partition is called
			// for `mystery`, and only partition 2 — `lightnig bolt`'s route — locates anything.
			const routing = named([
				{ key: "ns:lightnigbolt", partition: 2 },
				{ key: "ns:mystery", partition: 1 },
				{ key: "ns:mystery", partition: 3 },
			]);
			const mixed = build(withIndex({}, holders), undefined, routing, indexed());
			await mixed.engine.scryfallCollectionBatch(
				{ keys: [], trees: [], names: names("lightnig bolt", "mystery") },
				"https://x",
			);
			expect(mixed.calls.filter((c) => c.startsWith("located"))).toEqual(["located[lightnig bolt]:2"]);
			expect(mixed.engine.collectionRounds).toBe(1);
			expect(batches(mixed.calls).length).toBe(N);

			// A riding name (served-routed, beside a set) is asked of every partition round 1
			// calls. When that is all of them there is nothing left to locate it in...
			const ridingRouting = named([
				{ key: "ns:brainstorm", partition: 2 },
				{ key: "nm:brainstorm", partition: 0 },
				{ key: "ns:mystery", partition: 1 },
				{ key: "ns:mystery", partition: 3 },
			]);
			const wide = build(withIndex({}, holders), undefined, ridingRouting, indexed());
			await wide.engine.scryfallCollectionBatch(
				{ keys: [], trees: [], names: [...inSet("brainstorm"), ...names("mystery")] },
				"https://x",
			);
			expect(wide.calls.filter((c) => c.startsWith("located"))).toEqual([]);
			expect(wide.engine.collectionRounds).toBe(1);
			// ...and when round 1 is its route alone, the route says who else holds it: the served
			// card in 2 has no printing in the set, and only partition 0 — the extra's — is asked after it.
			const alone = build(
				withIndex({ 0: { rankByName: { brainstorm: [3, "", 0, 0] } } }, { brainstorm: [0, 2] }),
				undefined,
				SERVED,
				indexed(),
			);
			const got = await alone.engine.scryfallCollectionBatch(
				{ keys: [], trees: [], names: inSet("brainstorm") },
				"https://x",
			);
			expect(names0(got)).toEqual([{ p: 0, name: "brainstorm" }]);
			expect(batches(alone.calls)).toEqual(["scryfallCollectionBatch[|t0|n1]:2", "scryfallCollectionBatch[|t0|n1]:0"]);

			// No names index in the manifest: no partition is asked to locate, and the repair is the fan-out.
			const garbage = named([{ key: "ns:lightnigbolt", partition: 2 }]);
			const bare = build(withIndex({}, holders), undefined, garbage);
			await bare.engine.scryfallCollectionBatch({ keys: [], trees: [], names: names("lightnig bolt") }, "https://x");
			expect(bare.calls.filter((c) => c.startsWith("located"))).toEqual([]);
			expect(batches(bare.calls).length).toBe(N);
			expect(bare.engine.collectionRounds).toBe(2);
		});
	});

	describe('a `!"Name"` search is pinned to the name\'s one partition', () => {
		const exactTree = (value: string) =>
			JSON.stringify({
				node_type: "AndNode",
				kwargs: {
					operands: [
						{ node_type: "ExactNameNode", kwargs: { value } },
						{ node_type: "NotNode", kwargs: { operand: { node_type: "TrueNode", kwargs: {} } } },
					],
				},
			});
		const pinned = { ...OPTS, filterTreeJson: exactTree("lightningbolt") };

		test("a sole route asks that partition alone, carrying this isolate's N", async () => {
			const { engine, calls } = build({}, undefined, SOLE);
			await engine.scryfallSearch(pinned, "https://x");
			await engine.searchCardsAsJson(pinned, "rows");
			expect(calls).toEqual([`scryfallSearch[${N}]:2`, `searchCardsAsJson[${N}]:2`]);
			expect(engine.pinnedAnswer).toBe(true);
		});

		test("an EMPTY pinned answer is not trusted: the gather answers", async () => {
			const { engine, calls } = build({ 2: { totalCards: 0 } }, undefined, SOLE);
			await engine.searchCardsAsObjects(pinned);
			expect(calls[0]).toBe(`searchCardsAsObjects[${N}]:2`);
			expect(calls.filter((c) => c.startsWith("gatherSearchAsObjects")).length).toBe(1);
			expect(engine.pinnedAnswer).toBe(false);
			expect(engine.partitionCalls).toBe(2);
		});

		test("a served route, or no route, gathers", async () => {
			const served = build({}, undefined, SERVED);
			await served.engine.searchCardsAsObjects({ ...OPTS, filterTreeJson: exactTree("brainstorm") });
			expect(served.calls.map((c) => c.split(":")[0])).toEqual(["gatherSearchAsObjects"]);
			// A name the filter never held reads an arbitrary byte, which may well name a partition:
			// that partition's empty answer is what sends it to the gather.
			const nothing = { totalCards: 0 };
			const none = build({ 0: nothing, 1: nothing, 2: nothing, 3: nothing }, undefined, SOLE);
			await none.engine.searchCardsAsObjects({ ...OPTS, filterTreeJson: exactTree("notacard") });
			expect(none.calls.some((c) => c.startsWith("gatherSearchAsObjects"))).toBe(true);
		});
	});

	// x66: `scryfallid:<uuid>` names one PRINTING, and the routing filter's printing-id keys — the
	// hint `/cards/<id>` already routes by — say which partition holds it.
	describe("a `scryfallid:` search is pinned to the printing's one partition", () => {
		const PRINTING = "860aa0fe-0337-458c-b864-5ef5733fbae6";
		const idTree = (id: string, attribute = "scryfall_id") =>
			JSON.stringify({
				node_type: "AndNode",
				kwargs: {
					operands: [
						{
							node_type: "CardBinaryOperatorNode",
							kwargs: {
								lhs: { node_type: "CardAttributeNode", kwargs: { attribute_name: attribute } },
								op: ":",
								rhs: { node_type: "StringValueNode", kwargs: { value: id } },
							},
						},
						{ node_type: "NotNode", kwargs: { operand: { node_type: "TrueNode", kwargs: {} } } },
					],
				},
			});
		const ROUTED = filterOf([{ key: scryfallIdKey(PRINTING), partition: 3 }]);
		const pinned = { ...OPTS, filterTreeJson: idTree(PRINTING) };

		test("the hinted partition alone is asked — one call, not the gather's N", async () => {
			const { engine, calls } = build({}, undefined, ROUTED);
			await engine.scryfallSearch(pinned, "https://x");
			await engine.searchCardsAsJson(pinned, "rows");
			expect(calls).toEqual([`scryfallSearch[${N}]:3`, `searchCardsAsJson[${N}]:3`]);
			expect(engine.pinnedAnswer).toBe(true);
		});

		test("the id is read in either case", async () => {
			const { engine, calls } = build({}, undefined, ROUTED);
			await engine.scryfallSearch({ ...OPTS, filterTreeJson: idTree(PRINTING.toUpperCase()) }, "https://x");
			expect(calls).toEqual([`scryfallSearch[${N}]:3`]);
		});

		test("an EMPTY pinned answer is not trusted: the gather answers", async () => {
			// An id no card has reads an arbitrary cell, and a real printing can be excluded by the
			// query's other terms; neither can be told from here, so both cost what they cost before.
			const { engine, calls } = build({ 3: { totalCards: 0 } }, undefined, ROUTED);
			await engine.searchCardsAsObjects(pinned);
			expect(calls[0]).toBe(`searchCardsAsObjects[${N}]:3`);
			expect(calls.filter((c) => c.startsWith("gatherSearchAsObjects")).length).toBe(1);
			expect(engine.pinnedAnswer).toBe(false);
		});

		test("without a routing filter, and for an illustration id, the query gathers", async () => {
			const unrouted = build({}, undefined, null);
			await unrouted.engine.searchCardsAsObjects(pinned);
			expect(unrouted.calls.map((c) => c.split(":")[0])).toEqual(["gatherSearchAsObjects"]);
			// An artwork is shared across oracle cards in different partitions; it is never pinned.
			const art = build({}, undefined, ROUTED);
			await art.engine.searchCardsAsObjects({ ...OPTS, filterTreeJson: idTree(PRINTING, "illustration_id") });
			expect(art.calls.map((c) => c.split(":")[0])).toEqual(["gatherSearchAsObjects"]);
		});
	});
});

// n15: a gathered search carries the build it is pinned to, so its coordinator may answer a
// name-only filter from its names index — and only when the manifest names a names blob at all.
describe("a gathered search carries its build to the coordinator's names index (n15)", () => {
	function recording(withNames: boolean) {
		const seen: { method: string; opts: Record<string, unknown> }[] = [];
		const manifest = withNames
			? { ...manifestOf(N), names_key: "store:card-names-v1-100.store:0", names_bytes: 10 }
			: manifestOf(N);
		const record = (method: string, answer: unknown) => async (opts: Record<string, unknown>) => {
			seen.push({ method, opts });
			return answer;
		};
		const engine = new PartitionedEngine(
			() =>
				({
					gatherSearchAsObjects: record("gatherSearchAsObjects", { totalCards: 0, cards: [] }),
					gatherSearchAsJson: record("gatherSearchAsJson", {
						totalCards: 0,
						cardsBytes: new Uint8Array(),
						rowCount: 0,
					}),
					gatherScryfallSearch: record("gatherScryfallSearch", {
						totalCards: 0,
						cardsBytes: new Uint8Array(),
						rowCount: 0,
					}),
					scryfallSearchPage: record("scryfallSearchPage", new Response("{}", { status: 404 })),
					gatheredPartitions: 0,
				}) as unknown as RemoteEngine,
			manifest,
			async () => manifest,
			null,
		);
		return { engine, seen };
	}

	test("every gather transport sends namesBuild = the pinned build, the caller's options otherwise unchanged", async () => {
		const { engine, seen } = recording(true);
		await engine.searchCardsAsObjects(OPTS);
		await engine.searchCardsAsJson(OPTS, "rows");
		await engine.scryfallSearch(OPTS, "https://x");
		await engine.scryfallSearchPage(OPTS, "https://x", { pretty: false, pageOffset: 0, noMatchDetails: "" }, {});
		expect(seen.map((s) => s.method)).toEqual([
			"gatherSearchAsObjects",
			"gatherSearchAsJson",
			"gatherScryfallSearch",
			"scryfallSearchPage",
		]);
		for (const { opts } of seen) expect(opts).toEqual({ ...OPTS, namesBuild: "100" });
		// The coordinator's count of partitions asked reaches the route's log line.
		expect(engine.gatheredPartitions).toBe(0);
	});

	test("a manifest that names no names blob sends the options untouched", async () => {
		const { engine, seen } = recording(false);
		await engine.searchCardsAsObjects(OPTS);
		expect(seen[0]?.opts).toEqual(OPTS);
	});
});

// y1: a search restricted to a LIST of cards (`!"a" or !"b" …`, `oracleid:` lists, alone or ANDed
// with other filters) asks only the partitions those cards live in (card-restriction.ts).
describe("a card-list search asks only the partitions its cards live in (y1)", () => {
	const named = (entries: { key: string; partition: number }[]) =>
		filterOf(entries, ROUTING_FEATURE_NAME_KEYS | ROUTING_FEATURE_NAME_TIERS);
	// bolt in 1, counterspell in 3, island in 1; brainstorm served in 2 with an art series in 0.
	const FILTER = named([
		{ key: "ns:bolt", partition: 1 },
		{ key: "ns:counterspell", partition: 3 },
		{ key: "ns:island", partition: 1 },
		{ key: "ns:brainstorm", partition: 2 },
		{ key: "na:brainstorm", partition: 0 },
	]);
	const bang = (value: string) => ({ node_type: "ExactNameNode", kwargs: { value } });
	const oracle = (value: string) => ({
		node_type: "CardBinaryOperatorNode",
		kwargs: {
			lhs: { node_type: "CardAttributeNode", kwargs: { attribute_name: "oracle_id" } },
			op: ":",
			rhs: { node_type: "StringValueNode", kwargs: { value } },
		},
	});
	const typed = {
		node_type: "CardBinaryOperatorNode",
		kwargs: { lhs: { node_type: "CardAttributeNode", kwargs: { attribute_name: "card_types" } }, op: ":", rhs: ["x"] },
	};
	const notTag = (tag: string) => ({
		node_type: "NotNode",
		kwargs: {
			operand: {
				node_type: "CardBinaryOperatorNode",
				kwargs: {
					lhs: {
						node_type: "CardAttributeNode",
						kwargs: { attribute_name: "card_is_tags", original_attribute: "is" },
					},
					op: ":",
					rhs: [tag],
				},
			},
		},
	});
	const and = (...operands: unknown[]) => ({ node_type: "AndNode", kwargs: { operands } });
	const or = (...operands: unknown[]) => ({ node_type: "OrNode", kwargs: { operands } });
	const optsOf = (tree: unknown) => ({ ...OPTS, filterTreeJson: JSON.stringify(tree) });
	/** Deterministic oracle ids in partition p. */
	const idsIn = (p: number, count: number) => {
		const out: string[] = [];
		for (let i = 0; out.length < count; i++) {
			const id = `00000000-0000-4000-8000-${i.toString(16).padStart(12, "0")}`;
			if (partitionOfOracleId(id, N) === p) out.push(id);
		}
		return out;
	};
	const idIn = (p: number) => idsIn(p, 1)[0] as string;
	const ENVELOPE = { pretty: false, pageOffset: 0, noMatchDetails: "" };

	function recording(
		routing: RoutingFilter | null,
		stuck: number[] = [],
		oracleTags: (() => Promise<OracleTagPartitions | null>) | null = null,
	) {
		const seen: { call: string; opts: Record<string, unknown> }[] = [];
		const answer = { totalCards: 0, cardsBytes: new Uint8Array(), rowCount: 0 };
		const engine = new PartitionedEngine(
			(p) => {
				const record =
					(method: string, value: unknown) =>
					async (opts: Record<string, unknown>, ...rest: unknown[]) => {
						const pinned = rest.find((r) => typeof r === "number");
						seen.push({ call: `${method}${pinned === undefined ? "" : `[${pinned}]`}:${p}`, opts });
						if (stuck.includes(p)) throw new EngineCallTimeoutError("stuck");
						return value;
					};
				return {
					gatherSearchAsObjects: record("gatherSearchAsObjects", { totalCards: 0, cards: [] }),
					gatherSearchAsJson: record("gatherSearchAsJson", answer),
					gatherScryfallSearch: record("gatherScryfallSearch", answer),
					searchCardsAsObjects: record("searchCardsAsObjects", { totalCards: 0, cards: [] }),
					searchCardsAsJson: record("searchCardsAsJson", answer),
					scryfallSearch: record("scryfallSearch", answer),
					scryfallSearchPage: async (
						opts: Record<string, unknown>,
						_b: unknown,
						_e: unknown,
						_c: unknown,
						call: string,
						n?: number,
					) => {
						seen.push({ call: `scryfallSearchPage[${call}${n === undefined ? "" : `,${n}`}]:${p}`, opts });
						if (stuck.includes(p)) throw new EngineCallTimeoutError("stuck");
						return new Response("{}", { status: 404 });
					},
					gatheredPartitions: 2,
				} as unknown as RemoteEngine;
			},
			manifestOf(N),
			async () => manifestOf(N),
			routing,
			null,
			oracleTags,
		);
		return { engine, seen };
	}

	test("an OR of names ANDed with a filter: ONE gather call, inside the list, carrying the list and its build", async () => {
		const { engine, seen } = recording(FILTER);
		const opts = optsOf(and(typed, or(bang("bolt"), bang("counterspell"), bang("island"))));
		await engine.searchCardsAsJson(opts, "rows");
		expect(seen.length).toBe(1);
		expect(seen[0]?.call).toBe(`gatherSearchAsJson:${[1, 3][gatherPartitionOf(opts.filterTreeJson, 2)]}`);
		expect(seen[0]?.opts).toEqual({ ...opts, gatherPartitions: { build: "100", partitions: [1, 3] } });
		expect(engine.listPartitions).toBe(`2/${N}`);
		expect(engine.pinnedAnswer).toBe(false);
	});

	test("every search transport routes the list the same way", async () => {
		const { engine, seen } = recording(FILTER);
		const opts = optsOf(or(bang("bolt"), bang("counterspell")));
		await engine.searchCardsAsObjects(opts);
		await engine.scryfallSearch(opts, "https://x");
		await engine.scryfallSearchPage(opts, "https://x", ENVELOPE, {});
		for (const { opts: sent } of seen) expect(sent.gatherPartitions).toEqual({ build: "100", partitions: [1, 3] });
		expect(seen.map((s) => s.call.split(":")[0])).toEqual([
			"gatherSearchAsObjects",
			"gatherScryfallSearch",
			"scryfallSearchPage[cards2]",
		]);
		// The coordinator's count of partitions asked reaches the log line.
		expect(engine.gatheredPartitions).toBe(2);
	});

	test("a list whose names all live in ONE partition is a gather of one there — never a pin", async () => {
		const { engine, seen } = recording(FILTER);
		await engine.searchCardsAsJson(optsOf(or(bang("bolt"), bang("island"))), "rows");
		expect(seen.map((s) => s.call)).toEqual(["gatherSearchAsJson:1"]);
		expect(seen[0]?.opts.gatherPartitions).toEqual({ build: "100", partitions: [1] });
		expect(engine.listPartitions).toBe(`1/${N}`);
	});

	test("oracle ids alone in ONE partition are a pin carrying N; in none, a pin anywhere", async () => {
		const [a, b] = idsIn(2, 2) as [string, string];
		const { engine, seen } = recording(null);
		await engine.searchCardsAsJson(optsOf(or(oracle(a), oracle(b))), "rows");
		expect(seen.map((s) => s.call)).toEqual([`searchCardsAsJson[${N}]:2`]);
		expect(engine.pinnedAnswer).toBe(true);
		expect(engine.listPartitions).toBe(`1/${N}`);
		// Two different ids ANDed inside an OR's operand: nothing can match; any one partition says so.
		const disjoint = recording(null);
		const tree = and(typed, or(and(oracle(idIn(0)), oracle(idIn(1)))));
		await disjoint.engine.searchCardsAsJson(optsOf(tree), "rows");
		expect(disjoint.seen.map((s) => s.call)).toEqual([
			`searchCardsAsJson[${N}]:${gatherPartitionOf(JSON.stringify(tree), N)}`,
		]);
		expect(disjoint.engine.listPartitions).toBe(`0/${N}`);
	});

	test("oracle ids across partitions need no routing filter", async () => {
		const { engine, seen } = recording(null);
		await engine.searchCardsAsJson(optsOf(or(oracle(idIn(0)), oracle(idIn(3)))), "rows");
		expect(seen.length).toBe(1);
		expect(seen[0]?.opts.gatherPartitions).toEqual({ build: "100", partitions: [0, 3] });
	});

	test("names ANDed apart (no partition) ask ONE partition as a gather of one, checked against the build", async () => {
		const { engine, seen } = recording(FILTER);
		const tree = and(typed, or(and(bang("bolt"), bang("counterspell"))));
		await engine.searchCardsAsJson(optsOf(tree), "rows");
		const owner = gatherPartitionOf(JSON.stringify(tree), N);
		expect(seen.map((s) => s.call)).toEqual([`gatherSearchAsJson:${owner}`]);
		expect(seen[0]?.opts.gatherPartitions).toEqual({ build: "100", partitions: [owner] });
		expect(engine.listPartitions).toBe(`0/${N}`);
	});

	// ── oracle tags (oracle-tag-partitions.ts) ──
	const otag = (slug: string, op = ":") => ({
		node_type: "CardBinaryOperatorNode",
		kwargs: {
			lhs: {
				node_type: "CardAttributeNode",
				kwargs: { attribute_name: "card_oracle_tags", original_attribute: "otag" },
			},
			op,
			rhs: [slug],
		},
	});
	const TAGS = OracleTagPartitions.parse(
		encodeOracleTagPartitions(
			[new TextEncoder().encode("1\tramp\n2\tramp\n3\tsynergy-sliver\n")],
			N,
			manifestOf(N).partition_hash as string,
		),
		{ partitionCount: N, partitionHash: manifestOf(N).partition_hash as string },
	);

	test("an otag: search asks only its tag's partitions, as a gather carrying the build", async () => {
		let asked = 0;
		const { engine, seen } = recording(null, [], async () => {
			asked++;
			return TAGS;
		});
		const opts = optsOf(and(otag("ramp"), notTag("extra")));
		await engine.searchCardsAsJson(opts, "rows");
		expect(seen.map((s) => s.call)).toEqual([
			`gatherSearchAsJson:${[1, 2][gatherPartitionOf(opts.filterTreeJson, 2)]}`,
		]);
		expect(seen[0]?.opts.gatherPartitions).toEqual({ build: "100", partitions: [1, 2] });
		expect(engine.listPartitions).toBe(`2/${N}`);
		expect(asked).toBe(1);
		// A tag in ONE partition is a gather of one there — the blob is its build's word, never a pin.
		const one = recording(null, [], async () => TAGS);
		await one.engine.scryfallSearchPage(optsOf(otag("synergy-sliver")), "https://x", ENVELOPE, {});
		expect(one.seen.map((s) => s.call)).toEqual(["scryfallSearchPage[cards2]:3"]);
		expect(one.seen[0]?.opts.gatherPartitions).toEqual({ build: "100", partitions: [3] });
	});

	test("an unknown tag is a 404 from ONE partition, as a gather of one checked against the build", async () => {
		const { engine, seen } = recording(null, [], async () => TAGS);
		const tree = otag("synergy-nothing");
		await engine.scryfallSearchPage(optsOf(tree), "https://x", ENVELOPE, {});
		const owner = gatherPartitionOf(JSON.stringify(tree), N);
		expect(seen.map((s) => s.call)).toEqual([`scryfallSearchPage[cards2]:${owner}`]);
		expect(seen[0]?.opts.gatherPartitions).toEqual({ build: "100", partitions: [owner] });
		expect(engine.listPartitions).toBe(`0/${N}`);
	});

	test("no blob, a negated tag, or a tag ORed with anything else: every partition, as before", async () => {
		const none = recording(null, [], async () => null);
		await none.engine.searchCardsAsJson(optsOf(otag("ramp")), "rows");
		expect(none.seen[0]?.opts.gatherPartitions).toBeUndefined();
		expect(none.engine.listPartitions).toBeNull();
		const negated = { node_type: "NotNode", kwargs: { operand: otag("ramp") } };
		for (const tree of [negated, and(typed, negated), or(otag("ramp"), typed), otag("ramp", "<=")]) {
			const { engine, seen } = recording(null, [], async () => TAGS);
			await engine.searchCardsAsJson(optsOf(tree), "rows");
			expect(seen[0]?.opts.gatherPartitions).toBeUndefined();
		}
		// A query with no otag: term never asks for the blob at all.
		let asked = 0;
		const plain = recording(null, [], async () => {
			asked++;
			return TAGS;
		});
		await plain.engine.searchCardsAsJson(optsOf(typed), "rows");
		expect(asked).toBe(0);
	});

	test("a tag ANDed with a list of names asks their intersection", async () => {
		const { engine, seen } = recording(FILTER, [], async () => TAGS);
		await engine.searchCardsAsJson(optsOf(and(otag("ramp"), or(bang("bolt"), bang("counterspell")))), "rows");
		// bolt in 1, counterspell in 3; ramp in 1 and 2.
		expect(seen.map((s) => s.call)).toEqual(["gatherSearchAsJson:1"]);
		expect(seen[0]?.opts.gatherPartitions).toEqual({ build: "100", partitions: [1] });
	});

	test("a served name places only under the extras gate", async () => {
		const bare = recording(FILTER);
		await bare.engine.searchCardsAsJson(optsOf(or(bang("bolt"), bang("brainstorm"))), "rows");
		expect(bare.seen[0]?.opts.gatherPartitions).toBeUndefined();
		const gated = recording(FILTER);
		await gated.engine.searchCardsAsJson(optsOf(and(or(bang("bolt"), bang("brainstorm")), notTag("extra"))), "rows");
		expect(gated.seen[0]?.opts.gatherPartitions).toEqual({ build: "100", partitions: [1, 2] });
	});

	// 2026-10-23: `Channel` is served in two partitions — the card's and Yavimaya Bloomsage // Channel's
	// — so it sealed to 255 and every list holding it gathered all N. A filter that spells served pairs
	// places it in both, under the same gate a served name needs.
	test("a name served in TWO partitions places in both under the extras gate, from a filter with pairs", async () => {
		const entries = [
			{ key: "ns:bolt", partition: 1 },
			{ key: "ns:channel", partition: 0 },
			{ key: "ns:channel", partition: 3 },
			{ key: "na:channel", partition: 2 },
		];
		const paired = filterOf(
			entries,
			ROUTING_FEATURE_NAME_KEYS | ROUTING_FEATURE_NAME_TIERS | ROUTING_FEATURE_NAME_SERVED_PAIRS,
		);
		const gatedList = and(or(bang("bolt"), bang("channel")), notTag("extra"));
		const list = recording(paired);
		await list.engine.searchCardsAsJson(optsOf(gatedList), "rows");
		expect(list.seen.length).toBe(1);
		expect(list.seen[0]?.opts.gatherPartitions).toEqual({ build: "100", partitions: [0, 1, 3] });
		expect(list.engine.listPartitions).toBe(`3/${N}`);
		// A lone `!"Channel"` is no pin (no SOLE partition): a gather of the two, never a pin.
		const lone = recording(paired);
		const loneOpts = optsOf(and(bang("channel"), notTag("extra")));
		await lone.engine.scryfallSearchPage(loneOpts, "https://x", ENVELOPE, {});
		expect(lone.seen.map((s) => s.call)).toEqual([
			`scryfallSearchPage[cards2]:${[0, 3][gatherPartitionOf(loneOpts.filterTreeJson, 2)]}`,
		]);
		expect(lone.seen[0]?.opts.gatherPartitions).toEqual({ build: "100", partitions: [0, 3] });
		expect(lone.engine.pinnedAnswer).toBe(false);
		// Without the gate (include_extras), the art series in 2 can match: the full gather.
		const bare = recording(paired);
		await bare.engine.searchCardsAsJson(optsOf(or(bang("bolt"), bang("channel"))), "rows");
		expect(bare.seen[0]?.opts.gatherPartitions).toBeUndefined();
		// The same keys in a filter without pairs: 255, the full gather — every filter before this.
		const unpaired = recording(named(entries));
		await unpaired.engine.searchCardsAsJson(optsOf(gatedList), "rows");
		expect(unpaired.seen[0]?.opts.gatherPartitions).toBeUndefined();
		expect(unpaired.engine.listPartitions).toBeNull();
	});

	test("an OR mixing in an unrestricted term, or no filter for its names: the full gather", async () => {
		for (const [tree, routing] of [
			[or(bang("bolt"), typed), FILTER],
			[or(bang("bolt"), bang("counterspell")), null],
		] as const) {
			const { engine, seen } = recording(routing);
			await engine.searchCardsAsJson(optsOf(tree), "rows");
			expect(seen.map((s) => s.call)).toEqual([`gatherSearchAsJson:${gatherPartitionOf(JSON.stringify(tree), N)}`]);
			expect(seen[0]?.opts.gatherPartitions).toBeUndefined();
		}
	});

	test("a lone `!name` keeps the n6 pin, and its empty answer still gathers EVERYWHERE", async () => {
		const { engine, seen } = recording(FILTER);
		await engine.searchCardsAsObjects(optsOf(and(bang("bolt"), typed)));
		// totalCards 0 from the pin: not trusted, and the full gather answers — not a list gather.
		expect(seen[0]?.call).toBe(`searchCardsAsObjects[${N}]:1`);
		expect(seen[1]?.call).toMatch(/^gatherSearchAsObjects:/);
		expect(seen[1]?.opts.gatherPartitions).toBeUndefined();
	});

	test("a stuck coordinator fails over to the next partition OF THE LIST", async () => {
		const opts = optsOf(or(bang("bolt"), bang("counterspell")));
		const first = [1, 3][gatherPartitionOf(opts.filterTreeJson, 2)] as number;
		const { engine, seen } = recording(FILTER, [first]);
		await engine.searchCardsAsJson(opts, "rows");
		expect(seen.map((s) => s.call)).toEqual([
			`gatherSearchAsJson:${first}`,
			`gatherSearchAsJson:${first === 1 ? 3 : 1}`,
		]);
		expect(seen[1]?.opts.gatherPartitions).toEqual({ build: "100", partitions: [1, 3] });
	});

	test("a stuck gather-of-one fails over to the FULL gather, coordinated by the next partition", async () => {
		const { engine, seen } = recording(FILTER, [1]);
		await engine.searchCardsAsJson(optsOf(or(bang("bolt"), bang("island"))), "rows");
		expect(seen.map((s) => s.call)).toEqual(["gatherSearchAsJson:1", "gatherSearchAsJson:2"]);
		expect(seen[1]?.opts.gatherPartitions).toBeUndefined();
		expect(engine.listPartitions).toBeNull();
	});

	test("an oracle-list pin that is stuck falls back to the full gather", async () => {
		const [a, b] = idsIn(2, 2) as [string, string];
		const { engine, seen } = recording(null, [2]);
		// The full gather's coordinator may itself be the stuck 2; it then fails over once more.
		await engine.searchCardsAsJson(optsOf(or(oracle(a), oracle(b))), "rows").catch(() => {});
		expect(seen[0]?.call).toBe(`searchCardsAsJson[${N}]:2`);
		expect(seen[1]?.call).toMatch(/^gatherSearchAsJson:/);
		expect(seen[1]?.opts.gatherPartitions).toBeUndefined();
		expect(engine.listPartitions).toBeNull();
	});
});
