// How often each search surface reads the build's tag alias map, through the real loader
// (src/engine/tag-aliases.ts) over a counting KV: never for a search without a tag term, once per
// isolate and build for the ones with one. The trees themselves are held to the eager parse in
// tests/parser/tag-alias-deferral.test.ts.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { forgetLiveTagAliases, liveTagAliases, tagAliasesKey } from "../../src/engine/tag-aliases";
import type { Env, StoreManifest } from "../../src/engine/types";
import type { RouteContext } from "../../src/routes/registry";
import { FakeEngine, FakeKV, makeCtx, testDispatch } from "./harness";

const BUILT_AT = "1000";
const KEY = tagAliasesKey(5, BUILT_AT);
const MAP =
	'{"oracle":{"reanimate-copy":"copy-from-graveyard","cycle-fetchland":"fetch-lands"},"art":{"flames":"fire"}}';

let kv: FakeKV;
let asked: number;
beforeEach(() => {
	forgetLiveTagAliases();
	kv = new FakeKV();
	kv.put(KEY, MAP);
	asked = 0;
});
afterEach(() => {
	forgetLiveTagAliases();
});

/** A request of an isolate whose live build is `builtAt`, as src/index.ts wires it. */
function request(engine = new FakeEngine(), builtAt = BUILT_AT): RouteContext {
	const manifest = { format_version: 5, built_at: builtAt } as unknown as StoreManifest;
	return {
		...makeCtx({ engine }),
		tagAliases: () => {
			asked++;
			return liveTagAliases({ STORE_KV: kv } as unknown as Env, manifest);
		},
	};
}

/** Every surface that parses a caller's query, by the URL that asks `q` of it. */
const SURFACES: [string, (q: string) => string][] = [
	["/cards/search", (q) => `/cards/search?q=${encodeURIComponent(q)}`],
	["/cards/search as CSV", (q) => `/cards/search?format=csv&q=${encodeURIComponent(q)}`],
	["/cards/random", (q) => `/cards/random?q=${encodeURIComponent(q)}`],
	["/search", (q) => `/search?q=${encodeURIComponent(q)}`],
	["the server-rendered page", (q) => `/?q=${encodeURIComponent(q)}`],
];

for (const [name, url] of SURFACES) {
	describe(name, () => {
		test("a search without a tag term never asks for the map", async () => {
			for (const q of ["elf", "t:elf c:g cmc<4", 'o:"otag:reanimate-copy"', "-is:foil e:khm"]) {
				const res = await testDispatch(request(), url(q));
				expect({ q, status: res.status, asked, reads: kv.reads }).toEqual({ q, status: 200, asked: 0, reads: [] });
			}
		});

		test("a query the parser refuses is refused without it", async () => {
			// No engine search either: the refusal is the parser's, not a query that lost its bad term.
			const engine = new FakeEngine();
			await testDispatch(request(engine), url("otag:reanimate-copy or"));
			expect({ asked, searched: engine.lastSearch ?? engine.lastSampleArgs }).toEqual({ asked: 0, searched: null });
		});

		test("the first tag search reads it, once; the next is answered from the isolate", async () => {
			for (const [q, slug] of [
				["otag:reanimate-copy", "copy-from-graveyard"],
				["t:elf or art:flames", "fire"],
				["is:fetchland", "fetch-lands"],
			] as const) {
				const engine = new FakeEngine();
				await testDispatch(request(engine), url(q));
				const tree = engine.lastSearch?.filterTreeJson ?? engine.lastSampleArgs?.filterTreeJson;
				expect({ q, found: tree?.includes(`"${slug}"`), reads: kv.reads }).toEqual({ q, found: true, reads: [KEY] });
			}
			expect(asked).toBe(3);
		});
	});
}

test("concurrent first tag searches share one read, and the ordinary ones beside them make none", async () => {
	const queries = ["otag:reanimate-copy", "elf", "art:flames", "is:fetchland", "t:elf"];
	const engines = queries.map(() => new FakeEngine());
	await Promise.all(
		queries.map((q, i) => testDispatch(request(engines[i]), `/cards/search?q=${encodeURIComponent(q)}`)),
	);
	expect(asked).toBe(3);
	expect(kv.reads).toEqual([KEY]);
	expect(engines[0]?.lastSearch?.filterTreeJson).toContain('"copy-from-graveyard"');
	expect(engines[2]?.lastSearch?.filterTreeJson).toContain('"fire"');
});

test("a refresh in between: each request resolves through the build it is pinned to", async () => {
	const next = tagAliasesKey(5, "2000");
	kv.put(next, '{"oracle":{"reanimate-copy":"renamed-again"},"art":{}}');
	const search = async (builtAt: string) => {
		const engine = new FakeEngine();
		await testDispatch(request(engine, builtAt), "/cards/search?q=otag%3Areanimate-copy");
		return engine.lastSearch?.filterTreeJson;
	};
	const [before, after] = await Promise.all([search(BUILT_AT), search("2000")]);
	expect(before).toContain('"copy-from-graveyard"');
	expect(after).toContain('"renamed-again"');
	expect(kv.reads.toSorted()).toEqual([KEY, next]);
});

test("a map that cannot be read costs that one search its aliases, not the next", async () => {
	kv.failOn.add(KEY);
	const engine = new FakeEngine();
	const res = await testDispatch(request(engine), "/cards/search?q=otag%3Areanimate-copy");
	expect(res.status).toBe(200);
	expect(engine.lastSearch?.filterTreeJson).toContain('"reanimate-copy"');
	kv.failOn.clear();
	await testDispatch(request(engine), "/cards/search?q=otag%3Areanimate-copy");
	expect(engine.lastSearch?.filterTreeJson).toContain('"copy-from-graveyard"');
});
