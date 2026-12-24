// A tag search while the router and the engine objects are on two store builds.
//
// A publish writes the manifest and then tells the objects, and the router's own copy of the
// manifest is minutes old on top, so either side can be ahead. Tags are resolved through ONE build's
// alias map before the search is asked, and a tag that changed its spelling between the builds
// matches nothing on the other. Every reply names the build it was answered from, and the search is
// asked once more, spelled for it, only when that changes the query.
//
// The real routes, PartitionedEngine, RemoteEngine and alias loader, over fake engine objects that
// hold the tag under their OWN build's spelling alone.

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { PartitionedEngine } from "../../src/engine/partitioned-engine";
import { RemoteEngine } from "../../src/engine/remote-engine";
import { forgetLiveTagAliases, tagAliasesKey, tagAliasesOf } from "../../src/engine/tag-aliases";
import type { Env, StoreManifest } from "../../src/engine/types";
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

let kv: FakeKV;
let warn: ReturnType<typeof spyOn>;
beforeEach(() => {
	forgetLiveTagAliases();
	kv = new FakeKV();
	for (const [build, map] of Object.entries(MAPS)) kv.put(tagAliasesKey(5, build), map);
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
		format_version: 5,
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
 * repeating); null is an object of a deploy that does not name its build. */
function region(router: string, ...objects: (string | null)[]) {
	const calls: { call: string; tree: string; opts: Record<string, unknown> }[] = [];
	/** The builds whose map was asked for, undefined being the router's own. */
	const mapsAsked: (string | undefined)[] = [];
	let cancelled = 0;
	let sparse = false;
	const answer = (call: string, opts: Record<string, unknown>) => {
		const build = objects[Math.min(calls.length, objects.length - 1)] as string | null;
		const tree = String(opts.filterTreeJson ?? "");
		// What crosses to the object is data: a function would fail the call in production.
		structuredClone(opts);
		calls.push({ call, tree, opts });
		if (call === "random" && sparse) return { build, cards: [], riders: { answeredBuild: build } };
		const asked = tree.match(/copy-from-graveyard|reanimate-copy/)?.[0];
		const cards = asked === undefined || asked === SLUG[build ?? OLD] ? [FIXTURE_CARDS[0]] : [];
		return { build, cards, riders: build === null ? {} : { answeredBuild: build } };
	};
	const json = (call: string) => async (opts: Record<string, unknown>) => {
		const { cards, riders } = answer(call, opts);
		const cardsBytes = new TextEncoder().encode(JSON.stringify(cards));
		return { totalCards: cards.length, cardsBytes, rowCount: cards.length, ...riders };
	};
	const objectsOf = (call: string) => async (opts: Record<string, unknown>) => {
		const { cards, riders } = answer(call, opts);
		return { totalCards: cards.length, cards, ...riders };
	};
	const stub = {
		searchCardsAsObjects: objectsOf("pinned"),
		gatherSearchAsObjects: objectsOf("gather"),
		searchCardsAsJson: json("pinned"),
		gatherSearchAsJson: json("gather"),
		scryfallSearch: json("pinned"),
		gatherScryfallSearch: json("gather"),
		randomCardsAsJson: (_n: number, _f: string[], _s: string, filterTreeJson: string) =>
			json("random")({ filterTreeJson }),
		typeAndKeywordCounts: async () => ({ types: {}, keywords: {}, setsWithExtras: [] }),
		fetch: async (request: Request) => {
			const body = (await request.json()) as { call: string; opts: Record<string, unknown> };
			const { build, cards } = answer(body.call === "cards" ? "pinned" : "gather", body.opts);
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
				headers: build === null || body.opts.nameBuild !== true ? {} : { "x-answered-build": build },
			});
		},
	};
	const manifest = manifestOf(router);
	const engine = new PartitionedEngine(
		() => new RemoteEngine(stub as never, "wnam"),
		manifest,
		async () => manifest,
	);
	const env = { STORE_KV: kv } as unknown as Env;
	const ctx: RouteContext = {
		...makeCtx({ engine: engine as never }),
		tagAliases: (builtAt) => {
			mapsAsked.push(builtAt);
			return tagAliasesOf(env, builtAt === undefined ? manifest : { format_version: 5, built_at: builtAt });
		},
	};
	const get = (url: string) => testDispatch(ctx, url);
	return { get, calls, engine, mapsAsked, cancelled: () => cancelled, drawsNothing: () => (sparse = true) };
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
					expect(res.headers.get("x-answered-build")).toBeNull();
					expect(calls.length).toBe(2);
					expect(calls[0]?.tree).toContain(SLUG[router] as string);
					expect(calls[1]?.tree).toContain(SLUG[objects] as string);
					// The second is the first with the spelling changed and nothing else.
					expect(calls[1]?.tree).toBe(calls[0]?.tree.replaceAll(SLUG[router] as string, SLUG[objects] as string));
				}
				// Two maps read, once each, however many searches: the isolate keeps both.
				expect(kv.reads.toSorted()).toEqual([tagAliasesKey(5, OLD), tagAliasesKey(5, NEW)]);
			});
		}

		test("asked once: the same build, an unchanged tag, no tag term, an object that names no build", async () => {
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
			kv.failOn.add(tagAliasesKey(5, NEW));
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
			// An object of the deploy before, which names no build; and a third build whose map does not read.
			kv.failOn.add(tagAliasesKey(5, "3000"));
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
			kv.put(tagAliasesKey(5, "3000"), MAPS[NEW] as string);
			SLUG["3000"] = SLUG[NEW] as string;
			const { get, calls } = region(OLD, NEW, "3000");
			expect(await shown(name, await get(url("otag:reanimate-copy")))).toBe(1);
			expect(calls.length).toBe(2);
		});

		test("a map that cannot be read is read once for the build that also answered", async () => {
			kv.failOn.add(tagAliasesKey(5, OLD));
			const { get, calls } = region(OLD, OLD);
			await (await get(url("otag:reanimate-copy"))).text();
			expect(kv.reads).toEqual([tagAliasesKey(5, OLD)]);
			const searches = name === "/cards/random" ? calls.filter((c) => c.call === "random") : calls;
			expect(searches.length).toBe(1);
		});
	});
}

