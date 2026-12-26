// A tag search while the router and the engine objects are on two store builds.
//
// A publish writes the manifest and then tells the objects, and the router's own copy of the
// manifest is minutes old on top, so either side can be ahead. Tags are resolved through ONE build's
// alias map before the search is asked, and a tag that changed its spelling between the builds
// matches nothing on the other. The object that answers checks the tags it was sent against its own
// build, and the search is asked once more only when it corrects one of them.
//
// The real routes, PartitionedEngine, RemoteEngine, alias loader and tag check, over fake engine
// objects that hold the tag under their OWN build's spelling alone.

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { encodeCatalogTables } from "../../src/engine/catalog-tables";
import { PartitionedEngine } from "../../src/engine/partitioned-engine";
import { RemoteEngine, tagCheckOf } from "../../src/engine/remote-engine";
import {
	buildRoutingFilter,
	ROUTING_FEATURE_NAME_KEYS,
	RoutingFilter,
	scryfallIdKey,
} from "../../src/engine/routing-filter";
import { ARCHIVE_FORMAT_VERSION } from "../../src/engine/store-kv";
import { forgetLiveTagAliases, tagAliasesKey, tagAliasesOf } from "../../src/engine/tag-aliases";
import { checkTagSpellings, encodeTagCheck } from "../../src/engine/tag-check";
import type { Env, StoreManifest, TagQuery, WireTagSpellings } from "../../src/engine/types";
import type { RouteContext } from "../../src/routes/registry";
import { FakeKV, FIXTURE_CARDS, makeCtx, testDispatch } from "./harness";

const N = 4;
const OLD = "1000";
const NEW = "2000";
/** The slug each build's store carries for the tag, under which the other spelling is an alias. */
const SLUG: Record<string, string> = { [OLD]: "copy-from-graveyard", [NEW]: "reanimate-copy" };
const MAPS: Record<string, string> = {
	[OLD]: '{"oracle":{"reanimate-copy":"copy-from-graveyard"},"art":{"flames":"fire"}}',
	[NEW]: '{"oracle":{"copy-from-graveyard":"reanimate-copy"},"art":{"flames":"fire"}}',
};
const ORACLE_ID = "aaaaaaaa-0000-4000-8000-000000000001";
const PRINTING_ID = "bbbbbbbb-0000-4000-8000-000000000001";

/** The router's routing filter: it places one printing and one exact name, so a search for either is
 * asked of one partition first. */
function routingOf(builtAt: string): RoutingFilter {
	const identity = { builtAt, partitionCount: N, partitionHash: "fnv1a64/oracle_id/v1" };
	const entries = [
		{ key: scryfallIdKey(PRINTING_ID), partition: 3 },
		{ key: "ns:lightningbolt", partition: 2 },
	];
	const parsed = RoutingFilter.parse(buildRoutingFilter(entries, identity, ROUTING_FEATURE_NAME_KEYS), identity);
	if ("reason" in parsed) throw new Error(parsed.reason);
	return parsed.filter;
}

/** What the Worker reads, and what the objects do. */
let kv: FakeKV;
let objectKv: FakeKV;
const key = (build: string) => tagAliasesKey(ARCHIVE_FORMAT_VERSION, build);
let warn: ReturnType<typeof spyOn>;
beforeEach(() => {
	forgetLiveTagAliases();
	kv = new FakeKV();
	objectKv = new FakeKV();
	for (const [build, map] of Object.entries(MAPS)) {
		kv.put(key(build), map);
		objectKv.put(key(build), map);
	}
	warn = spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
	forgetLiveTagAliases();
	warn.mockRestore();
});

const manifestOf = (builtAt: string) =>
	({
		store_key: `card-store-v5-${builtAt}-tag-search-build.store`,
		built_at: builtAt,
		card_count: 40,
		printing_count: 100,
		format_version: ARCHIVE_FORMAT_VERSION,
		store_bytes: 1000,
		chunk_count: N,
		partition_count: N,
		partition_hash: "fnv1a64/oracle_id/v1",
		partitions: Array.from({ length: N }, (_, k) => ({
			store_key: `card-store-v5-${builtAt}-p${k}.store`,
			store_bytes: 250,
			chunk_count: 1,
			card_count: 10,
			printing_count: 25,
		})),
	}) as unknown as StoreManifest;

/** A request routed on build `router`, whose objects answer from `objects` (one per call, the last
 * repeating); null is an object of a deploy that does not check tags. */
function region(router: string, ...objects: (string | null)[]) {
	const calls: { call: string; tree: string; opts: Record<string, unknown> }[] = [];
	let cancelled = 0;
	let sparse = false;
	let pinless = false;
	/** How many cards match at each rightly spelled gather, in turn, once a test says; the last repeats. */
	let matches: number[] = [];
	const answer = async (call: string, opts: Record<string, unknown>) => {
		const build = objects[Math.min(calls.length, objects.length - 1)] as string | null;
		const tree = String(opts.filterTreeJson ?? "");
		// What crosses to the object is data: a function would fail the call in production.
		structuredClone(opts);
		calls.push({ call, tree, opts });
		const spellings = opts.tagSpellings as WireTagSpellings | undefined;
		// An object is another isolate: it neither fills the Worker's alias cache nor reads from it.
		forgetLiveTagAliases();
		const objectEnv = { STORE_KV: objectKv } as unknown as Env;
		const tagCheck = build && spellings && (await checkTagSpellings(objectEnv, spellings, build));
		forgetLiveTagAliases();
		const riders = tagCheck ? { tagCheck } : {};
		if ((call === "random" && sparse) || (call === "pinned" && pinless)) return { cards: [], riders };
		const asked = tree.match(/copy-from-graveyard|reanimate-copy/)?.[0];
		const cards = asked === undefined || asked === SLUG[build ?? OLD] ? [FIXTURE_CARDS[0]] : [];
		return { cards, riders };
	};
	const json = (call: string) => async (opts: Record<string, unknown>) => {
		const { cards: found, riders } = await answer(call, opts);
		let [cards, totalCards] = [found, found.length];
		if (call === "gather" && matches.length > 0 && found.length > 0) {
			totalCards = (matches.length > 1 ? matches.shift() : matches[0]) as number;
			cards = Number(opts.offset) < totalCards ? found : [];
		}
		const cardsBytes = new TextEncoder().encode(JSON.stringify(cards));
		return { totalCards, cardsBytes, rowCount: cards.length, ...riders };
	};
	const objectsOf = (call: string) => async (opts: Record<string, unknown>) => {
		const { cards, riders } = await answer(call, opts);
		return { totalCards: cards.length, cards, ...riders };
	};
	const stub = {
		searchCardsAsObjects: objectsOf("pinned"),
		gatherSearchAsObjects: objectsOf("gather"),
		searchCardsAsJson: json("pinned"),
		gatherSearchAsJson: json("gather"),
		scryfallSearch: json("pinned"),
		gatherScryfallSearch: json("gather"),
		randomCardsAsJson: (_n: number, _f: string[], _s: string, filterTreeJson: string, tagSpellings?: unknown) =>
			json("random")({ filterTreeJson, ...(tagSpellings === undefined ? {} : { tagSpellings }) }),
		catalogTables: async () => ({
			partitions: N,
			runs: [
				{
					first: 0,
					count: N,
					bytes: encodeCatalogTables({ types: {}, keywords: {}, setsWithExtras: [] }),
					storeKey: manifestOf(router).store_key,
				},
			],
		}),
		fetch: async (request: Request) => {
			const body = (await request.json()) as { call: string; opts: Record<string, unknown> };
			const { cards, riders } = await answer(body.call === "cards" ? "pinned" : "gather", body.opts);
			const text = JSON.stringify({ total_cards: cards.length });
			const stream = new ReadableStream({
				pull(controller) {
					controller.enqueue(new TextEncoder().encode(text));
					controller.close();
				},
				cancel() {
					cancelled++;
				},
			});
			return new Response(stream, {
				status: cards.length > 0 ? 200 : 404,
				headers: riders.tagCheck === undefined ? {} : { "x-tag-check": encodeTagCheck(riders.tagCheck) },
			});
		},
	};
	const manifest = manifestOf(router);
	const engine = new PartitionedEngine(
		() => new RemoteEngine(stub as never, "wnam"),
		manifest,
		async () => manifest,
		routingOf(router),
	);
	const env = { STORE_KV: kv } as unknown as Env;
	const ctx: RouteContext = {
		...makeCtx({ engine: engine as never }),
		tagAliases: () => tagAliasesOf(env, manifest),
	};
	const get = (url: string) => testDispatch(ctx, url);
	return {
		get,
		calls,
		engine,
		cancelled: () => cancelled,
		drawsNothing: () => (sparse = true),
		pinsNothing: () => (pinless = true),
		matching: (...counts: number[]) => (matches = counts),
	};
}