test("the answering build's unreadable map is read once a request, however many searches that makes", async () => {
	kv.failOn.add(tagAliasesKey(5, NEW));
	const { get, calls, drawsNothing } = region(OLD, NEW);
	drawsNothing();
	const url = "/cards/random?q=art%3Aflames";
	expect((await get(url)).status).toBe(200);
	expect(calls.map((c) => c.call)).toEqual(["random", "gather", "gather"]);
	expect(kv.reads).toEqual([tagAliasesKey(5, OLD), tagAliasesKey(5, NEW)]);
	// The next request asks again: a fault is not remembered past the one that met it.
	await get(url);
	expect(kv.reads.slice(2)).toEqual([tagAliasesKey(5, NEW)]);
});

test("a rare random draw whose every step meets another build is each asked twice, and no more", async () => {
	const { get, calls, drawsNothing } = region(OLD, NEW, NEW, OLD, OLD, NEW, NEW);
	drawsNothing();
	expect((await get("/cards/random?q=otag%3Areanimate-copy")).status).toBe(200);
	expect(calls.map((c) => c.call)).toEqual(["random", "random", "gather", "gather", "gather", "gather"]);
	expect(kv.reads.toSorted()).toEqual([tagAliasesKey(5, OLD), tagAliasesKey(5, NEW)]);
});

test("a search pinned to one partition is asked again of that partition, not gathered", async () => {
	const { get, calls, engine } = region(OLD, NEW);
	const res = await get(`/cards/search?q=${encodeURIComponent(`oracleid:${ORACLE_ID} otag:reanimate-copy`)}`);
	expect(res.status).toBe(200);
	expect(calls.map((c) => c.call)).toEqual(["pinned", "pinned"]);
	expect(engine.pinnedAnswer).toBe(true);
	expect(engine.partitionCalls).toBe(2);
});

test("an answer from the build the query was spelled for is not spelled again to find that out", async () => {
	for (const [, url] of SURFACES) {
		const { get, mapsAsked } = region(NEW, NEW);
		await get(url("otag:reanimate-copy"));
		expect(mapsAsked).toEqual([undefined]);
	}
});

test("the page that is not used is cancelled, and the log names both builds", async () => {
	const { get, cancelled } = region(OLD, NEW);
	await get("/cards/search?q=otag%3Areanimate-copy");
	expect(cancelled()).toBe(1);
	expect(warn.mock.calls.map((c: unknown[]) => String(c[0]))).toEqual([
		expect.stringMatching(/answered from build 2000.*router on 1000.*asking once more/),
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
		for (const { opts } of calls) expect(opts).not.toHaveProperty("nameBuild");
	}
});

test("the check itself is never sent to an engine object", async () => {
	for (const [, url] of SURFACES) {
		const { get, calls } = region(OLD, NEW);
		await get(url("otag:reanimate-copy"));
		for (const { opts } of calls) expect(opts).not.toHaveProperty("treeForBuild");
	}
});

test("two searches in flight on one engine are each held to their own answer's build", async () => {
	const { engine } = region(OLD, NEW, OLD);
	const heard: string[][] = [[], []];
	const ask = (i: number) =>
		engine.searchCardsAsJson(
			{
				filterTreeJson: "{}",
				unique: "card",
				orderby: "name",
				limit: 1,
				offset: 0,
				fields: [],
				treeForBuild: async (build: string) => {
					heard[i]?.push(build);
					return null;
				},
			} as never,
			"rows",
		);
	await Promise.all([ask(0), ask(1)]);
	expect(heard).toEqual([[NEW], [OLD]]);
});

test("a random draw that falls back to counting keeps the spelling its sample was corrected to", async () => {
	const { get, calls, drawsNothing } = region(OLD, NEW);
	drawsNothing();
	expect((await get("/cards/random?q=otag%3Areanimate-copy")).status).toBe(200);
	expect(calls.map((c) => c.call)).toEqual(["random", "random", "gather", "gather"]);
});