/** How many cards a surface's reply shows, from its own body. */
async function shown(name: string, res: Response): Promise<number> {
	const body = await res.text();
	if (name === "/cards/random") return res.status === 200 ? 1 : 0;
	if (name === "/search") return (JSON.parse(body) as { total_cards: number }).total_cards;
	if (name === "the page") return Number(/"total_cards": ?(\d+)/.exec(body)?.[1] ?? 0);
	return res.status === 200 ? 1 : 0;
}

const SURFACES: [string, (q: string) => string][] = [
	["/cards/search", (q) => `/cards/search?q=${encodeURIComponent(q)}`],
	["/cards/search as CSV", (q) => `/cards/search?format=csv&q=${encodeURIComponent(q)}`],
	["/cards/random", (q) => `/cards/random?q=${encodeURIComponent(q)}`],
	["/search", (q) => `/search?q=${encodeURIComponent(q)}`],
	["the page", (q) => `/?q=${encodeURIComponent(q)}`],
];

for (const [name, url] of SURFACES) {
	describe(name, () => {
		for (const [ahead, router, objects] of [
			["the objects are ahead of the router", OLD, NEW],
			["the router is ahead of the objects", NEW, OLD],
		] as const) {
			test(`${ahead}: the renamed tag is asked again in the spelling of the build that answered`, async () => {
				// Both spellings, because a caller may write either.
				for (const q of ["otag:reanimate-copy", "otag:copy-from-graveyard", "t:elf or -otag:reanimate-copy"]) {
					const { get, calls } = region(router, objects);
					const res = await get(url(q));
					expect({ q, cards: await shown(name, res) }).toEqual({ q, cards: 1 });
					expect(res.headers.get("x-tag-check")).toBeNull();
					expect(calls.length).toBe(2);
					expect(calls[0]?.tree).toContain(SLUG[router] as string);
					expect(calls[1]?.tree).toContain(SLUG[objects] as string);
					// The second is the first with the spelling changed and nothing else.
					expect(calls[1]?.tree).toBe(calls[0]?.tree.replaceAll(SLUG[router] as string, SLUG[objects] as string));
				}
				// The Worker reads the map of its own build and never the other: that one is the objects' to read.
				expect([...new Set(kv.reads)]).toEqual([key(router)]);
				expect([...new Set(objectKv.reads)]).toEqual([key(objects)]);
			});
		}

		test("asked once: the same build, an unchanged tag, no tag term, an object that checks nothing", async () => {
			for (const [q, router, object] of [
				["otag:reanimate-copy", NEW, NEW],
				["art:flames", OLD, NEW],
				["t:elf", OLD, NEW],
				['o:"otag:reanimate-copy" e:khm', OLD, NEW],
				["otag:reanimate-copy", OLD, null],
			] as const) {
				const { get, calls } = region(router, object);
				expect({ q, cards: await shown(name, await get(url(q))) }).toEqual({ q, cards: 1 });
				expect({ q, calls: calls.length }).toEqual({ q, calls: 1 });
			}
			expect(warn).not.toHaveBeenCalled();
		});

		test("the map of the build that answered cannot be read: its answer stands, no error", async () => {
			objectKv.failOn.add(key(NEW));
			const { get, calls } = region(OLD, NEW);
			const res = await get(url("t:elf or art:flames"));
			expect(await shown(name, res)).toBe(1);
			expect(calls.length).toBe(1);
		});

		test("the builds move again under the second ask: a 503 no cache reuses, never the empty page", async () => {
			for (const [router, first] of [
				[OLD, NEW],
				[NEW, OLD],
			] as const) {
				const { get, calls } = region(router, first, router);
				const res = await get(url("otag:reanimate-copy"));
				expect(calls.length).toBe(2);
				expect(res.status).toBe(503);
				expect(res.headers.get("cache-control")).toBe("no-cache");
			}
		});

		test("a second answer that cannot be checked is refused too: the tag is known to be spelled two ways", async () => {
			// An object of the deploy before, which checks nothing; and a third build whose map does not read.
			objectKv.failOn.add(key("3000"));
			SLUG["3000"] = SLUG[OLD] as string;
			for (const second of [null, "3000"]) {
				const { get, calls, cancelled } = region(OLD, NEW, second);
				const res = await get(url("otag:reanimate-copy"));
				expect({ second, status: res.status, calls: calls.length }).toEqual({ second, status: 503, calls: 2 });
				expect(res.headers.get("cache-control")).toBe("no-cache");
				// Both streamed pages are let go of, not only the first.
				if (name.startsWith("/cards/search")) expect(cancelled()).toBe(2);
			}
		});

		test("a second answer from a third build stands when the tag is spelled the same there", async () => {
			objectKv.put(key("3000"), MAPS[NEW] as string);
			SLUG["3000"] = SLUG[NEW] as string;
			const { get, calls } = region(OLD, NEW, "3000");
			expect(await shown(name, await get(url("otag:reanimate-copy")))).toBe(1);
			expect(calls.length).toBe(2);
		});

		test("a map that cannot be read is read once, by the Worker, when that build also answered", async () => {
			kv.failOn.add(key(OLD));
			const { get, calls } = region(OLD, OLD);
			await (await get(url("otag:reanimate-copy"))).text();
			expect(kv.reads).toEqual([key(OLD)]);
			expect(objectKv.reads).toEqual([]);
			const searches = name === "/cards/random" ? calls.filter((c) => c.call === "random") : calls;
			expect(searches.length).toBe(1);
		});
	});
}

/** `/cards/random` for a tag so rare that the sampled partition holds none: sample, count, draw. */
async function rareDraw(q: string, router: string, ...objects: (string | null)[]) {
	const { get, calls, drawsNothing } = region(router, ...objects);
	drawsNothing();
	const res = await get(`/cards/random?q=${encodeURIComponent(q)}`);
	return { status: res.status, cache: res.headers.get("cache-control"), calls: calls.map((c) => c.call) };
}

test("a rare random draw keeps the spelling its sample was corrected to", async () => {
	expect(await rareDraw("otag:reanimate-copy", OLD, NEW)).toMatchObject({
		status: 200,
		calls: ["random", "random", "gather", "gather"],
	});
});

test("a rare random draw whose every step meets another build is each asked twice, and no more", async () => {
	expect(await rareDraw("otag:reanimate-copy", OLD, NEW, NEW, OLD, OLD, NEW, NEW)).toMatchObject({
		status: 200,
		calls: ["random", "random", "gather", "gather", "gather", "gather"],
	});
	expect(kv.reads).toEqual([key(OLD)]);
});

test("once a tag is known to be spelled two ways, a later step that cannot be checked is refused, not a 404", async () => {
	SLUG["3000"] = SLUG[NEW] as string;
	objectKv.failOn.add(key("3000"));
	for (const unchecked of [null, "3000"]) {
		// The count, then the draw, answered by an object that says nothing of its tags.
		for (const [objects, calls] of [
			[
				[OLD, OLD, unchecked],
				["random", "random", "gather"],
			],
			[
				[OLD, OLD, OLD, unchecked],
				["random", "random", "gather", "gather"],
			],
		] as const) {
			expect(await rareDraw("otag:reanimate-copy", NEW, ...objects)).toEqual({
				status: 503,
				cache: "no-cache",
				calls: [...calls],
			});
		}
	}
	// With nothing found renamed, the same objects are believed, as every answer was before the check.
	expect(await rareDraw("art:flames", NEW, OLD, null)).toMatchObject({
		status: 200,
		calls: ["random", "gather", "gather"],
	});
});

test("a random draw made again over fewer cards keeps, corrects and guards the spelling like the first", async () => {
	const random = spyOn(Math, "random").mockReturnValue(0.99);
	try {
		// The sample is corrected to the objects' spelling; nine cards are counted and three are left.
		for (const [objects, status, offsets] of [
			// All on one build: the extra draw is asked once, in the corrected spelling.
			[[OLD], 200, [0, 8, 2]],
			// The extra draw meets the other build: corrected once more, at the same offset.
			[[OLD, OLD, OLD, OLD, NEW], 200, [0, 8, 2, 2]],
			// It is answered by an object that checks nothing, or the builds move under its second ask.
			[[OLD, OLD, OLD, OLD, null], 503, [0, 8, 2]],
			[[OLD, OLD, OLD, OLD, NEW, OLD], 503, [0, 8, 2, 2]],
		] as const) {
			const { get, calls, drawsNothing, matching } = region(NEW, ...objects);
			drawsNothing();
			matching(9, 3);
			const res = await get("/cards/random?q=otag%3Areanimate-copy");
			const gathers = calls.filter((c) => c.call === "gather");
			expect({ objects, status: res.status, offsets: gathers.map((c) => c.opts.offset) }).toEqual({
				objects,
				status,
				offsets: [...offsets],
			});
			expect(res.headers.get("cache-control")).toBe("no-cache");
			expect(gathers[2]?.tree).toContain(SLUG[OLD] as string);
		}
	} finally {
		random.mockRestore();
	}
});

test("a search pinned to one partition is asked again of that partition, not gathered", async () => {
	const { get, calls, engine } = region(OLD, NEW);
	const res = await get(`/cards/search?q=${encodeURIComponent(`oracleid:${ORACLE_ID} otag:reanimate-copy`)}`);
	expect(res.status).toBe(200);
	expect(calls.map((c) => c.call)).toEqual(["pinned", "pinned"]);
	expect(engine.pinnedAnswer).toBe(true);
	expect(engine.partitionCalls).toBe(2);
});

describe("a printing id or an exact name is asked of its one partition first", () => {
	for (const pin of [`scryfallid:${PRINTING_ID}`, '!"Lightning Bolt"']) {
		const q = `${pin} otag:reanimate-copy`;
		const search = (r: ReturnType<typeof region>) => r.get(`/cards/search?q=${encodeURIComponent(q)}`);

		test(`${pin}: its empty answer's correction is used, not gathered over`, async () => {
			const r = region(NEW, OLD);
			expect((await search(r)).status).toBe(200);
			expect(r.calls.map((c) => c.call)).toEqual(["pinned", "pinned"]);
			expect(r.cancelled()).toBe(1);
		});

		test(`${pin}: once corrected, an answer that cannot be checked is a 503, not a 404`, async () => {
			const r = region(NEW, OLD, null);
			const res = await search(r);
			expect([res.status, res.headers.get("cache-control")]).toEqual([503, "no-cache"]);
			const draw = await rareDraw(q, NEW, null, OLD, null);
			expect(draw).toEqual({ status: 503, cache: "no-cache", calls: ["random", "pinned", "pinned"] });
		});

		test(`${pin}: an empty answer that corrects nothing is still gathered over, and let go of`, async () => {
			for (const object of [null, OLD]) {
				const r = region(NEW, object);
				r.pinsNothing();
				expect((await r.get(`/cards/search?q=${encodeURIComponent(`${pin} art:flames`)}`)).status).toBe(200);
				expect(r.calls.map((c) => c.call)).toEqual(["pinned", "gather"]);
				expect(r.cancelled()).toBe(1);
			}
		});
	}
});

test("the page that is not used is cancelled, and the log names both builds", async () => {
	const { get, cancelled } = region(OLD, NEW);
	await get("/cards/search?q=otag%3Areanimate-copy");
	expect(cancelled()).toBe(1);
	expect(warn.mock.calls.map((c: unknown[]) => String(c[0]))).toEqual([
		expect.stringMatching(/spelled for build 1000 was answered from build 2000.*asking once more/),
	]);
});

test("/search explains the query it answered with, not the one it asked first", async () => {
	const { get } = region(OLD, NEW);
	const body = (await (await get("/search?q=otag%3Acopy-from-graveyard")).json()) as { query_explanation: string };
	expect(body.query_explanation).toContain("reanimate-copy");
	expect(body.query_explanation).not.toContain("copy-from-graveyard");
});

test("an ordinary search asks for nothing new, so its request is the one it always was", async () => {
	for (const [, url] of SURFACES) {
		const { get, calls } = region(OLD, NEW);
		await get(url("t:elf"));
		for (const { opts } of calls) expect(opts).not.toHaveProperty("tagSpellings");
	}
});

test("what the route keeps of a tag search is never sent to an engine object", async () => {
	for (const [, url] of SURFACES) {
		const { get, calls } = region(OLD, NEW);
		await get(url("otag:reanimate-copy"));
		for (const { opts } of calls) expect(opts).not.toHaveProperty("tagQuery");
	}
});

test("two searches in flight on one engine are each held to their own answer's check", async () => {
	const { engine } = region(OLD, NEW, OLD, NEW);
	const heard: string[][] = [[], []];
	const ask = (i: number) => {
		const tagQuery: TagQuery = {
			spellings: { build: OLD, oracle: [{ slug: "reanimate-copy", to: [SLUG[OLD] as string] }], art: [] },
			renamed: false,
			respell: async (check) => {
				heard[i]?.push(check.build);
				tagQuery.spellings = check;
				return "{}";
			},
		};
		const opts = { filterTreeJson: "{}", unique: "card", orderby: "name", limit: 1, offset: 0, fields: [], tagQuery };
		return engine.searchCardsAsJson(opts as never, "rows");
	};
	await Promise.all([ask(0), ask(1)]);
	expect(heard).toEqual([[NEW], []]);
});

test("an answer keeps its own check after others have arrived on the same engine", async () => {
	const checks = [OLD, NEW].map((build) => ({ build, oracle: [{ slug: "x", to: [build] }], art: [] }));
	const replies = [...checks, undefined];
	const searchCardsAsJson = async () => {
		const tagCheck = replies.shift();
		return { totalCards: 0, cardsBytes: new Uint8Array(), rowCount: 0, ...(tagCheck && { tagCheck }) };
	};
	const engine = new RemoteEngine({ searchCardsAsJson } as never, "wnam");
	const answers = [];
	for (let i = 0; i < 3; i++) answers.push(await engine.searchCardsAsJson({} as never, "rows"));
	expect(answers.map(tagCheckOf)).toEqual([...checks, undefined]);
	for (const answer of answers) expect(answer).not.toHaveProperty("tagCheck");
});
