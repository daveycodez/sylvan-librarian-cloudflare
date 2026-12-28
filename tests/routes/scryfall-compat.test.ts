// The Scryfall-compatible /cards/* surface: route shapes, error bodies, and the two rules that
// make it a drop-in replacement rather than an approximation — absent keys stay absent, and a
// miss is a Scryfall-shaped 404 rather than this port's routes listing.

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { GatherAsk } from "../../src/engine/gather-telemetry";
import {
	encodeOracleIndexBuckets,
	ORACLE_PAIR_BYTES,
	oracleIndexBucketKey,
	oracleIndexBucketOf,
	uuidBytes,
} from "../../src/engine/oracle-index";
import { PartitionedEngine } from "../../src/engine/partitioned-engine";
import {
	encodeRulingsBucket,
	RULINGS_BUCKET_COUNT,
	RULINGS_CONTENT_GENERATION,
	RULINGS_FORMAT_VERSION,
	RULINGS_META_KEY,
	type RulingRow,
	type RulingsMeta,
	rulingsBucketKey,
	rulingsBucketOf,
} from "../../src/engine/rulings-kv";
import type { CollectionBatch, CollectionSource, Engine, StoreManifest } from "../../src/engine/types";
import { canonicalStringify, parseScryfallQueryWithDirectives } from "../../src/parser";
import { foldAccents as foldAccentsForTest } from "../../src/parser/pystr";
import { setParserForTests } from "../../src/routes/parser-bridge";
import type { RouteContext } from "../../src/routes/registry";
import { toScryfallCard } from "../../src/routes/scryfall-compat/objects";
import { stringifyScryfall } from "../../src/routes/scryfall-compat/respond";
import {
	COLLECTION_EDGE_TTL_S,
	collectionBodyKey,
	collectionCacheUrl,
	collectionUnpinned,
	rulingsOracleIdOf,
	setCollectionCodeVersionForTests,
} from "../../src/routes/scryfall-compat/routes";
import { FakeEngine, FakeKV, FIXTURE_CARDS, json, makeCtx, testDispatch } from "./harness";

const ctx = makeCtx();

/** POST bodies need a request with one; every other route ignores it. */
function postCtx(body: unknown, engine = new FakeEngine()) {
	return makeCtx({
		engine,
		request: new Request("https://sylvan-librarian.com/cards/collection", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
	});
}

/** Every console.log line `run` emits that starts with `prefix`. */
async function loggedLines(prefix: string, run: () => Promise<unknown>): Promise<string[]> {
	const logged: string[] = [];
	const spy = spyOn(console, "log").mockImplementation((line: unknown) => {
		logged.push(String(line));
	});
	try {
		await run();
	} finally {
		spy.mockRestore();
	}
	return logged.filter((l) => l.startsWith(prefix));
}

describe("GET /cards/search", () => {
	test("logs one values-free shape line per request that reaches the Worker", async () => {
		const lines = await loggedLines("cards/search: ", () =>
			testDispatch(ctx, "/cards/search?q=elf&unique=art&order=released&page=2"),
		);
		expect(lines.length).toBe(1);
		expect(lines[0]).toMatch(
			/^cards\/search: shape=card_name:coll unique=artwork order=released dir=\w+ page=2 format=json extras=[01] variations=[01] multilingual=0 pin=0 list=- calls=-1 gathered=- status=\d{3}$/,
		);
		expect(lines[0]).not.toContain("elf");
	});

	test("the line says which format was asked for, and never the parameter's own text", async () => {
		const formatOf = async (query: string, engine = new FakeEngine()) => {
			const [line] = await loggedLines("cards/search: ", () =>
				testDispatch(makeCtx({ engine }), `/cards/search?q=bolt${query}`),
			);
			return / page=1 format=(\S+) extras=/.exec(line as string)?.[1];
		};
		expect(await formatOf("")).toBe("json");
		expect(await formatOf("&format=csv")).toBe("csv");
		// Served as JSON (csv.ts), so logged as JSON; and nothing a client typed reaches the log.
		expect(await formatOf("&format=CSV")).toBe("json");
		expect(await formatOf("&format=x%20status%3D200")).toBe("json");
		// A failed CSV page answers in JSON, but it is the CSV search that failed.
		expect(await formatOf("&format=csv", Object.assign(new FakeEngine(), { searchError: new Error("boom") }))).toBe(
			"csv",
		);
	});

	test("the line carries the engine's pin and partition-call count, and a failed search's status", async () => {
		const engine = Object.assign(new FakeEngine(), { partitionCalls: 1, pinnedAnswer: true });
		const pinned = await loggedLines("cards/search: ", () => testDispatch(makeCtx({ engine }), "/cards/search?q=bolt"));
		expect(pinned[0]).toMatch(/ pin=1 list=- calls=1 gathered=- status=200$/);

		// n15: how many partitions the gather's coordinator asked.
		const gathering = Object.assign(new FakeEngine(), { partitionCalls: 1, gatheredPartitions: 0 });
		const pruned = await loggedLines("cards/search: ", () =>
			testDispatch(makeCtx({ engine: gathering }), "/cards/search?q=bolt"),
		);
		expect(pruned[0]).toMatch(/ pin=0 list=- calls=1 gathered=0 status=200$/);

		// y1: a card-list query asked k of the N partitions.
		const listed = Object.assign(new FakeEngine(), {
			partitionCalls: 1,
			gatheredPartitions: 3,
			listPartitions: "3/10",
		});
		const narrowed = await loggedLines("cards/search: ", () =>
			testDispatch(makeCtx({ engine: listed }), "/cards/search?q=bolt"),
		);
		expect(narrowed[0]).toMatch(/ pin=0 list=3\/10 calls=1 gathered=3 status=200$/);

		const failing = new FakeEngine();
		failing.searchError = new Error("boom");
		const failed = await loggedLines("cards/search: ", () =>
			testDispatch(makeCtx({ engine: failing }), "/cards/search?q=bolt"),
		);
		expect(failed.length).toBe(1);
		expect(failed[0]).toMatch(/ pin=0 list=- calls=-1 gathered=- status=5\d\d$/);
	});

	test("a sampled gather's measurements end the line, and are nowhere in the response", async () => {
		const measured = (engine: FakeEngine) => {
			const real = engine.scryfallSearchPage.bind(engine);
			engine.scryfallSearchPage = async (...args) => {
				const ask = new GatherAsk();
				const res = await ask
					.send(() => real(...args))
					.catch((err: unknown) => {
						ask.failed(err);
						throw err;
					});
				ask.answered(res, res, false, "v=1 total=40");
				return res;
			};
			return engine;
		};
		let res = new Response();
		const [line] = await loggedLines("cards/search: ", async () => {
			res = await testDispatch(makeCtx({ engine: measured(new FakeEngine()) }), "/cards/search?q=elf");
			return res;
		});
		expect(line).toMatch(/ status=200 gather\[rpc=\d+ ask=\d+ sends=1 neighbour=0 moved=0 v=1 total=40\]$/);
		expect(JSON.stringify([...res.headers]) + (await res.text())).not.toContain("total=40");

		const failing = measured(Object.assign(new FakeEngine(), { searchError: new Error("boom") }));
		const [failed] = await loggedLines("cards/search: ", () =>
			testDispatch(makeCtx({ engine: failing }), "/cards/search?q=bolt"),
		);
		expect(failed).toMatch(/ status=5\d\d gather\[rpc=- ask=\d+ sends=1 neighbour=0 moved=0 failed\]$/);
	});

	test("answers a Scryfall List object with the cards spliced in", async () => {
		const res = await testDispatch(ctx, "/cards/search?q=elf");
		expect(res.status).toBe(200);
		const body = await json(res);
		expect(body.object).toBe("list");
		expect(body.total_cards).toBe(17);
		// The DO encodes `data`; the route splices the string in without parsing it. If the splice
		// missed, this is the empty array the envelope was built with.
		expect(Array.isArray(body.data)).toBe(true);
		expect((body.data as unknown[]).length).toBeGreaterThan(0);
		expect((body.data as Record<string, unknown>[])[0]?.object).toBe("card");
	});

	test("an empty query is Scryfall's 400, not this port's", async () => {
		const body = await json(await testDispatch(ctx, "/cards/search"));
		expect(body.object).toBe("error");
		expect(body.code).toBe("bad_request");
		// U+2018 in `didn‘t`, and a `warnings: null` beside it: Scryfall writes both, and this is
		// the body a client sees most often after a typo.
		expect(body.details).toBe("You didn\u2018t enter anything to search for.");
		expect(Object.keys(body)).toEqual(["object", "code", "status", "warnings", "details"]);
		expect(body.warnings).toBeNull();
	});

	test("page is Scryfall's to_i-and-clamp, never a rejection", async () => {
		// Measured on api.scryfall.com 2026-08-16: page=0, page=-3, page=abc and page= all serve
		// page 1, and page=2.5 / page=+2 / page=2abc truncate at the first non-digit. This port
		// answered `400 "The page parameter must be a positive integer."` — a sentence Scryfall
		// does not own and a rejection it does not make.
		for (const page of ["0", "-3", "abc", "", "0x2", "1e2", "-0"]) {
			const res = await testDispatch(ctx, `/cards/search?q=elf&page=${page}`);
			expect(res.status).toBe(200);
		}
	});

	test("a page past the end is Scryfall's 422, not a 404", async () => {
		// The two answers say different things and Scryfall gives them different statuses: a query
		// that matched nothing is `404 not_found` at every page, and a page beyond a result that DID
		// match is `422 validation_error`. Answering 404 to both told a paginating client its query
		// had stopped matching.
		const res = await testDispatch(ctx, "/cards/search?q=elf&page=9999");
		expect(res.status).toBe(422);
		const body = await json(res);
		expect(body.code).toBe("validation_error");
		expect(body.details).toBe(
			"You have paginated beyond the end of these results, reduce your `page` parameter or refer to " +
				"the syntax guide at https://scryfall.com/docs/reference",
		);
		// Scryfall's 422 carries no `warnings` key even when terms were ignored.
		expect("warnings" in body).toBe(false);
	});

	test("a query that matched nothing keeps the 404 at every page", async () => {
		const engine = new FakeEngine();
		engine.cards = [];
		engine.totalCards = 0;
		for (const page of ["1", "5"]) {
			const res = await testDispatch(makeCtx({ engine }), `/cards/search?q=elf&page=${page}`);
			expect(res.status).toBe(404);
			expect((await json(res)).code).toBe("not_found");
		}
	});

	test("the no-match body cites docs/reference, which is where Scryfall's points", async () => {
		const engine = new FakeEngine();
		engine.cards = [];
		engine.totalCards = 0;
		const body = await json(await testDispatch(makeCtx({ engine }), "/cards/search?q=elf"));
		expect(body.details).toBe(
			"Your query didn\u2019t match any cards. Adjust your search terms or refer to the syntax guide " +
				"at https://scryfall.com/docs/reference",
		);
	});

	test("a query whose every term was ignored is a 400 carrying the warnings", async () => {
		const res = await testDispatch(ctx, "/cards/search?q=subtype%3Aeldrazi");
		expect(res.status).toBe(400);
		const body = await json(res);
		// Scryfall's key ORDER, warnings before details — measured on the live body.
		expect(Object.keys(body)).toEqual(["object", "code", "status", "warnings", "details"]);
		expect(body.details).toBe("All of your terms were ignored.");
		expect(body.warnings).toEqual([
			"Invalid expression \u201csubtype:eldrazi\u201d was ignored. Unknown keyword \u201csubtype\u201d.",
		]);
	});

	test("a surviving term makes an ignored one a warning on a 200", async () => {
		const engine = new FakeEngine();
		const body = await json(await testDispatch(makeCtx({ engine }), "/cards/search?q=f%3Anotaformat+t%3Aelf"));
		expect(body.object).toBe("list");
		expect(body.warnings).toEqual([
			"Invalid expression \u201cf:notaformat\u201d was ignored. Unknown game format \u201cnotaformat\u201d",
		]);
		// The ignored term really left the query rather than being reported and kept.
		expect(engine.lastSearch?.filterTreeJson).not.toContain("legalities");
	});

	test("the store build's alias map reaches the parse", async () => {
		// The route resolves `otag:` spellings through the tables the context hands it — the live
		// build's map in production (src/engine/tag-aliases.ts). Without them the spelling is the
		// slug; with them it is the slug the store carries.
		const tagAliases = { oracle: new Map([["reanimate-copy", "copy-from-graveyard"]]), art: new Map() };
		const engine = new FakeEngine();
		await testDispatch(makeCtx({ engine, tagAliases }), "/cards/search?q=otag%3Areanimate-copy");
		expect(engine.lastSearch?.filterTreeJson).toContain('"copy-from-graveyard"');
		expect(engine.lastSearch?.filterTreeJson).not.toContain('"reanimate-copy"');
		const plain = new FakeEngine();
		await testDispatch(makeCtx({ engine: plain }), "/cards/search?q=otag%3Areanimate-copy");
		expect(plain.lastSearch?.filterTreeJson).toContain('"reanimate-copy"');
	});

	test("typographic quotes reach the parser as the quotes they stand for", async () => {
		// Users paste curly quotes constantly; this port answered `400 Failed to parse query` to
		// every one of them while Scryfall folds four characters and searches.
		const engine = new FakeEngine();
		const res = await testDispatch(makeCtx({ engine }), `/cards/search?q=${encodeURIComponent("o:\u201cdraw\u201d")}`);
		expect(res.status).toBe(200);
		const plain = new FakeEngine();
		await testDispatch(makeCtx({ engine: plain }), `/cards/search?q=${encodeURIComponent('o:"draw"')}`);
		expect(engine.lastSearch?.filterTreeJson).toBe(plain.lastSearch?.filterTreeJson as string);
	});

	test("a malformed regex is a 400, never a 5xx", async () => {
		// The engine used to compile this one and its failure escaped as a bare 503 with a non-JSON
		// body — the worst answer a JSON API can give to user-controlled text.
		const res = await testDispatch(ctx, `/cards/search?q=${encodeURIComponent("o:/[unclosed/")}`);
		expect(res.status).toBe(400);
		const body = await json(res);
		expect(body.warnings).toEqual([
			"Invalid expression \u201co:/[unclosed/\u201d was ignored. " +
				"Invalid regular expression: brackets [] not balanced.",
		]);
	});

	test("unbalanced parentheses get Scryfall's own sentence", async () => {
		const res = await testDispatch(ctx, `/cards/search?q=${encodeURIComponent("e:khm (t:god")}`);
		expect(res.status).toBe(400);
		const body = await json(res);
		expect(body.details).toBe("Your search contains unclosed parentheses.");
		expect(body.warnings).toBeNull();
	});

	test("a 404 carries no warnings, even when terms were ignored", async () => {
		// Scryfall's not-found body is `{object, code, status, details}` and nothing else, whether or
		// not the query had a term it dropped.
		const engine = new FakeEngine();
		engine.cards = [];
		engine.totalCards = 0;
		const body = await json(await testDispatch(makeCtx({ engine }), "/cards/search?q=f%3Anotaformat+t%3Aelf"));
		expect(Object.keys(body)).toEqual(["object", "code", "status", "details"]);
	});

	test("an unrecognized unique mode is silent, as Scryfall's is", async () => {
		for (const unique of ["card", "printing", "printings", "artwork", "bogus"]) {
			const body = await json(await testDispatch(ctx, `/cards/search?q=elf&unique=${unique}`));
			expect(body.warnings).toBeUndefined();
		}
	});

	test("an unknown order warns and falls back to name instead of failing the search", async () => {
		const body = await json(await testDispatch(ctx, "/cards/search?q=elf&order=penny"));
		expect(body.warnings).toEqual(["This server cannot sort by 'penny' yet; sorted by name instead."]);
	});

	test("next_page spells out every effective parameter, not just what was sent", async () => {
		const engine = new FakeEngine();
		engine.totalCards = 1000;
		const body = await json(await testDispatch(makeCtx({ engine }), "/cards/search?q=elf"));
		expect(body.has_more).toBe(true);
		const next = new URL(body.next_page as string);
		expect(next.searchParams.get("page")).toBe("2");
		expect(next.searchParams.get("unique")).toBe("cards");
		expect(next.searchParams.get("order")).toBe("name");
	});

	test("next_page spells q as Scryfall does", async () => {
		// Each read off api.scryfall.com on 2026-12-27.
		const cases: [string, string][] = [
			["o:“draw”", "o%3A%22draw%22"],
			["o:“it’s”", "o%3A%22it%27s%22"],
			['o:"–"', "o%3A%22%E2%80%94%22"],
			['o:"\u2011"', "o%3A%22-%22"],
			['o:"„x"', "o%3A%22%E2%80%9Ex%22"],
			["o:/(a|b)~.*!/", "o%3A%2F%28a%7Cb%29~.%2A%21%2F"],
			['o:"%7E"', "o%3A%22%257e%22"],
		];
		for (const [q, want] of cases) {
			const engine = new FakeEngine();
			engine.totalCards = 1000;
			const body = await json(await testDispatch(makeCtx({ engine }), `/cards/search?q=${encodeURIComponent(q)}`));
			const got = /[?&]q=([^&]*)/.exec(body.next_page as string)?.[1];
			expect([q, got]).toEqual([q, want]);
		}
	});

	test("next_page omits dir when it resolves to auto, and spells it out when it does not", async () => {
		// The ONE parameter Scryfall leaves out of next_page. Verified live 2026-08-16:
		// `?dir=asc` echoes `dir=asc`; `?dir=auto` and an absent `dir` both echo no `dir` at all.
		// Spelling `dir=auto` in put every paged next_page one parameter away from Scryfall's,
		// and a client follows that URL verbatim into every later page.
		const engine = new FakeEngine();
		engine.totalCards = 1000;
		const plain = await json(await testDispatch(makeCtx({ engine }), "/cards/search?q=elf"));
		expect(new URL(plain.next_page as string).searchParams.has("dir")).toBe(false);

		const explicitAuto = await json(await testDispatch(makeCtx({ engine }), "/cards/search?q=elf&dir=auto"));
		expect(new URL(explicitAuto.next_page as string).searchParams.has("dir")).toBe(false);

		const asc = await json(await testDispatch(makeCtx({ engine }), "/cards/search?q=elf&dir=asc"));
		expect(new URL(asc.next_page as string).searchParams.get("dir")).toBe("asc");
	});

	// ─── include_extras ───────────────────────────────────────────────────────
	// Scryfall's default hides memorabilia, un-sets, playtest promos and the "Card" type-line
	// family from `/cards/search` and returns them under `include_extras=true`. It is a QUERY-TIME
	// filter there, and now here: those printings are imported and carry `is:extra`, where they
	// used to be refused at import — which made `include_extras=true` answer nothing at all and
	// `/cards/named` 404 on cards Scryfall serves.

	test("the default ANDs -is:extra AND -is:variation into the filter tree", async () => {
		// Both default gates, in ONE flat AndNode rather than two nested wraps — the caller's own
		// tree stays the first operand whichever gates are closed.
		const engine = new FakeEngine();
		await testDispatch(makeCtx({ engine }), "/cards/search?q=elf");
		const tree = JSON.parse(engine.lastSearch?.filterTreeJson ?? "null");
		expect(tree.node_type).toBe("AndNode");
		expect(tree.kwargs.operands).toHaveLength(3);
		const negated = tree.kwargs.operands.slice(1);
		for (const node of negated) {
			expect(node.node_type).toBe("NotNode");
			expect(node.kwargs.operand.kwargs.lhs.kwargs.attribute_name).toBe("card_is_tags");
		}
		expect(
			negated.map((n: { kwargs: { operand: { kwargs: { rhs: string[] } } } }) => n.kwargs.operand.kwargs.rhs),
		).toEqual([["extra"], ["variation"]]);
	});

	test("include_extras=true leaves the tree alone", async () => {
		const engine = new FakeEngine();
		await testDispatch(makeCtx({ engine }), "/cards/search?q=elf&include_extras=true");
		const tree = JSON.parse(engine.lastSearch?.filterTreeJson ?? "null");
		expect(JSON.stringify(tree)).not.toContain("extra");
	});

	test("a caller's own is:extra term is an UNCONDITIONAL trigger", async () => {
		// `is:extra` is one of the terms Scryfall auto-enables on, so the default conjunct is not
		// added at all and the tree carries the caller's term once. (It used to read `is:extra AND
		// NOT is:extra` — an empty set — which is not what api.scryfall.com answers.)
		const engine = new FakeEngine();
		await testDispatch(makeCtx({ engine }), "/cards/search?q=is%3Aextra");
		const json = JSON.stringify(JSON.parse(engine.lastSearch?.filterTreeJson ?? "null"));
		expect(json.split('"extra"').length - 1).toBe(1);
		// The only negation left is the OTHER gate's — `is:extra` does not auto-enable variations.
		expect(json.split("NotNode").length - 1).toBe(1);
		expect(json).toContain('"variation"');
	});

	test("a set term auto-enables extras ONLY when that set has one", async () => {
		// The measured rule, both halves. `q=e:lea` echoes include_extras=true on
		// api.scryfall.com and `is:extra e:lea` is 1 (Crusade); `q=e:khm` echoes false and
		// `is:extra e:khm` is 0. A perfect split over 18 probed sets.
		const engine = new FakeEngine();
		engine.setsWithExtrasList = ["lea"];
		await testDispatch(makeCtx({ engine }), "/cards/search?q=e%3Alea");
		expect(JSON.stringify(JSON.parse(engine.lastSearch?.filterTreeJson ?? "null"))).not.toContain("extra");

		await testDispatch(makeCtx({ engine }), "/cards/search?q=e%3Akhm");
		expect(JSON.stringify(JSON.parse(engine.lastSearch?.filterTreeJson ?? "null"))).toContain("extra");
	});

	test("the trigger propagates through or, and and negation", async () => {
		// It is a SYNTACTIC property of the terms, not of the result set: `-e:lea t:land` is true
		// on Scryfall and `-e:war t:land` is false, though neither result can contain an extra.
		const engine = new FakeEngine();
		engine.setsWithExtrasList = ["lea"];
		for (const q of ["-e%3Alea+t%3Aland", "e%3Awar+or+e%3Alea", "(e%3Alea+t%3Acreature)+or+t%3Aland"]) {
			await testDispatch(makeCtx({ engine }), `/cards/search?q=${q}`);
			expect(JSON.stringify(JSON.parse(engine.lastSearch?.filterTreeJson ?? "null"))).not.toContain('"extra"');
		}
		await testDispatch(makeCtx({ engine }), "/cards/search?q=-e%3Awar+t%3Aland");
		expect(JSON.stringify(JSON.parse(engine.lastSearch?.filterTreeJson ?? "null"))).toContain('"extra"');
	});

	test("a:, wm:, layout: and t:token trigger unconditionally", async () => {
		// Each fires on the TERM, not on what it matches: `a:"Wesley Burt"` triggers on Scryfall
		// although `a:"Wesley Burt" is:extra` is 0, and `layout:normal` triggers.
		const engine = new FakeEngine();
		for (const q of ["a%3Aguay", "wm%3Amirran", "layout%3Anormal", "t%3Atoken"]) {
			await testDispatch(makeCtx({ engine }), `/cards/search?q=${q}`);
			expect(JSON.stringify(JSON.parse(engine.lastSearch?.filterTreeJson ?? "null"))).not.toContain('"extra"');
		}
	});

	test("the hidden card classes trigger by their type, and their equally-hidden neighbours do not", async () => {
		// Scryfall's syntax docs promise the vanguard/plane/scheme/phenomenon classes back when the
		// query names their type, and the echo agrees — then adds `t:emblem` and refuses
		// `t:dungeon`, `t:attraction`, `t:contraption` and `t:sticker`, classes every bit as
		// hidden. Probed 2026-08-27, one echo per value; the gap this pins: `t:plane` answers 185
		// on api.scryfall.com and this route answered 404. See `EXTRAS_TYPE_TRIGGERS`.
		const engine = new FakeEngine();
		const treeOf = () => JSON.stringify(JSON.parse(engine.lastSearch?.filterTreeJson ?? "null"));
		for (const q of ["t%3Aplane", "t%3Aphenomenon", "t%3Ascheme", "t%3Avanguard", "t%3Aemblem"]) {
			await testDispatch(makeCtx({ engine }), `/cards/search?q=${q}`);
			expect(treeOf(), q).not.toContain('"extra"');
		}
		for (const q of ["t%3Adungeon", "t%3Aattraction", "t%3Acreature"]) {
			await testDispatch(makeCtx({ engine }), `/cards/search?q=${q}`);
			expect(treeOf(), q).toContain('"extra"');
		}
		// The regex spelling removes the trigger for the new values exactly as it does for
		// `t:/token/`: `t:/plane/ or cmc=3` echoes false on api.scryfall.com (2026-08-27), and the
		// `lowered` suppression reaches it through the same `family()` unification.
		await testDispatch(makeCtx({ engine }), "/cards/search?q=t%3A%2Fplane%2F");
		expect(treeOf()).toContain('"extra"');
	});

	test("a name: REGEX triggers whether or not the rewrite lowered it to a literal", async () => {
		// The trigger is on the SPELLING, and `lowerLiteralRegexes` erases the spelling: a
		// metacharacter-free `name:/…/` becomes `name:"…"` in the wire tree, byte for byte, because
		// that is upstream's rewrite and the parity fixtures compare it. Measured on
		// api.scryfall.com 2026-08-16: `name:/zzzqq/` matches nothing and STILL echoes
		// `include_extras=true`; `name:/^z/` does too; `name:"zzzqq"` echoes false. The parser hands
		// the lowering out of band (`loweredRegexAttributes`) so all three answer correctly here.
		const engine = new FakeEngine();
		const treeOf = () => JSON.stringify(JSON.parse(engine.lastSearch?.filterTreeJson ?? "null"));

		// Lowered to a literal — the case that used to miss.
		await testDispatch(makeCtx({ engine }), "/cards/search?q=name%3A%2Fzzzqq%2F");
		expect(treeOf()).not.toContain('"extra"');

		// A real pattern, which keeps its RegexValueNode and always did trigger.
		await testDispatch(makeCtx({ engine }), "/cards/search?q=name%3A%2F%5Ez%2F");
		expect(treeOf()).not.toContain('"extra"');

		// The genuinely quoted literal, which must NOT trigger — the half that keeps the fix from
		// being "every name: term forces extras".
		await testDispatch(makeCtx({ engine }), "/cards/search?q=name%3A%22zzzqq%22");
		expect(treeOf()).toContain('"extra"');

		// ...and a lowered regex on ANOTHER column, which Scryfall does not trigger on either.
		await testDispatch(makeCtx({ engine }), "/cards/search?q=o%3A%2Fzzzqq%2F");
		expect(treeOf()).toContain('"extra"');
	});

	test("the SAME lowering suppresses the value triggers, which is the other direction", async () => {
		// One cause, two errors. `t:token cmc=3` is 6 on api.scryfall.com (extras auto-enabled) and
		// `t:/token/ cmc=3` is 0; `is:/extra/ cmc=3` and `border:/silver/ cmc=3` both answer plain
		// `cmc=3` (22,832) and echo `include_extras=false`. After the rewrite all three regex forms
		// are byte-identical to their plain spellings in the wire tree, so only the parser's record
		// of what it lowered can tell them apart.
		const engine = new FakeEngine();
		const treeOf = () => JSON.stringify(JSON.parse(engine.lastSearch?.filterTreeJson ?? "null"));
		for (const q of ["t%3A%2Ftoken%2F", "is%3A%2Fextra%2F", "border%3A%2Fsilver%2F"]) {
			await testDispatch(makeCtx({ engine }), `/cards/search?q=${q}`);
			expect(treeOf(), q).toContain('"extra"'); // the default conjunct is still there
		}
		// A metacharacter keeps the RegexValueNode, and a type regex never triggered anyway.
		await testDispatch(makeCtx({ engine }), "/cards/search?q=t%3A%2F%5Etoken%24%2F");
		expect(treeOf()).toContain('"extra"');
		// The pairs are keyed by column AND value, so a plain trigger beside a lowered regex on the
		// same column still fires.
		await testDispatch(makeCtx({ engine }), "/cards/search?q=t%3Atoken+t%3A%2Fgoblin%2F");
		expect(treeOf()).not.toContain('"extra"');
	});

	test("is:oversized, is:reserved, is:rebalanced and is:glossy trigger; the other is: values do not", async () => {
		// Found by probing all 32 STORED `is:` values this parser supports for the echo, 2026-08-16.
		// The negative half is the load-bearing one: `is:variation` (93 bare vs 97 with the flag),
		// `is:convention` (63 vs 67), `is:judge` (173 vs 176) and `is:league` (6 vs 18) all CONTAIN
		// extras and still echo false, so a rule read off result counts would add them wrongly.
		//
		// `glossy` is the same lesson from the other side. It was left out because it holds NO
		// extras, which makes its count identical either way — and the echo says `true` regardless,
		// because the rule is syntactic. A count cannot measure this; only the echo can.
		const engine = new FakeEngine();
		const treeOf = () => JSON.stringify(JSON.parse(engine.lastSearch?.filterTreeJson ?? "null"));
		// `funny` joined the stored values on 2026-09-08 (it fired before too, as the derived
		// `st:funny` term the rewrite used to make of it — same verdict, different door).
		for (const value of ["oversized", "reserved", "rebalanced", "glossy", "funny"]) {
			await testDispatch(makeCtx({ engine }), `/cards/search?q=is%3A${value}`);
			expect(treeOf(), value).not.toContain('"extra"');
		}
		for (const value of ["variation", "convention", "judge", "league", "promo", "foil"]) {
			await testDispatch(makeCtx({ engine }), `/cards/search?q=is%3A${value}`);
			expect(treeOf(), value).toContain('"extra"');
		}
	});

	test("a DERIVED is: fires on the term the caller wrote, not on what it expanded into", async () => {
		// `expandDerivedPredicates` replaces `is:split` with `layout:split` before the wire tree
		// exists, and `layout:` is an unconditional trigger while `is:split` is not: measured on
		// api.scryfall.com 2026-08-16, `is:split` echoes `include_extras=false` and answers 327
		// where `layout:split` echoes `true` and answers 347. All 90 derived values were probed one
		// at a time; twelve fire and 78 do not, and the split follows NO structural rule —
		// `is:mdfc` fires with zero extras in its population, `is:stamped` does not fire with 696.
		const engine = new FakeEngine();
		const treeOf = () => JSON.stringify(JSON.parse(engine.lastSearch?.filterTreeJson ?? "null"));

		// Derived, expands to a trigger, and does NOT fire there — the defect this closes. Every one
		// of these lowers to `layout:`, and `has:artist` lowers to `artist:/./`. `is:commander` used
		// to lower to a subtree ending in `-banned:commander`; it is a stored tag since generation 55
		// and stays here as the non-trigger it still is.
		for (const q of [
			"is:split",
			"is:flip",
			"is:transform",
			"is:tdfc",
			"is:meld",
			"is:leveler",
			"is:adventure",
			"has:artist",
			"is:commander",
		]) {
			await testDispatch(makeCtx({ engine }), `/cards/search?q=${encodeURIComponent(q)}`);
			expect(treeOf(), q).toContain('"extra"'); // the default exclusion survives
		}

		// Derived AND a measured trigger. `has:glossy` is the interesting one: it expands to an
		// `is:glossy` leaf, which the walk must decline to read as the caller's own — and then fires
		// anyway, on the term.
		for (const q of ["is:token", "is:mdfc", "is:dfc", "is:planar", "is:watermark", "has:watermark", "has:glossy"]) {
			await testDispatch(makeCtx({ engine }), `/cards/search?q=${encodeURIComponent(q)}`);
			expect(treeOf(), q).not.toContain('"extra"');
		}

		// The spelling the caller DID write still fires, beside the one they did not: suppression is
		// keyed by column and value, not by column.
		await testDispatch(makeCtx({ engine }), "/cards/search?q=is%3Asplit+layout%3Anormal");
		expect(treeOf()).not.toContain('"extra"');
	});

	// ─── include_variations ───────────────────────────────────────────────────
	// The third of Scryfall's three search parameters, and the last one this route only echoed.
	// Measured with queries that fire no auto-enable: `t:creature` is 51,473 bare and 51,523 with
	// the parameter, `cmc=3` 22,832 against 22,854, `o:draw` 12,301 against 12,303.

	test("include_variations=true drops the -is:variation conjunct and keeps the extras one", async () => {
		const engine = new FakeEngine();
		await testDispatch(makeCtx({ engine }), "/cards/search?q=elf&include_variations=true");
		const json = JSON.stringify(JSON.parse(engine.lastSearch?.filterTreeJson ?? "null"));
		expect(json).not.toContain('"variation"');
		expect(json).toContain('"extra"');
	});

	test("both parameters true leaves the tree alone", async () => {
		const engine = new FakeEngine();
		await testDispatch(makeCtx({ engine }), "/cards/search?q=elf&include_variations=true&include_extras=true");
		const tree = JSON.parse(engine.lastSearch?.filterTreeJson ?? "null");
		expect(JSON.stringify(tree)).not.toContain("NotNode");
	});

	test("a caller's own is:variation term forces the gate, over an explicit false", async () => {
		// The ONLY auto-enable this gate has, and it is a FORCE: `t:creature or is:variation` sent
		// with `include_variations=false` answers 51,566 on api.scryfall.com and echoes `true`.
		const engine = new FakeEngine();
		for (const q of ["is%3Avariation", "is%3Avariation&include_variations=false", "t%3Aelf+or+is%3Avariation"]) {
			await testDispatch(makeCtx({ engine }), `/cards/search?q=${q}`);
			const json = JSON.stringify(JSON.parse(engine.lastSearch?.filterTreeJson ?? "null"));
			expect(json.split('"variation"').length - 1, q).toBe(1);
		}
	});

	test("nothing that auto-enables EXTRAS auto-enables variations", async () => {
		// The two trigger rules are different, and this is the half that would be wrong if the
		// variations gate had simply been pointed at `extrasTriggers`. Each of these echoes
		// `include_extras=true include_variations=false` on api.scryfall.com; a SET term does not
		// enable it either (`e:hho` is 21 bare and 23 only with the parameter).
		const engine = new FakeEngine();
		engine.setsWithExtrasList = ["hho"];
		for (const q of [
			"a%3Aguay",
			"wm%3Amirran",
			"layout%3Anormal",
			"t%3Atoken",
			"is%3Aextra",
			"is%3Aoversized",
			"e%3Ahho",
		]) {
			await testDispatch(makeCtx({ engine }), `/cards/search?q=${q}`);
			expect(JSON.stringify(JSON.parse(engine.lastSearch?.filterTreeJson ?? "null")), q).toContain('"variation"');
		}
	});

	test("next_page echoes the RESOLVED include_variations", async () => {
		const engine = new FakeEngine();
		engine.totalCards = 1000;
		const res = await testDispatch(makeCtx({ engine }), "/cards/search?q=is%3Avariation&include_variations=false");
		const body = (await res.json()) as { next_page?: string };
		expect(new URL(body.next_page ?? "http://x/").searchParams.get("include_variations")).toBe("true");

		const plain = await testDispatch(makeCtx({ engine }), "/cards/search?q=elf");
		const plainBody = (await plain.json()) as { next_page?: string };
		expect(new URL(plainBody.next_page ?? "http://x/").searchParams.get("include_variations")).toBe("false");
	});

	test("border:silver triggers extras and every other border value does not", async () => {
		// `border:gold` is the control, and the reason this is a trigger rather than a coincidence:
		// every gold border is a World Championship card, so the whole population is memorabilia —
		// it answers 0 bare and 1,373 with `include_extras=true`, which is what a NON-trigger on
		// this attribute looks like. `border:silver` answers 665 both ways and echoes true unsent,
		// with only 108 of the 665 inside `is:extra`.
		const engine = new FakeEngine();
		const treeOf = () => JSON.stringify(JSON.parse(engine.lastSearch?.filterTreeJson ?? "null"));
		await testDispatch(makeCtx({ engine }), "/cards/search?q=border%3Asilver");
		expect(treeOf()).not.toContain('"extra"');
		for (const value of ["gold", "black", "white", "borderless"]) {
			await testDispatch(makeCtx({ engine }), `/cards/search?q=border%3A${value}`);
			expect(treeOf(), value).toContain('"extra"');
		}
		await testDispatch(makeCtx({ engine }), "/cards/search?q=frame%3A2015");
		expect(treeOf()).toContain('"extra"');
	});

	test("banned: triggers at every value, and f: only at premodern", async () => {
		// Both bind to `card_legalities`, so the alias separates them. `banned:` fires wholesale
		// (legacy/vintage/modern/pauper all echo true) while `restricted:vintage` does not; and of
		// the 21 format values probed one at a time, `premodern` is the only one that fires —
		// `legal:premodern` fires too, so it is the value rather than the alias.
		const engine = new FakeEngine();
		const treeOf = () => JSON.stringify(JSON.parse(engine.lastSearch?.filterTreeJson ?? "null"));
		for (const q of [
			"banned%3Alegacy",
			"banned%3Avintage",
			"f%3Apremodern",
			"format%3Apremodern",
			"legal%3Apremodern",
		]) {
			await testDispatch(makeCtx({ engine }), `/cards/search?q=${q}`);
			expect(treeOf(), q).not.toContain('"extra"');
		}
		for (const q of ["restricted%3Avintage", "f%3Apauper", "f%3Alegacy", "legal%3Astandard"]) {
			await testDispatch(makeCtx({ engine }), `/cards/search?q=${q}`);
			expect(treeOf(), q).toContain('"extra"');
		}
	});

	test("a set-type term does NOT auto-enable extras", async () => {
		const engine = new FakeEngine();
		await testDispatch(makeCtx({ engine }), "/cards/search?q=st%3Amemorabilia");
		expect(JSON.stringify(JSON.parse(engine.lastSearch?.filterTreeJson ?? "null"))).toContain("extra");
	});

	test("next_page echoes the RESOLVED include_extras, not the parameter as sent", async () => {
		// `q=e:lea&include_extras=false` echoes `include_extras=true` on api.scryfall.com AND
		// returns the extras. Echoing the raw parameter made the link contradict its own page.
		const engine = new FakeEngine();
		engine.setsWithExtrasList = ["lea"];
		engine.totalCards = 1000;
		const res = await testDispatch(makeCtx({ engine }), "/cards/search?q=e%3Alea&include_extras=false");
		const body = (await res.json()) as { next_page?: string };
		expect(new URL(body.next_page ?? "http://x/").searchParams.get("include_extras")).toBe("true");
	});

	test("oracleid: forces include_extras, in the tree and the echo — mtgseeker's Prints strip shape", async () => {
		// `oracleid:<Mechtitan>&unique=prints&include_extras=false` is tneo/14 and sld/1969 on
		// api.scryfall.com, both extras, and its `or cmc=3` form echoes `include_extras=true`
		// (2026-09-25). This route answered 404: the gate closed on a trigger it did not know.
		const engine = new FakeEngine();
		engine.totalCards = 1000;
		const id = "a4fecf0a-a7b3-49e4-bbb2-9690dff5a8f4";
		const res = await testDispatch(
			makeCtx({ engine }),
			`/cards/search?q=oracleid%3A${id}&unique=prints&order=released&include_extras=false`,
		);
		const body = (await res.json()) as { next_page?: string };
		expect(new URL(body.next_page ?? "http://x/").searchParams.get("include_extras")).toBe("true");
		expect(engine.lastSearch?.filterTreeJson).not.toContain('"extra"');
		// A malformed id is DROPPED with Scryfall's warning before the gate sees the tree, so it
		// cannot open it: `oracleid:abc or cmc=3` echoes false there.
		await testDispatch(makeCtx({ engine }), "/cards/search?q=oracleid%3Anotauuid+e%3Akhm");
		expect(engine.lastSearch?.filterTreeJson).toContain('"extra"');
	});

	test("is:extra is a SUPPORTED value — it filters rather than warning", async () => {
		const engine = new FakeEngine();
		const res = await testDispatch(makeCtx({ engine }), "/cards/search?q=is%3Aextra&include_extras=true");
		const body = (await res.json()) as { warnings?: string[] };
		expect((body.warnings ?? []).join(" ")).not.toContain("extra");
	});

	test("include_multilingual=true threads into the engine options", async () => {
		const engine = new FakeEngine();
		await testDispatch(makeCtx({ engine }), "/cards/search?q=elf&include_multilingual=true");
		expect(engine.lastSearch?.includeMultilingual).toBe(true);
	});

	test("the default is FALSE — Scryfall's English/canonical-only lane — and is sent explicitly", async () => {
		// Explicitly false rather than absent: the wire contract is that the route always states
		// the lane, so "absent" never grows a meaning of its own inside the engine.
		const engine = new FakeEngine();
		await testDispatch(makeCtx({ engine }), "/cards/search?q=elf");
		expect(engine.lastSearch?.includeMultilingual).toBe(false);
	});

	test("unrecognized spellings read as false, like every other boolean param here", async () => {
		const engine = new FakeEngine();
		await testDispatch(makeCtx({ engine }), "/cards/search?q=elf&include_multilingual=banana");
		expect(engine.lastSearch?.includeMultilingual).toBe(false);
	});

	// ── In-query directives (upstream #893) ──────────────────────────────────
	//
	// The parser has always STRIPPED these from the tree; this route then dropped what it was
	// handed, so a directive was a silent no-op. Measured against api.scryfall.com 2026-08-16:
	// `is:foil e:khm unique:prints` returns 387 there (the unique-PRINTS count) against 285 for
	// `is:foil e:khm`, and this route answered 285.
	test("an in-query directive reaches the engine options", async () => {
		const engine = new FakeEngine();
		await testDispatch(makeCtx({ engine }), "/cards/search?q=elf%20unique%3Aprints");
		expect(engine.lastSearch?.unique).toBe("printing");

		await testDispatch(makeCtx({ engine }), "/cards/search?q=elf%20order%3Acmc");
		expect(engine.lastSearch?.orderby).toBe("cmc");

		await testDispatch(makeCtx({ engine }), "/cards/search?q=elf%20sort%3Areleased");
		expect(engine.lastSearch?.orderby).toBe("released");

		await testDispatch(makeCtx({ engine }), "/cards/search?q=elf%20dir%3Adesc");
		expect(engine.lastSearch?.direction).toBe("desc");

		await testDispatch(makeCtx({ engine }), "/cards/search?q=elf%20direction%3Adesc");
		expect(engine.lastSearch?.direction).toBe("desc");

		await testDispatch(makeCtx({ engine }), "/cards/search?q=elf%20prefer%3Aoldest");
		expect(engine.lastSearch?.prefer).toBe("oldest");
	});

	test("a directive OVERRIDES the query parameter, in both directions", async () => {
		// Measured, not assumed (api.scryfall.com, 2026-08-16):
		//   q=is:foil e:khm unique:prints & unique=cards  -> 387, the PRINTS count
		//   q=is:foil e:khm unique:cards  & unique=prints -> 285, the CARDS count
		//   q=… order:cmc & order=name                    -> sorted by cmc
		//   q=… dir:desc  & dir=asc                       -> descending
		const engine = new FakeEngine();
		await testDispatch(makeCtx({ engine }), "/cards/search?q=elf%20unique%3Aprints&unique=cards");
		expect(engine.lastSearch?.unique).toBe("printing");

		await testDispatch(makeCtx({ engine }), "/cards/search?q=elf%20unique%3Acards&unique=prints");
		expect(engine.lastSearch?.unique).toBe("card");

		await testDispatch(makeCtx({ engine }), "/cards/search?q=elf%20order%3Acmc&order=name");
		expect(engine.lastSearch?.orderby).toBe("cmc");

		await testDispatch(makeCtx({ engine }), "/cards/search?q=elf%20dir%3Adesc&dir=asc");
		expect(engine.lastSearch?.direction).toBe("desc");
	});

	test("next_page lowercases q and collapses its whitespace, like Scryfall", async () => {
		// Measured 2026-08-16: `E:KHM T:Creature OR T:Land` comes back as
		// `q=e:khm t:creature or t:land`, `a:"Rebecca Guay"` as `a:"rebecca guay"` (inside the
		// quotes), `o:/^Whenever/` as `o:/^whenever/`, `name:Éowyn` as `name:éowyn`, and a query
		// with doubled or edge whitespace comes back trimmed and collapsed.
		const engine = new FakeEngine();
		engine.totalCards = 1000;
		const body = await json(
			await testDispatch(makeCtx({ engine }), "/cards/search?q=%20%20E%3AKHM%20%20T%3ACreature%20OR%20T%3ALand%20"),
		);
		expect(new URL(body.next_page as string).searchParams.get("q")).toBe("e:khm t:creature or t:land");
	});

	test("an order Scryfall serves and this server cannot keeps its own spelling in next_page", async () => {
		// `penny` and `review` fall back to `name` here and Scryfall sorts by them, so Scryfall's
		// echo says `order=penny`. Echoing `name` would round-trip fine (page 2 falls back the
		// same way) but differ from Scryfall for nothing. `cubecobra` is the deliberate opposite:
		// Scryfall echoes `name` because it has no such ordering, and echoing `name` here would
		// hand back a link that pages by NAME after a page ordered by cubecobra.
		const engine = new FakeEngine();
		engine.totalCards = 1000;
		const penny = await json(await testDispatch(makeCtx({ engine }), "/cards/search?q=elf&order=penny"));
		expect(new URL(penny.next_page as string).searchParams.get("order")).toBe("penny");

		const cube = await json(await testDispatch(makeCtx({ engine }), "/cards/search?q=elf&order=cubecobra"));
		expect(new URL(cube.next_page as string).searchParams.get("order")).toBe("cubecobra");

		// An order NEITHER side has resolves to name on both.
		const bogus = await json(await testDispatch(makeCtx({ engine }), "/cards/search?q=elf&order=nosuchorder"));
		expect(new URL(bogus.next_page as string).searchParams.get("order")).toBe("name");
	});

	test("next_page echoes the RESOLVED order and unique, not the raw parameters", async () => {
		// Scryfall's own echo, measured 2026-08-16: `q=t:creature order:cmc unique:prints` with no
		// order/unique parameters at all answers a next_page carrying `order=cmc&unique=prints`,
		// and `q=t:creature dir:desc` carries `dir=desc`. `q` echoes verbatim, directive included,
		// so the two have to agree — otherwise page 2 pages a different result set than page 1.
		const engine = new FakeEngine();
		engine.totalCards = 1000;
		const body = await json(
			await testDispatch(makeCtx({ engine }), "/cards/search?q=elf%20order%3Acmc%20unique%3Aprints%20dir%3Adesc"),
		);
		const next = new URL(body.next_page as string);
		expect(next.searchParams.get("order")).toBe("cmc");
		expect(next.searchParams.get("unique")).toBe("prints");
		expect(next.searchParams.get("dir")).toBe("desc");
		expect(next.searchParams.get("q")).toBe("elf order:cmc unique:prints dir:desc");
	});

	// has_more's FALSE branch, which nothing pinned while the page count was recovered by walking
	// the encoded cards. It is now `rowCount` off the engine result (EngineSerializedResult), so a
	// producer that forgets to set it would silently report a last page as having a next one.
	test("a result set that fits on one page has no next page", async () => {
		const engine = new FakeEngine();
		engine.totalCards = FIXTURE_CARDS.length;
		const body = await json(await testDispatch(makeCtx({ engine }), "/cards/search?q=elf"));
		expect(body.total_cards).toBe(FIXTURE_CARDS.length);
		expect((body.data as unknown[]).length).toBe(FIXTURE_CARDS.length);
		expect(body.has_more).toBe(false);
		expect(body.next_page).toBeUndefined();
	});
});

describe("GET /cards/named", () => {
	test("exact matches on the folded name", async () => {
		const body = await json(await testDispatch(ctx, "/cards/named?exact=Llanowar%20Elves"));
		expect(body.object).toBe("card");
		expect(body.name).toBe("Llanowar Elves");
	});

	test("neither exact nor fuzzy is a 400", async () => {
		const res = await testDispatch(ctx, "/cards/named");
		expect(res.status).toBe(400);
		expect((await json(res)).details).toBe("You must provide a `fuzzy` or `exact` parameter");
	});

	test("a miss is Scryfall's 404 with the name quoted", async () => {
		const res = await testDispatch(ctx, "/cards/named?exact=Not%20A%20Card");
		expect(res.status).toBe(404);
		const body = await json(res);
		expect(body.object).toBe("error");
		expect(body.details).toContain("No cards found matching");
	});

	// A reversible printing prints its name twice (`Tuvasa the Sunlit // Tuvasa the Sunlit`), and
	// api.scryfall.com resolves that name back to the printing: `exact=Tuvasa the Sunlit // Tuvasa
	// the Sunlit` is sld/1328 there (2026-10-04) and was a 404 here, where the search `!"Tuvasa
	// the Sunlit // Tuvasa the Sunlit"` already answered the same printing.
	test("a doubled name that misses is asked once more, as the name a reversible printing prints", async () => {
		const wire = (query: string) => canonicalStringify(parseScryfallQueryWithDirectives(query).tree);
		const ask = async (name: string, set = "") => {
			const engine = new FakeEngine();
			const res = await testDispatch(
				makeCtx({ engine }),
				`/cards/named?exact=${encodeURIComponent(name)}${set === "" ? "" : `&set=${set}`}`,
			);
			return { engine, res };
		};

		const doubled = await ask("Tuvasa the Sunlit // Tuvasa the Sunlit");
		expect(doubled.res.status).toBe(200);
		expect((await json(doubled.res)).object).toBe("card");
		expect(doubled.engine.lastSearch).toMatchObject({
			filterTreeJson: wire('!"tuvasa the sunlit // tuvasa the sunlit"'),
			unique: "card",
			prefer: "default",
			limit: 1,
			offset: 0,
		});
		// Case and the spaces around `//` are immaterial (`exact=Ajani Goldmane//Ajani Goldmane`
		// is sld/745), and `set=` scopes the printing (`&set=sld` is sld/745, `&set=c18` a 404).
		expect((await ask("AJANI GOLDMANE//ajani goldmane")).engine.lastSearch?.filterTreeJson).toBe(
			wire('!"Ajani Goldmane // Ajani Goldmane"'),
		);
		expect((await ask("Ajani Goldmane // Ajani Goldmane", "sld")).engine.lastSearch?.filterTreeJson).toBe(
			wire('!"Ajani Goldmane // Ajani Goldmane" e:sld'),
		);

		// No printing prints it: the 404 this route always gave, naming what was asked.
		const engine = new FakeEngine();
		engine.cards = [];
		const none = await testDispatch(makeCtx({ engine }), "/cards/named?exact=Fire%20%2F%2F%20Fire");
		expect(none.status).toBe(404);
		expect((await json(none)).details).toBe("No cards found matching “Fire // Fire”");
	});

	test("no other exact lookup pays for it: a hit, a plain miss and a two-name miss search nothing", async () => {
		for (const name of ["Llanowar Elves", "Not A Card", "Fire // Ice", "Fire //", "// Fire", "A // A // A"]) {
			const engine = new FakeEngine();
			await testDispatch(makeCtx({ engine }), `/cards/named?exact=${encodeURIComponent(name)}`);
			expect([name, engine.lastSearch]).toEqual([name, null]);
		}
		// A name or a set that could not be written into the query is not asked about either.
		for (const url of ['/cards/named?exact=a"b%20%2F%2F%20a"b', "/cards/named?exact=a%20%2F%2F%20a&set=x%20y"]) {
			const engine = new FakeEngine();
			expect((await testDispatch(makeCtx({ engine }), url)).status).toBe(404);
			expect(engine.lastSearch).toBeNull();
		}
	});

	// `fuzzy=` with one name said twice is the same printing, before any stage runs: on
	// api.scryfall.com 2026-10-04 `fuzzy=ajani goldmane ajani goldmane` is sld/745, `fuzzy=Temple
	// Garden Temple Garden` ecl/351, `fuzzy=mechtitan mechtitan` sld/1969 — and `&set=m11`, where
	// no printing prints the doubled name, is m11's own Ajani Goldmane.
	test("a fuzzy needle of one name said twice is the reversible printing, and the stages when there is none", async () => {
		const wire = (query: string) => canonicalStringify(parseScryfallQueryWithDirectives(query).tree);
		for (const needle of ["ajani goldmane ajani goldmane", "Ajani Goldmane // Ajani Goldmane"]) {
			const engine = new FakeEngine();
			const res = await testDispatch(makeCtx({ engine }), `/cards/named?fuzzy=${encodeURIComponent(needle)}`);
			expect(res.status).toBe(200);
			expect(engine.lastSearch?.filterTreeJson).toBe(wire('!"ajani goldmane // ajani goldmane"'));
		}
		const scoped = new FakeEngine();
		await testDispatch(makeCtx({ engine: scoped }), "/cards/named?fuzzy=mechtitan%20mechtitan&set=sld");
		expect(scoped.lastSearch?.filterTreeJson).toBe(wire('!"mechtitan // mechtitan" e:sld'));

		// No printing prints it: the three stages answer, as they did.
		const none = new FakeEngine();
		none.cards = [];
		none.scryfallFuzzyStatus = "ambiguous";
		none.scryfallExactNames = [];
		const res = await testDispatch(makeCtx({ engine: none }), "/cards/named?fuzzy=zzzz%20zzzz");
		expect((await json(res)).type).toBe("ambiguous");

		// A needle that is not two equal halves searches nothing first.
		for (const needle of ["llanowar elves", "fire ice", "bolt", "a b a", "a b b a"]) {
			const engine = new FakeEngine();
			await testDispatch(makeCtx({ engine }), `/cards/named?fuzzy=${encodeURIComponent(needle)}`);
			expect([needle, engine.lastSearch]).toEqual([needle, null]);
		}
	});

	// x74: a word is a run of letters and digits in ANY script. The split was `\w`, which is
	// ASCII, so a needle with no Latin letter had no words and was answered as a missing
	// parameter. On api.scryfall.com 2026-10-04 `fuzzy=稲妻` is Lightning Bolt (msc/806, ja),
	// `Удар молнии` clb/187 (ru), `闪电击` 2x2/117 (zhs), `迷える歌い手、ミク` Azusa sld/1597 by its
	// flavor name, and `ゴジラ、怪獣王` a 404 `No cards found matching “ゴジラ、怪獣王”`.
	test("a fuzzy needle with no Latin letter is a lookup, not a missing parameter", async () => {
		const asked: [string, string[]][] = [];
		const engine = new FakeEngine();
		(engine as Engine).scryfallNamedFuzzy = async (folded, words) => {
			asked.push([folded, words]);
			return { status: "miss" };
		};
		const needles: [string, string, string[]][] = [
			["稲妻", "稲妻", ["稲妻"]],
			["ゴジラ、怪獣王", "コシラ、怪獣王", ["コシラ", "怪獣王"]],
			["Удар молнии", "удар молнии", ["удар", "молнии"]],
			["闪电击", "闪电击", ["闪电击"]],
			["번개", foldAccentsForTest("번개"), [foldAccentsForTest("번개")]],
			["アン コー ル の 電 術 師", "アン コー ル の 電 術 師", ["アン", "コー", "ル", "の", "電", "術", "師"]],
		];
		for (const [needle, folded, words] of needles) {
			asked.length = 0;
			const res = await testDispatch(makeCtx({ engine }), `/cards/named?fuzzy=${encodeURIComponent(needle)}`);
			expect([needle, res.status]).toEqual([needle, 404]);
			const body = await json(res);
			expect([needle, body.code, body.details]).toEqual([needle, "not_found", `No cards found matching “${needle}”`]);
			expect(asked).toEqual([[folded, words]]);
		}
	});

	test("punctuation alone names the card whose name is punctuation; only an empty needle is missing", async () => {
		// `fuzzy=-`, `?`, `. .`, `、、` and `…` are each `_____` (unh/23) on api.scryfall.com, as
		// `fuzzy=_` already was here; `fuzzy=%20` is the missing-parameter 400 on both.
		const asked: [string, string[]][] = [];
		const engine = new FakeEngine();
		(engine as Engine).scryfallNamedFuzzy = async (folded, words) => {
			asked.push([folded, words]);
			return { status: "miss" };
		};
		for (const needle of ["-", "?", ". .", "、、", "…", "!!!"]) {
			asked.length = 0;
			const res = await testDispatch(makeCtx({ engine }), `/cards/named?fuzzy=${encodeURIComponent(needle)}`);
			expect([needle, res.status, asked]).toEqual([needle, 404, [["_", ["_"]]]]);
		}
		for (const needle of [" ", "   ", "\t"]) {
			asked.length = 0;
			const res = await testDispatch(makeCtx({ engine }), `/cards/named?fuzzy=${encodeURIComponent(needle)}`);
			expect([needle, res.status, asked]).toEqual([needle, 400, []]);
			expect((await json(res)).details).toBe("You must provide a `fuzzy` or `exact` parameter");
		}
	});

	test("ambiguous is a not_found carrying a type, exactly as Scryfall spells it", async () => {
		const engine = new FakeEngine();
		engine.scryfallExactNames = [];
		engine.scryfallFuzzyStatus = "ambiguous";
		const res = await testDispatch(makeCtx({ engine }), "/cards/named?fuzzy=zzzz%20qqqq");
		expect(res.status).toBe(404);
		const body = await json(res);
		// Measured on api.scryfall.com (`fuzzy=aust com`, 2026-08-16): the code is the coarse
		// class and `type` is what tells a client "refine" from "does not exist". The mirror sent
		// `code: "ambiguous"` with no type, which is what the named-fuzzy-aust-com live-parity
		// deviation recorded.
		expect(body.code).toBe("not_found");
		expect(body.type).toBe("ambiguous");
		expect(body.details).toContain("Too many cards match ambiguous name");
	});

	test("format=text renders rather than answering JSON", async () => {
		const res = await testDispatch(ctx, "/cards/named?exact=Llanowar%20Elves&format=text");
		expect(res.headers.get("content-type")).toContain("text/plain");
		expect(await res.text()).toContain("Llanowar Elves");
	});

	test("format=image redirects to the CDN", async () => {
		const res = await testDispatch(ctx, "/cards/named?exact=Llanowar%20Elves&format=image");
		expect(res.status).toBe(302);
		expect(res.headers.get("Location")).toMatch(/^https:\/\/cards\.scryfall\.io\/display\/front\/.*\.webp/);
	});

	// Every row below was read off api.scryfall.com on 2026-12-27: isd/51, dis/149, lea/161 and the
	// unscanned astx/66s (art series) and trk/91/it (one image).
	test("format=image picks the face, the size and the refusal Scryfall does", async () => {
		const id = "11bf83bb-c95b-4b4f-9a56-ce7a1816307a";
		const faces = [{ name: "A" }, { name: "B" }];
		const at = (path: string, ext: string) => `https://cards.scryfall.io/${path}/1/1/${id}.${ext}`;
		const noBack = "This card does not have a second face";
		const noImage = "This card does not have an image available on Scryfall yet";
		const transform = { layout: "transform", card_faces: faces };
		const split = { layout: "split", card_faces: faces };
		const unscanned = { layout: "art_series", image_status: "missing", card_faces: faces };
		const cases: [Record<string, unknown>, string, string][] = [
			[transform, "", at("display/front", "webp")],
			[transform, "&face=front", at("display/front", "webp")],
			[transform, "&face=back", at("display/back", "webp")],
			[transform, "&face=sideways", at("display/front", "webp")],
			[transform, "&version=bogus", at("display/front", "webp")],
			[transform, "&version=png&face=back", at("png/back", "png")],
			[transform, "&version=jpeg", at("normal/front", "jpg")],
			// The retired names are not versions any more, so each is the default like `bogus`.
			...["small", "normal", "large", "art_crop", "border_crop"].map(
				(version): [Record<string, unknown>, string, string] => [
					transform,
					`&version=${version}`,
					at("display/front", "webp"),
				],
			),
			[split, "", at("display/front", "webp")],
			[split, "&face=back", noBack],
			[{ layout: "normal" }, "", at("display/front", "webp")],
			[{ layout: "normal" }, "&face=back", noBack],
			[unscanned, "", noImage],
			[unscanned, "&face=back", noImage],
			[{ layout: "normal", image_status: "missing" }, "", noImage],
			[{ layout: "normal", image_status: "missing" }, "&face=back", noImage],
			[{ layout: "normal", image_status: "missing" }, "&version=png", noImage],
		];
		for (const [row, params, want] of cases) {
			const engine = new FakeEngine();
			const card = toScryfallCard({ name: "A // B", scryfall_id: id, set_code: "isd", collector_number: "51", ...row });
			(engine as Engine).scryfallExactName = async () => card as never;
			const res = await testDispatch(makeCtx({ engine }), `/cards/named?exact=a&format=image${params}`);
			const label = `${row.layout}${params}`;
			if (want.startsWith("https:")) {
				expect([label, res.status, res.headers.get("Location")]).toEqual([label, 302, want]);
			} else {
				const body = await json(res);
				expect([label, res.status, body.code, body.details]).toEqual([label, 422, "validation_error", want]);
				expect(res.headers.get("Cache-Control")).toBe("public");
			}
		}
	});

	test("a version named after an Object.prototype member falls back to the default like any unknown version", async () => {
		// `uris[version]` on a plain object found `constructor`, `__proto__` and friends, and
		// answered a 302 to `function Object() { [native code] }` — cached 48 hours.
		const plain = await testDispatch(ctx, "/cards/named?exact=Llanowar%20Elves&format=image");
		const fallback = plain.headers.get("Location");
		for (const version of ["constructor", "__proto__", "hasOwnProperty", "toString", "valueOf"]) {
			const res = await testDispatch(ctx, `/cards/named?exact=Llanowar%20Elves&format=image&version=${version}`);
			expect(res.status).toBe(302);
			expect(res.headers.get("Location")).toBe(fallback);
		}
	});
});

describe("GET /cards/autocomplete", () => {
	test("answers a Catalog object", async () => {
		const body = await json(await testDispatch(ctx, "/cards/autocomplete?q=llan"));
		expect(body.object).toBe("catalog");
		expect(body.data).toEqual(["Llanowar Elves"]);
		expect(body.total_values).toBe(1);
	});

	test("under two characters is an empty catalog, not a corpus scan", async () => {
		const engine = new FakeEngine();
		const body = await json(await testDispatch(makeCtx({ engine }), "/cards/autocomplete?q=l"));
		expect(body.total_values).toBe(0);
		expect(engine.lastAutocomplete).toBeNull();
	});

	// The engine matches `card_name_folded`, so the needle has to arrive folded or an ASCII query
	// can never reach a name carrying diacritics. Unfolded, `q=eowyn` answered an EMPTY catalog
	// while `q=éowyn` answered three cards — against Scryfall, which answers both. Asserted on what
	// the ENGINE receives rather than on results, because the fixture corpus has no accented names
	// and a result-shaped test would pass just as well without the fold.
	test.each([
		["É" + "owyn", "eowyn"],
		["Jötun", "jotun"],
		["Lim-Dûl", "lim-dul"],
		["LLAN", "llan"],
	])("folds and lowercases %p before the engine sees it", async (query, expected) => {
		const engine = new FakeEngine();
		await testDispatch(makeCtx({ engine }), `/cards/autocomplete?q=${encodeURIComponent(query)}`);
		expect(engine.lastAutocomplete?.prefix).toBe(expected);
	});

	// `include_extras` offers every card, not the ones a default search shows. api.scryfall.com
	// 2026-10-04: `mechtitan` is "Mechtitan Core" alone and `&include_extras=true` adds "Mechtitan"
	// and "Mechtitan // Mechtitan"; the spellings `1`, `yes`, `on` and any case of `true` count, and
	// `false`, `0`, an empty value and the parameter left out are all the default. Asserted on what
	// the ENGINE receives, because the fixture corpus has no extras to widen the answer with.
	test.each([
		["&include_extras=true", true],
		["&include_extras=TRUE", true],
		["&include_extras=1", true],
		["&include_extras=yes", true],
		["&include_extras=on", true],
		["&include_extras=false", false],
		["&include_extras=0", false],
		["&include_extras=", false],
		["", false],
	])("%p asks the engine for extras: %p", async (suffix, expected) => {
		const engine = new FakeEngine();
		await testDispatch(makeCtx({ engine }), `/cards/autocomplete?q=llan${suffix}`);
		expect(engine.lastAutocomplete?.includeExtras).toBe(expected);
	});
});

describe("GET /cards/search pinned to an oracle id", () => {
	test("the all-printings lookup answers as before through the single-store fake", async () => {
		const engine = new FakeEngine();
		const res = await testDispatch(
			makeCtx({ engine }),
			"/cards/search?q=oracleid%3Aaa686c34-cf28-4d4a-bcef-5a34cccdbf87&unique=prints&order=released",
		);
		expect(res.status).toBe(200);
		expect(engine.lastSearch?.filterTreeJson).toContain("aa686c34-cf28-4d4a-bcef-5a34cccdbf87");
	});
});

describe("GET /cards/random", () => {
	test("carries Scryfall's no-cache — a cached random card is one card forever", async () => {
		// Its own engine, whose count agrees with its rows: the route draws at a random offset in
		// `totalCards`, and the shared fake reports more cards than it holds.
		const engine = new FakeEngine();
		engine.totalCards = engine.cards.length;
		const res = await testDispatch(makeCtx({ engine }), "/cards/random");
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-cache");
	});

	test("a draw is ONE engine request: the weighted sampler, not a count and a page", async () => {
		const engine = new FakeEngine();
		engine.totalCards = engine.cards.length;
		const res = await testDispatch(makeCtx({ engine }), "/cards/random?q=elf");
		expect(res.status).toBe(200);
		expect(engine.lastSampleArgs?.numCards).toBe(1);
		expect(engine.lastSampleArgs?.filterTreeJson).toContain('"extra"');
		// No gathered search ran: the sampler answered.
		expect(engine.lastSearch).toBeNull();
	});

	test("a sampler that answers no row falls back to the count-then-offset draw, and its 404", async () => {
		const engine = new FakeEngine();
		engine.cards = [];
		engine.totalCards = 0;
		const res = await testDispatch(makeCtx({ engine }), "/cards/random?q=e%3Anotaset");
		expect(res.status).toBe(404);
		expect(engine.lastSampleArgs?.numCards).toBe(1);
		expect(engine.lastSearch).not.toBeNull();
		expect(((await res.json()) as { details: string }).details).toBe(
			"0 cards matched this search, a random card could not be returned.",
		);
	});

	describe("the store changes between the count and the draw", () => {
		/** A sampler that finds nothing, then searches over as many matches as `matches` says, in turn. */
		const drawOver = async (...matches: number[]) => {
			const engine = new FakeEngine();
			const [card] = engine.cards;
			engine.randomCardsAsObjects = async () => [];
			const offsets: number[] = [];
			const search = engine.scryfallSearch.bind(engine);
			engine.scryfallSearch = (opts, baseUrl) => {
				const now = matches[offsets.length] as number;
				offsets.push(opts.offset);
				engine.totalCards = now;
				engine.cards = Array(now).fill(card);
				return search(opts, baseUrl);
			};
			const random = spyOn(Math, "random").mockReturnValue(0.99);
			try {
				const res = await testDispatch(makeCtx({ engine }), "/cards/random?q=elf");
				return { status: res.status, cache: res.headers.get("Cache-Control"), offsets };
			} finally {
				random.mockRestore();
			}
		};

		test("fewer cards match than were counted: drawn once more among those, not a 404", async () => {
			expect(await drawOver(9, 9)).toEqual({ status: 200, cache: "no-cache", offsets: [0, 8] });
			expect(await drawOver(9, 3, 3)).toEqual({ status: 200, cache: "no-cache", offsets: [0, 8, 2] });
		});

		test("none match any more: the 404 it then is", async () => {
			expect(await drawOver(9, 0)).toEqual({ status: 404, cache: "no-cache", offsets: [0, 8] });
		});

		test("fewer again: a 503 no cache reuses, and no third draw", async () => {
			expect(await drawOver(9, 5, 2)).toEqual({ status: 503, cache: "no-cache", offsets: [0, 8, 4] });
		});
	});

	test("stays on the default-English lane — no include_multilingual in its engine options", async () => {
		// The route takes no include_multilingual parameter (Scryfall's doesn't either); a `lang:`
		// term in q widens inside the engine, so the option is simply never set here.
		const engine = new FakeEngine();
		await testDispatch(makeCtx({ engine }), "/cards/random?q=elf");
		expect(engine.lastSearch?.includeMultilingual).toBeUndefined();
	});

	// ── the extras gate, which this route ran without until 2026-08-17 ──────────
	//
	// MEASURED on api.scryfall.com the same day, two requests: `t:goblin cmc=0` fires no trigger
	// and holds nothing but extras, and `/cards/random` answers 404 for it bare and a token
	// (q07/T12) with `include_extras=true`. Same rule as `/cards/search`, same module.

	test("q draws from the gated corpus — the same conjunct /cards/search adds", async () => {
		const engine = new FakeEngine();
		await testDispatch(makeCtx({ engine }), "/cards/random?q=lightning+bolt");
		// The sampler draws from the gated tree (and so does the count-then-offset fallback).
		expect(engine.lastSampleArgs?.filterTreeJson).toContain('"extra"');
		expect(engine.lastSampleArgs?.filterTreeJson).toContain('"variation"');
	});

	test("include_extras=true is honored here, because api.scryfall.com honors it here", async () => {
		const engine = new FakeEngine();
		await testDispatch(makeCtx({ engine }), "/cards/random?q=lightning+bolt&include_extras=true");
		const json = engine.lastSampleArgs?.filterTreeJson ?? "";
		expect(json).not.toContain('"extra"');
		expect(json).toContain('"variation"');
	});

	test("a trigger term auto-enables the gate here too", async () => {
		const engine = new FakeEngine();
		engine.setsWithExtrasList = ["lea"];
		await testDispatch(makeCtx({ engine }), "/cards/random?q=e%3Alea");
		expect(engine.lastSampleArgs?.filterTreeJson).not.toContain('"extra"');
		await testDispatch(makeCtx({ engine }), "/cards/random?q=e%3Akhm");
		expect(engine.lastSampleArgs?.filterTreeJson).toContain('"extra"');
	});

	test("the bare draw stays UNGATED — deliberately, and not measured", async () => {
		// Scryfall's own bare `/cards/random` was never established either way: it echoes nothing,
		// and separating a ~10% extras share from zero would take tens of draws from an endpoint
		// that rate-limits this repo. The whole-corpus draw is what this route has always done, so
		// it is what it keeps doing until somebody measures the other side. See the handler.
		const engine = new FakeEngine();
		engine.totalCards = engine.cards.length;
		await testDispatch(makeCtx({ engine }), "/cards/random");
		expect(engine.lastSampleArgs?.filterTreeJson).not.toContain('"extra"');
	});
});

describe("cache headers", () => {
	// Measured against api.scryfall.com rather than guessed. This surface exists so a client can
	// change one base URL, and how long it may reuse a response is part of what it observes — an
	// uncached /cards/* would also put every request through the Worker and the Durable Object,
	// against a 100k/day allowance, on the surface mtg-seeker actually calls.
	test.each([
		["/cards/search?q=elf", "public, max-age=57600, stale-while-revalidate=86400"],
		["/cards/aaaaaaaa-0000-4000-8000-000000000001", "public, max-age=57600, stale-while-revalidate=86400"],
		["/cards/m15/18", "public, max-age=57600, stale-while-revalidate=86400"],
		["/cards/multiverse/12345", "public, max-age=57600, stale-while-revalidate=86400"],
		["/cards/autocomplete?q=llan", "public, max-age=57600, stale-while-revalidate=86400"],
		["/cards", "public, max-age=57600, stale-while-revalidate=86400"],
	])("%s is Scryfall's 16-hour tier", async (path, expected) => {
		expect((await testDispatch(ctx, path)).headers.get("Cache-Control")).toBe(expected);
	});

	test("named gets the same tier, not Scryfall's 48 hours", async () => {
		// A card object embeds `prices` and this store rebuilds nightly, so 172800 would let a
		// client hold prices from two imports ago with nothing in the response to say so — and
		// `named` returns the same object every other route here does.
		const res = await testDispatch(ctx, "/cards/named?exact=Llanowar%20Elves");
		expect(res.headers.get("Cache-Control")).toBe("public, max-age=57600, stale-while-revalidate=86400");
	});

	test("the tier rides on error responses, as Scryfall's does", async () => {
		// Measured: an empty-query 400 comes back with the route's own max-age, and a `named` miss
		// with the full tier rather than no-store.
		expect((await testDispatch(ctx, "/cards/search")).headers.get("Cache-Control")).toBe(
			"public, max-age=57600, stale-while-revalidate=86400",
		);
		expect((await testDispatch(ctx, "/cards/named?exact=Nope")).headers.get("Cache-Control")).toBe(
			"public, max-age=57600, stale-while-revalidate=86400",
		);
	});

	test("a 500 is no-store, unlike every other status here", async () => {
		// Deterministic-in-the-URL answers are safe to cache for hours; an engine failure is not.
		// Caching it alongside them would pin a transient outage into every edge for 16 hours.
		const engine = new FakeEngine();
		engine.searchError = new Error("wasm trap");
		const res = await testDispatch(makeCtx({ engine }), "/cards/search?q=elf");
		expect(res.status).toBe(500);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
	});

	test("an oversized collection body is refused before it is parsed", async () => {
		// A multi-MB body used to be parsed in the metered isolate before the 75-identifier rule
		// refused it. A valid batch is under 10KB; anything past the cap gets the count sentence.
		const engine = new FakeEngine();
		const huge = JSON.stringify({ identifiers: [{ name: "x".repeat(70_000) }] });
		const declared = await testDispatch(
			makeCtx({
				engine,
				request: new Request("https://sylvan-librarian.com/cards/collection", {
					method: "POST",
					headers: { "content-type": "application/json", "content-length": String(huge.length) },
					body: huge,
				}),
			}),
			"/cards/collection",
			"POST",
		);
		expect(declared.status).toBe(400);
		expect((await json(declared)).details).toContain("no more than 75");
		// Chunked (no content-length): read up to the cap, then refused.
		const chunked = await testDispatch(
			makeCtx({
				engine,
				request: new Request("https://sylvan-librarian.com/cards/collection", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: new ReadableStream({
						start(controller) {
							controller.enqueue(new TextEncoder().encode(huge));
							controller.close();
						},
					}),
				}),
			}),
			"/cards/collection",
			"POST",
		);
		expect(chunked.status).toBe(400);
		expect(engine.lastSearch).toBeNull();
	});

	test("the collection POST is private and must-revalidate, and its REFUSALS are no-cache", async () => {
		// A shared cache keys on the URL, and this route's answer depends entirely on the BODY.
		const ok = await testDispatch(
			postCtx({ identifiers: [{ id: "aaaaaaaa-0000-4000-8000-000000000001" }] }),
			"/cards/collection",
			"POST",
		);
		expect(ok.headers.get("Cache-Control")).toBe("max-age=0, private, must-revalidate");
		// An empty list is a 400 now, and Scryfall answers every collection 400 with `no-cache`
		// rather than the route's own tier (measured 2026-08-16 across all five of its messages).
		const refused = await testDispatch(postCtx({ identifiers: [] }), "/cards/collection", "POST");
		expect(refused.status).toBe(400);
		expect(refused.headers.get("Cache-Control")).toBe("no-cache");
	});

	test("/search keeps its own tier — the two surfaces have no reason to agree", async () => {
		expect((await testDispatch(ctx, "/search?q=elf")).headers.get("Cache-Control")).toBe(
			"public, max-age=90, s-maxage=3600, stale-while-revalidate=86400",
		);
	});
});

describe("POST /cards/collection", () => {
	test("logs one line per batch: its kinds, whether it carried a `?q=`, and the partition calls and rounds it took", async () => {
		const engine = Object.assign(new FakeEngine(), { partitionCalls: 10, collectionRounds: 1 });
		const lines = await loggedLines("collection batch: ", () =>
			testDispatch(
				makeCtx({
					engine,
					request: new Request("https://sylvan-librarian.com/cards/collection?q=is%3Acommander", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ identifiers: [{ name: "Llanowar Elves" }, { name: "Nope" }] }),
					}),
				}),
				"/cards/collection?q=is%3Acommander",
				"POST",
			),
		);
		expect(lines.length).toBe(1);
		expect(lines[0]).toMatch(
			/^collection batch: n=2 id=0 key=0 pair=0 name=2 name\+set=0 q=1 calls=10 rounds=1 found=\d+ repair=- located=- cache=skip:nocache body=[0-9a-f]{16}$/,
		);
		// An engine that counts nothing says so rather than claiming zero.
		const unmetered = await loggedLines("collection batch: ", () =>
			testDispatch(postCtx({ identifiers: [{ name: "Llanowar Elves" }] }), "/cards/collection", "POST"),
		);
		expect(unmetered[0]).toMatch(
			/ q=0 calls=-1 rounds=-1 found=\d+ repair=- located=- cache=skip:nocache body=[0-9a-f]{16}$/,
		);
		// `body=` (Y2): the same request reads the same, and anything that changes the response's
		// bytes changes it — the identifiers, their order, pretty. A `?q=` changes none of the bytes
		// and none of the fingerprint: the line above, sent with one, reads the bare batch's value.
		const sent = [{ name: "Llanowar Elves" }, { name: "Nope" }];
		const key = collectionBodyKey(sent, false);
		expect(collectionBodyKey([{ name: "Llanowar Elves" }, { name: "Nope" }], false)).toBe(key);
		expect(lines[0]).toEndWith(` body=${key}`);
		const others = [
			collectionBodyKey([...sent].reverse(), false),
			collectionBodyKey(sent, true),
			collectionBodyKey([{ name: "Llanowar Elves" }], false),
		];
		expect(new Set([key, ...others]).size).toBe(4);
		// The values a batch without a `q` logged while the route still hashed one (to 2026-10-08,
		// computed on the code before) are the values it logs now, so a day of `body=` reads across
		// the deploy that removed it. The same batch under `?q=is:commander` logged 6a8638dc73750681.
		expect(key).toBe("9f64de805dc77573");
		expect(collectionBodyKey(sent, true)).toBe("a064e013d7db3fe4");
	});

	test("resolves identifiers and reports the ones that matched nothing", async () => {
		const known = "aaaaaaaa-0000-4000-8000-000000000001";
		const body = await json(
			await testDispatch(
				postCtx({ identifiers: [{ id: known }, { id: "bbbbbbbb-0000-4000-8000-000000000009" }] }),
				"/cards/collection",
				"POST",
			),
		);
		expect(body.object).toBe("list");
		expect((body.data as unknown[]).length).toBe(1);
		expect(body.not_found).toEqual([{ id: "bbbbbbbb-0000-4000-8000-000000000009" }]);
	});

	test("{set, collector_number} resolves the ENGLISH printing when a foreign row shares the address", async () => {
		// THE silent-regression trap once foreign rows share set+number (the fixture ja row shares
		// m15/18 with the en row, and sits FIRST in the fake's lookup order): the identifier has no
		// lang field — Scryfall's collection docs define none — so the tree it builds must pin
		// `card_lang == "en"` implicitly. A resolver that dropped that clause answers the ja row.
		const body = await json(
			await testDispatch(
				postCtx({ identifiers: [{ set: "m15", collector_number: "18" }] }),
				"/cards/collection",
				"POST",
			),
		);
		const data = body.data as Record<string, unknown>[];
		expect(data.length).toBe(1);
		expect(data[0]?.lang).toBe("en");
		expect(data[0]?.id).toBe("aaaaaaaa-0000-4000-8000-000000000002");
		expect(body.not_found).toEqual([]);
	});

	test("{set, collector_number} falls through to a foreign-only printing, as Scryfall does", async () => {
		// The other half of the English default: `{set: hoc, collector_number: 95}` is found on
		// api.scryfall.com (the Dwarvish row, measured 2026-09-11), so the pt-only fixture resolves
		// here too — in the same batch as an English address, each answering its own row.
		const body = await json(
			await testDispatch(
				postCtx({
					identifiers: [
						{ set: "grn", collector_number: "212" },
						{ set: "m15", collector_number: "18" },
					],
				}),
				"/cards/collection",
				"POST",
			),
		);
		const data = body.data as Record<string, unknown>[];
		expect(data.map((c) => c.lang)).toEqual(["pt", "en"]);
		expect(body.not_found).toEqual([]);
	});

	test("a `{name}` identifier is an EXACT name lookup, not a containment one", async () => {
		// THE BUG THIS REPLACED. The identifier used to become the filter tree `name="…"`, which is
		// the CONTAINMENT operator, ordered by edhrec and cut to one row: on the real corpus
		// `{"name":"Delver of Secrets"}` answered `Literal Delver of Secrets` (unk/CU06) — a
		// different card, whose name merely CONTAINS the needle. api.scryfall.com answers
		// `Delver of Secrets // Insectile Aberration` (inr/60), and a needle that is nobody's name
		// is not_found rather than whichever card carries it as a substring — measured there with
		// `{"name":"Delver"}`, since a shorter needle is not automatically nobody's name (`Elves`
		// looks like one and is a card, ffdn/9).
		const engine = new FakeEngine();
		const body = await json(
			await testDispatch(
				postCtx({ identifiers: [{ name: "Elves" }, { name: "Llanowar Elves" }] }, engine),
				"/cards/collection",
				"POST",
			),
		);
		const data = body.data as Record<string, unknown>[];
		expect(data.length).toBe(1);
		expect(data[0]?.name).toBe("Llanowar Elves");
		expect(body.not_found).toEqual([{ name: "Elves" }]);
	});

	test("a FACE name resolves the two-faced card and the JOINED name is not_found", async () => {
		// The collection identifier's key rule, which is NOT `/cards/named?exact=`'s. Measured on
		// api.scryfall.com 2026-08-31, one identifier per request: `{"name":"Delver of Secrets"}`
		// and `{"name":"Insectile Aberration"}` both answer the card, and
		// `{"name":"Delver of Secrets // Insectile Aberration"}` is not_found — where
		// `exact=Delver of Secrets // Insectile Aberration` answers it.
		const engine = new FakeEngine();
		engine.collectionNames = ["Delver of Secrets // Insectile Aberration", "Elvish Mystic"];
		const body = await json(
			await testDispatch(
				postCtx(
					{
						identifiers: [
							{ name: "Delver of Secrets" },
							{ name: "Insectile Aberration" },
							{ name: "Delver of Secrets // Insectile Aberration" },
						],
					},
					engine,
				),
				"/cards/collection",
				"POST",
			),
		);
		expect((body.data as unknown[]).length).toBe(2);
		expect(body.not_found).toEqual([{ name: "Delver of Secrets // Insectile Aberration" }]);
	});

	test("a `{name}` identifier is trimmed, folded and collated before it is looked up", async () => {
		// Scryfall resolves `{"name":"  Lightning Bolt  "}`, `{"name":"DELVER OF SECRETS"}`,
		// `{"name":"limduls vault"}` and `{"name":"delverofsecrets"}` (measured 2026-08-31), so the
		// route trims and lowercases and the engine collates. The needle the engine SEES is what
		// this pins; the collating itself is the engine's test.
		const engine = new FakeEngine();
		await testDispatch(postCtx({ identifiers: [{ name: "  LLANOWAR Elves\n" }] }, engine), "/cards/collection", "POST");
		expect(engine.collectionNameBatches[0]).toEqual([{ folded: "llanowar elves", setCode: "" }]);
	});

	test("every `{name}` identifier in a batch goes over in ONE engine call", async () => {
		// 75 identifiers is the documented cap, and one round trip each would be 75 — the reason
		// the engine surface takes a batch at all.
		const engine = new FakeEngine();
		const identifiers = [{ name: "Llanowar Elves" }, { name: "Elvish Mystic" }, { name: "Llanowar Elves" }];
		const body = await json(await testDispatch(postCtx({ identifiers }, engine), "/cards/collection", "POST"));
		expect(engine.collectionNameBatches.length).toBe(1);
		expect(engine.collectionNameBatches[0]?.length).toBe(3);
		expect((body.data as unknown[]).length).toBe(3);
	});

	test("a `{name, set}` identifier carries its set to the engine", async () => {
		// `{"name":"Delver of Secrets","set":"mid"}` answers mid/47 on api.scryfall.com and
		// `{"name":"Delver of Secrets","set":"unk"}` is not_found — the set is a filter on the
		// lookup, not a hint.
		const engine = new FakeEngine();
		await testDispatch(
			postCtx({ identifiers: [{ name: "Llanowar Elves", set: "m19" }] }, engine),
			"/cards/collection",
			"POST",
		);
		expect(engine.collectionNameBatches[0]).toEqual([{ folded: "llanowar elves", setCode: "m19" }]);
	});

	// ── `?q=` is not this route's: Scryfall ignores it, and so does this ─────────────────────
	//
	// Measured on api.scryfall.com 2026-10-08. One body — `{name: Lightning Bolt}`, `{name: Clive,
	// Ifrit's Dominant}`, `{set: khm, collector_number: 114}` — sent bare and with each query string
	// below: every compact answer was the same 21,301 bytes (one SHA-256), `not_found` empty, no
	// `warnings` key; `?pretty=true` and `?pretty=true&q=e:lea` the same 26,656. This port read
	// `?q=` as a batch-wide scope from 412ca17b until then (a filter over each name's printings
	// and the `prefer:` picking among them); these pin that it reads nothing from it now.

	/** The query strings measured, the parameters Scryfall reads elsewhere among them. */
	const IGNORED_QUERIES = [
		"?q=e%3Alea",
		"?q=-is%3Adatestamped+prefer%3Aatypical",
		"?q=zzzz%3Abad",
		"?q=",
		"?q=%28t%3Agoblin",
		"?q=prefer%3Aoldest+unique%3Aprints+order%3Aset",
		"?foo=bar&include_extras=true&unique=prints&order=released",
		"?format=text",
		"?format=csv&q=e%3Alea",
	];
	const MIXED = {
		identifiers: [
			{ name: "Llanowar Elves" },
			{ name: "Elvish Mystic", set: "m19" },
			{ id: "aaaaaaaa-0000-4000-8000-000000000001" },
			{ name: "No Such Card" },
		],
	};
	/** A parser every entry point of which throws: a route that reaches it fails the test. */
	const noParser = () => {
		const reached = () => {
			throw new Error("/cards/collection parsed a query");
		};
		setParserForTests({
			parseScryfallQuery: reached,
			parseWithDirectives: reached,
			isParseError: () => false,
			queryBudgetMessage: () => null,
		});
	};

	test("a `?q=` changes nothing: the same bytes, status and headers as the batch without it", async () => {
		noParser();
		try {
			const bare = await testDispatch(postCtx(MIXED), "/cards/collection", "POST");
			const bareText = await bare.text();
			expect(bare.status).toBe(200);
			expect(Object.keys(JSON.parse(bareText))).toEqual(["object", "not_found", "data"]);
			expect((JSON.parse(bareText) as { not_found: unknown[] }).not_found).toEqual([{ name: "No Such Card" }]);
			for (const query of IGNORED_QUERIES) {
				const res = await testDispatch(postCtx(MIXED), `/cards/collection${query}`, "POST");
				expect({ query, status: res.status, body: await res.text() }).toEqual({
					query,
					status: 200,
					body: bareText,
				});
				expect(res.headers.get("Cache-Control")).toBe(bare.headers.get("Cache-Control"));
				expect(res.headers.get("content-type")).toBe(bare.headers.get("content-type"));
			}
			// `pretty` is the one parameter read, and a `q` beside it changes nothing either.
			const pretty = await (await testDispatch(postCtx(MIXED), "/cards/collection?pretty=true", "POST")).text();
			expect(pretty).not.toBe(bareText);
			expect(JSON.parse(pretty)).toEqual(JSON.parse(bareText));
			const both = await testDispatch(postCtx(MIXED), "/cards/collection?pretty=true&q=e%3Alea", "POST");
			expect(await both.text()).toBe(pretty);
		} finally {
			setParserForTests(null);
		}
	});

	test("a `?q=` reaches the engine as nothing: the same batch, and no argument beside it", async () => {
		const sent = async (query: string) => {
			const engine = new FakeEngine();
			await testDispatch(postCtx(MIXED, engine), `/cards/collection${query}`, "POST");
			return { names: engine.collectionNameBatches, extra: engine.collectionExtraArgs, search: engine.lastSearch };
		};
		const bare = await sent("");
		expect(bare.names).toEqual([
			[
				{ folded: "llanowar elves", setCode: "" },
				{ folded: "elvish mystic", setCode: "m19" },
				{ folded: "no such card", setCode: "" },
			],
		]);
		// One call, handed the batch and the base URL and nothing else.
		expect(bare.extra).toEqual([[]]);
		for (const query of IGNORED_QUERIES) expect({ query, ...(await sent(query)) }).toEqual({ query, ...bare });
	});

	test("a `?q=` is no refusal and no warning — not unparseable, not all-ignored, not page-shaping", async () => {
		// Each of these was this port's own answer under the scope: a 400 "unclosed parentheses", a
		// 400 "all of your terms were ignored", and a 200 carrying `warnings`. Scryfall's is the
		// plain 200 for all three.
		for (const query of ["?q=%28t%3Agoblin", "?q=zzzz%3Abad", "?q=prefer%3Aatypical+unique%3Aprints"]) {
			const res = await testDispatch(
				postCtx({ identifiers: [{ name: "Llanowar Elves" }] }),
				`/cards/collection${query}`,
				"POST",
			);
			const body = await json(res);
			expect({ query, status: res.status, object: body.object }).toEqual({ query, status: 200, object: "list" });
			expect("warnings" in body).toBe(false);
			expect((body.data as unknown[]).length).toBe(1);
		}
	});

	test("Scryfall's own 400s are unmoved by a `?q=`", async () => {
		for (const identifiers of [[], {}, ["Lightning Bolt"], [{ id: "not-a-uuid" }]]) {
			const bare = await testDispatch(postCtx({ identifiers }), "/cards/collection", "POST");
			const withQuery = await testDispatch(postCtx({ identifiers }), "/cards/collection?q=%28t%3Agoblin", "POST");
			expect(bare.status).toBe(400);
			expect({ status: withQuery.status, body: await withQuery.text() }).toEqual({
				status: 400,
				body: await bare.text(),
			});
		}
	});

	test("two identifiers naming one card answer TWICE — `data` is one entry per identifier", async () => {
		// The opposite of what this port used to do. Measured 2026-08-16: three identical `{id}`
		// identifiers return three card objects and 75 identical `{name}` identifiers return 75, so
		// `data` answers the list that was sent rather than the set of cards it names. Deduplicating
		// broke the one thing the route is for — a deck list with four copies of a card got three
		// fewer objects back than it had rows to fill, with nothing saying so.
		const known = "aaaaaaaa-0000-4000-8000-000000000001";
		const body = await json(
			await testDispatch(postCtx({ identifiers: [{ id: known }, { id: known }] }), "/cards/collection", "POST"),
		);
		expect((body.data as unknown[]).length).toBe(2);
	});

	test("the envelope is {object, not_found, data} — no has_more", async () => {
		// Scryfall does not paginate this List and does not send `has_more` on it (measured
		// 2026-08-16). The port used to reuse the search envelope, which always writes the key;
		// `collectionList` is the variant that does not. Key ORDER is asserted too, because the
		// envelope has one definition and a reordering there would reach both surfaces.
		const known = "aaaaaaaa-0000-4000-8000-000000000001";
		const res = await testDispatch(postCtx({ identifiers: [{ id: known }] }), "/cards/collection", "POST");
		const body = await json(res);
		expect(Object.keys(body)).toEqual(["object", "not_found", "data"]);
		expect("has_more" in body).toBe(false);
	});

	test("an EMPTY identifiers list is a 400, not an empty List", async () => {
		// Scryfall's bound is "at least 1 and no more than 75", and it means the lower half too
		// (measured 2026-08-16): `{"identifiers": []}` is a `400 bad_request` carrying the same
		// sentence a 76-long list gets. This port answered `200 {"data": []}`, which told the client
		// its (empty) question had an (empty) answer.
		const res = await testDispatch(postCtx({ identifiers: [] }), "/cards/collection", "POST");
		expect(res.status).toBe(400);
		const body = await json(res);
		expect(body.code).toBe("bad_request");
		expect(body.details).toBe("The `identifiers` list must have at least 1 and no more than 75 references.");
	});

	test("a non-object entry earns the COUNT sentence, not an identifier complaint", async () => {
		// `[null]` and `["Lightning Bolt"]` both measured: Scryfall validates the list's shape before
		// any identifier's, so a bare string in the list reads as "this is not a list of references".
		for (const entry of [null, "Lightning Bolt", ["nested"]]) {
			const res = await testDispatch(postCtx({ identifiers: [entry] }), "/cards/collection", "POST");
			expect(res.status).toBe(400);
			expect((await json(res)).details).toBe(
				"The `identifiers` list must have at least 1 and no more than 75 references.",
			);
		}
	});

	test("an identifier whose keys name no lookup is `Invalid identifier schema`", async () => {
		// Every string here is measured, including the tail: it lists the RECOGNIZED keys the
		// identifier does carry, so a half-built `{set}` says "set" and a wholly wrong `{arena_id}`
		// says nothing. `arena_id` is the case worth having — it is a real key on a card object and
		// simply not a collection identifier, so a client reaching for it used to be told the card
		// does not exist.
		const cases: [unknown, string][] = [
			[{ arena_id: 67330 }, ""],
			[{}, ""],
			[{ nonsense: "x" }, ""],
			[{ set: "khm" }, "set"],
			[{ set: "khm", lang: "ja" }, "set"],
			[{ set: "khm", zzz: 1 }, "set"],
			[{ collector_number: "1" }, "collector_number"],
			[{ collector_number: "1", lang: "en" }, "collector_number"],
		];
		for (const [ident, tail] of cases) {
			const res = await testDispatch(postCtx({ identifiers: [ident] }), "/cards/collection", "POST");
			expect(res.status).toBe(400);
			const body = await json(res);
			expect(body.code).toBe("bad_request");
			expect(body.details).toBe(`Invalid identifier schema: ${tail}`);
		}
	});

	test("a complete schema resolves whatever else rides with it, in any key order", async () => {
		// `lang` is accepted and IGNORED — measured on `{set: khm, collector_number: 40, lang: ja}`,
		// which returns the English card. An unrecognized key beside a valid schema is ignored too.
		for (const ident of [
			{ id: "aaaaaaaa-0000-4000-8000-000000000001" },
			{ id: "aaaaaaaa-0000-4000-8000-000000000001", zzz: 1 },
			{ name: "Llanowar Elves", collector_number: "999" },
			{ collector_number: "314", set: "m19" },
			{ set: "m19", collector_number: "314", lang: "ja" },
		]) {
			const res = await testDispatch(postCtx({ identifiers: [ident] }), "/cards/collection", "POST");
			expect(res.status).toBe(200);
		}
	});

	test("a non-integer `mtgo_id` or `multiverse_id` is its own 400", async () => {
		for (const key of ["mtgo_id", "multiverse_id"]) {
			const res = await testDispatch(postCtx({ identifiers: [{ [key]: "abc" }] }), "/cards/collection", "POST");
			expect(res.status).toBe(400);
			expect((await json(res)).details).toBe(`A \`${key}\` identifier must be an integer: abc`);
		}
	});

	test("collection_uuid_rule_is_v4_shape_not_the_zero_value", async () => {
		// The rule measured against api.scryfall.com on 2026-08-16 (see COLLECTION_UUID_RE): a
		// malformed identifier UUID is a 400 for the whole request, and the boundary is RFC 4122
		// VERSION 4 SHAPE — not the all-zero VALUE, and not "unknown card".
		const cases: { id: string; status: number; why: string }[] = [
			// Rejected: every non-4 version nibble, and every variant nibble outside [89ab].
			{ id: "00000000-0000-0000-0000-000000000000", status: 400, why: "nil uuid: version 0" },
			{ id: "00000000-0000-0000-0000-000000000001", status: 400, why: "not the zero VALUE: version 0" },
			{ id: "10000000-0000-0000-0000-000000000000", status: 400, why: "version 0" },
			{ id: "3f2c8e5d-91b7-1a6e-bd12-4f5a9c7e8b01", status: 400, why: "version 1" },
			{ id: "3f2c8e5d-91b7-7a6e-bd12-4f5a9c7e8b01", status: 400, why: "version 7" },
			{ id: "3f2c8e5d-91b7-4a6e-cd12-4f5a9c7e8b01", status: 400, why: "variant c" },
			{ id: "3f2c8e5d-91b7-4a6e-0d12-4f5a9c7e8b01", status: 400, why: "variant 0" },
			{ id: "not-a-uuid", status: 400, why: "not a uuid at all" },
			{ id: "", status: 400, why: "empty string" },
			{ id: "7673784edb4b43a18d551bb9fc1e284f", status: 400, why: "no dashes" },
			// Accepted, and therefore answered in not_found rather than 400: the ZERO value wearing
			// v4's nibbles, and an ordinary unknown v4. This pair is the whole point of the case.
			{ id: "00000000-0000-4000-8000-000000000000", status: 200, why: "zero value, v4 shape" },
			{ id: "3f2c8e5d-91b7-4a6e-9d12-4f5a9c7e8b01", status: 200, why: "valid, unknown: variant 9" },
			{ id: "3f2c8e5d-91b7-4a6e-bd12-4f5a9c7e8b01", status: 200, why: "valid, unknown: variant b" },
		];
		for (const { id, status, why } of cases) {
			const res = await testDispatch(postCtx({ identifiers: [{ id }] }), "/cards/collection", "POST");
			expect(`${why}: ${res.status}`).toBe(`${why}: ${status}`);
			const body = await json(res);
			if (status === 400) {
				expect(body.code).toBe("bad_request");
				expect(body.object).toBe("error");
			} else {
				expect(body.not_found).toEqual([{ id }]);
				expect(body.data).toEqual([]);
			}
		}
	});

	test("a malformed UUID reports the offending key and value, truncated as Scryfall truncates it", async () => {
		const res = await testDispatch(
			postCtx({ identifiers: [{ id: "00000000-0000-0000-0000-000000000000" }] }),
			"/cards/collection",
			"POST",
		);
		// 30 characters then U+2026 — measured, and a short value is echoed whole.
		expect((await json(res)).details).toBe("An `id` identifier must be a valid UUID: 00000000-0000-0000-0000-000000…");
		const short = await json(
			await testDispatch(postCtx({ identifiers: [{ oracle_id: "not-a-uuid" }] }), "/cards/collection", "POST"),
		);
		expect(short.details).toBe("An `oracle_id` identifier must be a valid UUID: not-a-uuid");
	});

	test("one malformed identifier 400s the whole batch, wherever it sits", async () => {
		const known = { id: "aaaaaaaa-0000-4000-8000-000000000001" };
		const bad = { id: "00000000-0000-0000-0000-000000000000" };
		for (const identifiers of [
			[known, bad],
			[bad, known],
		]) {
			const res = await testDispatch(postCtx({ identifiers }), "/cards/collection", "POST");
			expect(res.status).toBe(400);
			// The FIRST malformed identifier is the one reported, not the first identifier.
			expect((await json(res)).details).toContain("00000000-0000-0000-0000-000000");
		}
	});

	test("non-UUID identifier kinds are untouched by the UUID rule", async () => {
		// `{set, collector_number}` with nonsense is a MISS, not a bad request (measured: Scryfall
		// answers 200 with it in not_found). Only the three UUID-typed keys are shape-checked.
		const body = await json(
			await testDispatch(
				postCtx({ identifiers: [{ set: "khm", collector_number: "zzz" }, { name: "Definitely Not A Real Card" }] }),
				"/cards/collection",
				"POST",
			),
		);
		expect(body.object).toBe("list");
		expect((body.not_found as unknown[]).length).toBe(2);
	});

	test("past the cap is Scryfall's 400, not a truncated answer and not a 422", async () => {
		// The cap check runs BEFORE identifier validation — these 76 carry `{id: "x"}`, which is not
		// a valid UUID, and the count sentence still wins.
		const identifiers = Array.from({ length: 76 }, () => ({ id: "x" }));
		const res = await testDispatch(postCtx({ identifiers }), "/cards/collection", "POST");
		expect(res.status).toBe(400);
		const body = await json(res);
		expect(body.code).toBe("bad_request");
		expect(body.details).toBe("The `identifiers` list must have at least 1 and no more than 75 references.");
	});

	test("a missing and a non-array `identifiers` get DIFFERENT 400s", async () => {
		// Measured 2026-08-16: an absent list reads as an empty one and gets the count sentence,
		// while a present-but-not-a-list one gets its own. This port sent the same `422
		// validation_error` with wording of its own to both.
		const missing = await testDispatch(postCtx({ nope: true }), "/cards/collection", "POST");
		expect(missing.status).toBe(400);
		expect((await json(missing)).details).toBe(
			"The `identifiers` list must have at least 1 and no more than 75 references.",
		);
		const notArray = await testDispatch(postCtx({ identifiers: {} }), "/cards/collection", "POST");
		expect(notArray.status).toBe(400);
		expect((await json(notArray)).details).toBe("The `identifiers` list must be a JSON array.");
	});

	test("GET is not allowed, and says so the way Scryfall says it", async () => {
		// api.scryfall.com answers 404 here, not 405, and sends no `Allow` — measured 2026-08-16.
		const res = await testDispatch(ctx, "/cards/collection");
		expect(res.status).toBe(404);
		expect(res.headers.get("Allow")).toBeNull();
		expect((await json(res)).code).toBe("not_found");
	});
});

describe("POST /cards/collection: a repeated batch is answered from the colo's cache (x58)", () => {
	const g = globalThis as { caches?: unknown };
	/** The build the requests are pinned to, and the one it replaced. */
	const BUILD = "1791026526";
	const PREVIOUS = "1790975087";
	const KNOWN = "aaaaaaaa-0000-4000-8000-000000000001";
	const UNKNOWN = "bbbbbbbb-0000-4000-8000-000000000009";
	/** Found and missed, by name and by id, with a duplicate: every part of the List is in play. */
	const DECK = [
		{ name: "Llanowar Elves" },
		{ name: "Nope" },
		{ id: KNOWN },
		{ name: "Llanowar Elves" },
		{ id: UNKNOWN },
	];

	afterEach(() => {
		delete g.caches;
		setCollectionCodeVersionForTests(null);
	});

	/** A `caches.default` that keeps bodies as BYTES and can be made to throw on a read or a write. */
	function installColoCache() {
		const entries = new Map<string, Uint8Array>();
		const lifetimes = new Map<string, string | null>();
		const state = { reads: 0, failRead: false, failWrite: false };
		Object.assign(globalThis, {
			caches: {
				default: {
					match: async (key: string) => {
						state.reads++;
						if (state.failRead) throw new Error("cache read down");
						const body = entries.get(key);
						return body === undefined ? undefined : new Response(body);
					},
					put: async (key: string, res: Response) => {
						if (state.failWrite) throw new Error("cache write down");
						lifetimes.set(key, res.headers.get("Cache-Control"));
						entries.set(key, new Uint8Array(await res.arrayBuffer()));
					},
				},
			},
		});
		return { entries, lifetimes, state };
	}

	/**
	 * An engine that says which build it is pinned to, what wrote its answer (by default that build
	 * and `commit-a`; null for an engine that does not say), and counts the batches it is asked.
	 */
	function countingEngine(
		storeBuild: string | undefined = BUILD,
		wrote: { builds?: string[]; commits?: string[] } | null = {},
	) {
		const engine = Object.assign(new FakeEngine(), {
			storeBuild,
			partitionCalls: 10,
			collectionRounds: 1,
			asked: 0,
			...(wrote === null
				? {}
				: {
						collectionBuilds: new Set(wrote.builds ?? [storeBuild ?? ""]),
						collectionCommits: new Set(wrote.commits ?? ["commit-a"]),
					}),
		});
		const real = engine.scryfallCollectionBatch.bind(engine);
		engine.scryfallCollectionBatch = (...args) => {
			engine.asked++;
			return real(...args);
		};
		return engine;
	}

	/** One POST: its response, its body's bytes, its log line, and how many puts it deferred. */
	async function post(
		engine: Engine,
		identifiers: unknown,
		{ url = "/cards/collection", host, raw }: { url?: string; host?: string; raw?: string } = {},
	) {
		const deferred: Promise<unknown>[] = [];
		const ctx: RouteContext = {
			...makeCtx({
				engine,
				requestHost: host,
				request: new Request(`https://sylvan-librarian.com${url}`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: raw ?? JSON.stringify({ identifiers }),
				}),
			}),
			waitUntil: (p) => {
				deferred.push(p);
			},
		};
		let res = new Response();
		const lines = await loggedLines("collection batch: ", async () => {
			res = await testDispatch(ctx, url, "POST");
		});
		const bytes = new Uint8Array(await res.arrayBuffer());
		await Promise.all(deferred);
		return { res, bytes, line: lines[0] ?? "", lines: lines.length, deferred: deferred.length };
	}

	test("the second identical batch is the first one's bytes, asks no partition, and logs calls=0", async () => {
		// What the answer is with no cache at all: the bytes both of the others must equal.
		setCollectionCodeVersionForTests("commit-a");
		const plain = await post(countingEngine(), DECK);
		expect(plain.line).toContain(" cache=skip:nocache ");

		const cache = installColoCache();
		const engine = countingEngine();
		const first = await post(engine, DECK);
		expect(first.line).toMatch(/ calls=10 rounds=1 found=3 repair=- located=- cache=miss body=[0-9a-f]{16}$/);
		expect(first.deferred).toBe(1);
		expect(cache.entries.size).toBe(1);
		expect([...cache.lifetimes.values()]).toEqual([`public, max-age=${COLLECTION_EDGE_TTL_S}`]);

		const second = await post(engine, DECK);
		expect(engine.asked).toBe(1);
		expect(second.lines).toBe(1);
		expect(second.line).toMatch(
			/^collection batch: n=5 id=2 key=0 pair=0 name=3 name\+set=0 q=0 calls=0 rounds=0 found=3 repair=- located=- cache=hit body=[0-9a-f]{16}$/,
		);
		expect(second.line.slice(-16)).toBe(first.line.slice(-16));
		expect(second.deferred).toBe(0);

		// Byte for byte, and the same answer the route gives with no cache.
		expect(second.bytes).toEqual(first.bytes);
		expect(first.bytes).toEqual(plain.bytes);
		const body = JSON.parse(new TextDecoder().decode(second.bytes)) as Record<string, unknown>;
		expect((body.data as { id: string }[]).map((c) => c.id)).toEqual([KNOWN, KNOWN, KNOWN]);
		expect(body.not_found).toEqual([{ name: "Nope" }, { id: UNKNOWN }]);

		// The client's headers are a POST's, on a hit as on a miss: the kept copy's lifetime is its own.
		for (const { res } of [first, second]) {
			expect(res.status).toBe(200);
			expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
			expect(res.headers.get("Cache-Control")).toBe("max-age=0, private, must-revalidate");
		}
	});

	test("`pretty` comes back from the cache as it was written, and a `?q=` is the same entry as none", async () => {
		setCollectionCodeVersionForTests("commit-a");
		const cache = installColoCache();
		const engine = countingEngine();
		const first = await post(engine, DECK, { url: "/cards/collection?pretty=true" });
		const second = await post(engine, DECK, { url: "/cards/collection?q=unique%3Aprints&pretty=true" });
		expect(first.line).toContain(" q=0 ");
		expect(first.line).toContain(" cache=miss ");
		// The ignored `q` is counted on the line and decides nothing: the pretty entry answers it.
		expect(second.line).toContain(" q=1 ");
		expect(second.line).toContain(" cache=hit ");
		expect(engine.asked).toBe(1);
		expect(cache.entries.size).toBe(1);
		expect(second.bytes).toEqual(first.bytes);
		const text = new TextDecoder().decode(second.bytes);
		expect(text).toContain("\n  ");
		expect("warnings" in (JSON.parse(text) as object)).toBe(false);
		// The same line otherwise: one fingerprint for both.
		expect(/ body=([0-9a-f]{16})$/.exec(second.line)?.[1]).toBe(/ body=([0-9a-f]{16})$/.exec(first.line)?.[1]);

		// Compact, both ways round: sent with a `q` first, the bare batch is the hit.
		const scoped = await post(engine, DECK, { url: "/cards/collection?q=is%3Acommander+prefer%3Aoldest" });
		const bare = await post(engine, DECK);
		expect(scoped.line).toContain(" cache=miss ");
		expect(bare.line).toContain(" cache=hit ");
		expect(bare.bytes).toEqual(scoped.bytes);
		expect(engine.asked).toBe(2);
		expect(cache.entries.size).toBe(2);
	});

	test("order, pretty, host, store build and code version each read their own entry", async () => {
		setCollectionCodeVersionForTests("commit-a");
		const cache = installColoCache();
		const engine = countingEngine();
		expect((await post(engine, DECK)).line).toContain(" cache=miss ");

		const others: [string, () => ReturnType<typeof post>][] = [
			["order", () => post(engine, [...DECK].reverse())],
			["pretty", () => post(engine, DECK, { url: "/cards/collection?pretty=true" })],
			["host", () => post(engine, DECK, { host: "sylvan.mtgseeker.com" })],
			["store build", () => post(countingEngine(String(Number(BUILD) + 60)), DECK)],
			[
				"code version",
				() => {
					setCollectionCodeVersionForTests("commit-b");
					return post(countingEngine(BUILD, { commits: ["commit-b"] }), DECK);
				},
			],
		];
		for (const [what, send] of others) {
			const before = cache.entries.size;
			const answer = await send();
			expect(`${what}:${/ cache=(\w+) /.exec(answer.line)?.[1]}`).toBe(`${what}:miss`);
			expect(cache.entries.size).toBe(before + 1);
		}
		// A host's entry holds that host's URIs, which is why the host is in the key.
		setCollectionCodeVersionForTests("commit-a");
		const hosted = await post(engine, DECK, { host: "sylvan.mtgseeker.com" });
		expect(hosted.line).toContain(" cache=hit ");
		expect(new TextDecoder().decode(hosted.bytes)).toContain("https://sylvan.mtgseeker.com/");
		expect(new TextDecoder().decode((await post(engine, DECK)).bytes)).not.toContain("sylvan.mtgseeker.com");

		// And every one of them is still there to be hit, the first included.
		const asked = engine.asked;
		expect((await post(engine, DECK)).line).toContain(" cache=hit ");
		expect((await post(engine, [...DECK].reverse())).line).toContain(" cache=hit ");
		expect(engine.asked).toBe(asked);
	});

	test("the key is a SHA-256 of the whole request, and equal requests share it", async () => {
		setCollectionCodeVersionForTests("commit-a");
		installColoCache();
		const base = "https://sylvan-librarian.com";
		const text = JSON.stringify(DECK);
		const url = async (over: Partial<{ ids: unknown[]; pretty: boolean; base: string; build: string }> = {}) =>
			(
				await collectionCacheUrl(
					over.ids ?? DECK,
					over.ids ? JSON.stringify(over.ids) : text,
					over.pretty ?? false,
					over.base ?? base,
					over.build ?? BUILD,
				)
			).url;
		const key = await url();
		expect(key).toMatch(/^https:\/\/edge-cache\.sylvan-librarian\.internal\/collection%3A[0-9a-f]{64}$/);
		expect(await url()).toBe(key);
		const others = await Promise.all([
			url({ ids: [...DECK].reverse() }),
			url({ ids: DECK.slice(0, 4) }),
			url({ pretty: true }),
			url({ base: "http://sylvan-librarian.com" }),
			url({ base: "https://sylvan.mtgseeker.com" }),
			url({ build: String(Number(BUILD) + 1) }),
			// A field's text cannot be moved into its neighbour: the build is not the base URL's head.
			url({ base: `x","${base}`, build: `${BUILD}","x` }),
		]);
		setCollectionCodeVersionForTests("commit-b");
		others.push(await url());
		expect(new Set([key, ...others]).size).toBe(others.length + 1);
	});

	test("a cache read or write that throws is a warning and the live answer", async () => {
		setCollectionCodeVersionForTests("commit-a");
		const plain = await post(countingEngine(), DECK);
		const cache = installColoCache();
		const warned: string[] = [];
		const spy = spyOn(console, "warn").mockImplementation((line: unknown) => {
			warned.push(String(line));
		});
		try {
			const engine = countingEngine();
			cache.state.failWrite = true;
			const unkept = await post(engine, DECK);
			expect(unkept.res.status).toBe(200);
			expect(unkept.bytes).toEqual(plain.bytes);
			expect(cache.entries.size).toBe(0);
			expect(warned.some((w) => w.includes("edge cache write of") && w.includes("cache write down"))).toBe(true);

			cache.state.failWrite = false;
			await post(engine, DECK);
			expect(cache.entries.size).toBe(1);
			cache.state.failRead = true;
			const unread = await post(engine, DECK);
			expect(unread.res.status).toBe(200);
			expect(unread.bytes).toEqual(plain.bytes);
			expect(unread.line).toContain(" calls=10 rounds=1 ");
			expect(unread.line).toContain(" cache=miss ");
			expect(engine.asked).toBe(3);
			expect(warned.some((w) => w.includes("edge cache read of") && w.includes("cache read down"))).toBe(true);
		} finally {
			spy.mockRestore();
		}
	});

	test("a kept entry that is not a framed body is a miss, not an answer", async () => {
		setCollectionCodeVersionForTests("commit-a");
		const cache = installColoCache();
		const engine = countingEngine();
		const first = await post(engine, DECK);
		const [key] = [...cache.entries.keys()];
		cache.entries.set(key as string, new Uint8Array([3]));
		const again = await post(engine, DECK);
		expect(again.line).toContain(" cache=miss ");
		expect(again.bytes).toEqual(first.bytes);
		expect(engine.asked).toBe(2);
	});

	test("a refused batch is Scryfall's 400 before any lookup, and only a 200 is kept", async () => {
		setCollectionCodeVersionForTests("commit-a");
		const cache = installColoCache();
		const engine = countingEngine();
		// Kept first, so a 400 that looked the request up would have something to find.
		await post(engine, DECK);
		const reads = cache.state.reads;

		const malformed = await post(engine, [...DECK, { id: "not-a-uuid" }]);
		expect(malformed.res.status).toBe(400);
		expect(malformed.res.headers.get("Cache-Control")).toBe("no-cache");
		const empty = await post(engine, []);
		expect(empty.res.status).toBe(400);
		// A `?q=` beside a malformed batch changes nothing about the refusal (it is not read at all).
		const queried = await post(engine, [...DECK, { id: "not-a-uuid" }], { url: "/cards/collection?q=%28t%3Agoblin" });
		expect(queried.res.status).toBe(400);
		expect(queried.bytes).toEqual(malformed.bytes);
		expect(cache.state.reads).toBe(reads);
		expect(cache.entries.size).toBe(1);
		expect(engine.asked).toBe(1);

		// An engine that fails answers 500 and leaves nothing behind for the next request to read.
		const failing = countingEngine();
		failing.scryfallCollectionBatch = async () => {
			throw new Error("partition down");
		};
		const errors = spyOn(console, "error").mockImplementation(() => {});
		try {
			const failed = await post(failing, [{ name: "Elvish Mystic" }]);
			expect(failed.res.status).toBe(500);
			expect(failed.lines).toBe(0);
		} finally {
			errors.mockRestore();
		}
		expect(cache.entries.size).toBe(1);
	});

	test("what is never looked up, and the reason the line gives for each", async () => {
		const cache = installColoCache();
		const skipped = async (reason: string, engine: FakeEngine, identifiers: unknown = DECK, raw?: string) => {
			const answer = await post(engine, identifiers, { raw });
			expect(answer.res.status).toBe(200);
			expect(answer.line).toContain(` cache=skip:${reason} body=`);
			expect(answer.deferred).toBe(0);
		};
		setCollectionCodeVersionForTests("commit-a");
		await skipped("nobuild", countingEngine(""));
		await skipped("nobuild", new FakeEngine());
		// A number past the double range parses to Infinity and serialises as `null`: this request
		// and `{"name": null}` would read the same, so neither a lookup nor an entry is made for it.
		await skipped("number", countingEngine(), undefined, '{"identifiers":[{"name":1e999}]}');
		setCollectionCodeVersionForTests("unknown");
		await skipped("nocommit", countingEngine());
		expect(cache.state.reads).toBe(0);
		expect(cache.entries.size).toBe(0);
		setCollectionCodeVersionForTests("commit-a");
		delete g.caches;
		await skipped("nocache", countingEngine());

		// A literal `null` is not a non-finite number: that request is cached like any other.
		installColoCache();
		const nulls = [{ name: "Llanowar Elves", set: null }];
		const keyed = await collectionCacheUrl(nulls, JSON.stringify(nulls), false, "https://h", BUILD);
		expect(keyed.skip).toBeNull();
		expect(keyed.url).not.toBeNull();
	});

	test("an answer is kept only when every partition wrote it from the pinned build with this code", async () => {
		setCollectionCodeVersionForTests("commit-a");
		const plain = await post(countingEngine(), DECK);
		const cache = installColoCache();
		const cases: [string, { builds?: string[]; commits?: string[] } | null][] = [
			// A publish in progress: the manifest names the new build, one object still serves the old.
			["build", { builds: [BUILD, PREVIOUS] }],
			["build", { builds: [PREVIOUS] }],
			// A deploy in progress: one object still runs the previous commit.
			["code", { commits: ["commit-a", "commit-0"] }],
			// An object on the code before x58 says nothing; so does an engine that never collects it.
			["unsaid", { builds: [BUILD, ""], commits: ["commit-a", ""] }],
			["unsaid", null],
		];
		for (const [reason, wrote] of cases) {
			const engine = countingEngine(BUILD, wrote);
			for (const attempt of [1, 2]) {
				const answer = await post(engine, DECK);
				// The response is the one the route gives anyway; only the keeping differs.
				expect(answer.res.status).toBe(200);
				expect(answer.bytes).toEqual(plain.bytes);
				expect(answer.line).toMatch(new RegExp(` calls=10 rounds=1 found=3 .* cache=skip:${reason} body=`));
				expect(answer.deferred).toBe(0);
				expect(engine.asked).toBe(attempt);
			}
		}
		// Every one of them was looked up — the key is this isolate's — and none left an entry.
		expect(cache.state.reads).toBe(cases.length * 2);
		expect(cache.entries.size).toBe(0);

		// Once the objects have swapped, the same request is kept, and then answered from the copy.
		const settled = countingEngine();
		expect((await post(settled, DECK)).line).toContain(" cache=miss ");
		expect(cache.entries.size).toBe(1);
		const hit = await post(settled, DECK);
		expect(hit.line).toContain(" cache=hit ");
		expect(hit.bytes).toEqual(plain.bytes);
		expect(settled.asked).toBe(1);

		expect(collectionUnpinned(countingEngine(), BUILD)).toBeNull();
		expect(collectionUnpinned(countingEngine(), PREVIOUS)).toBe("build");
		expect(collectionUnpinned({}, BUILD)).toBe("unsaid");
		// An answer no partition vouched for is not kept either.
		expect(collectionUnpinned({ collectionBuilds: new Set(), collectionCommits: new Set() }, BUILD)).toBe("unsaid");
	});

	test("through the real partitioned engine: one partition answering from the previous build keeps nothing", async () => {
		// The route's verdict is read off PartitionedEngine itself here, not a stand-in for it: two
		// partitions, each reply carrying what wrote it, as RemoteEngine hands it over.
		setCollectionCodeVersionForTests("commit-a");
		const cache = installColoCache();
		const manifest = {
			store_key: `card-store-v1-${BUILD}.store`,
			built_at: BUILD,
			card_count: 2,
			printing_count: 2,
			upstream_commit: "abc",
			format_version: 1,
			store_bytes: 1000,
			chunk_count: 2,
			partition_count: 2,
			partition_hash: "fnv1a64/oracle_id/v1",
			partitions: [0, 1].map((k) => ({
				store_key: `card-store-v1-${BUILD}-p${k}.store`,
				store_bytes: 500,
				chunk_count: 1,
				card_count: 1,
				printing_count: 1,
			})),
		} as StoreManifest;
		const card = (name: string) => new TextEncoder().encode(JSON.stringify({ object: "card", name }));
		const pinned: CollectionSource = { build: BUILD, commit: "commit-a" };
		// Partition 0 holds the name, partition 1 the id; `sources[p]` is what partition p says wrote
		// its reply (undefined: an object on the code before x58, which says nothing).
		const engineOf = (sources: (CollectionSource | undefined)[]) =>
			new PartitionedEngine(
				(p) =>
					({
						scryfallCollectionBatch: async (sub: CollectionBatch) => ({
							keys: sub.keys.map(() => (p === 1 ? card("By Id") : null)),
							trees: [],
							names: sub.names.map((n) => (p === 0 && n.folded === "llanowar elves" ? card("By Name") : null)),
							nameRanks: sub.names.map((n) =>
								p === 0 && n.folded === "llanowar elves" ? [3, "llanowarelves", 1, "", 0.9] : null,
							),
							...(sources[p] ? { answeredFrom: sources[p] } : {}),
						}),
					}) as never,
				manifest,
				async () => manifest,
				null,
			);
		const deck = [{ name: "Llanowar Elves" }, { id: KNOWN }, { name: "Nope" }];

		const swapping = await post(engineOf([pinned, { build: PREVIOUS, commit: "commit-a" }]), deck);
		expect(swapping.line).toMatch(/ calls=2 rounds=1 found=2 .* cache=skip:build body=/);
		const deploying = await post(engineOf([{ build: BUILD, commit: "commit-0" }, pinned]), deck);
		expect(deploying.line).toContain(" cache=skip:code ");
		const silent = await post(engineOf([pinned, undefined]), deck);
		expect(silent.line).toContain(" cache=skip:unsaid ");
		expect(cache.entries.size).toBe(0);
		expect([swapping, deploying, silent].map((a) => a.deferred)).toEqual([0, 0, 0]);

		const settled = await post(engineOf([pinned, pinned]), deck);
		expect(settled.line).toMatch(/ calls=2 rounds=1 found=2 .* cache=miss body=/);
		expect(settled.deferred).toBe(1);
		expect(cache.entries.size).toBe(1);
		// The same four bodies: what a partition says about itself never reaches the response.
		for (const other of [swapping, deploying, silent]) expect(other.bytes).toEqual(settled.bytes);

		// A hit asks no partition at all, so it is the same hit whatever the objects would say now.
		const again = await post(engineOf([pinned, { build: PREVIOUS, commit: "commit-a" }]), deck);
		expect(again.line).toMatch(/ calls=0 rounds=0 found=2 .* cache=hit body=/);
		expect(again.bytes).toEqual(settled.bytes);
	});
});

describe("GET /cards and /cards/...", () => {
	test("/cards paginates every card", async () => {
		const body = await json(await testDispatch(ctx, "/cards"));
		expect(body.object).toBe("list");
		expect(body.total_cards).toBe(17);
	});

	test("/cards/:id answers a card object", async () => {
		const body = await json(await testDispatch(ctx, "/cards/aaaaaaaa-0000-4000-8000-000000000001"));
		expect(body.object).toBe("card");
	});

	test("/cards/:id with a non-UUID is a 404, not a set-code lookup", async () => {
		const res = await testDispatch(ctx, "/cards/not-a-uuid");
		expect(res.status).toBe(404);
		expect((await json(res)).object).toBe("error");
	});

	test("/cards/:namespace/:id addresses an external id", async () => {
		const body = await json(await testDispatch(ctx, "/cards/multiverse/12345"));
		expect(body.object).toBe("card");
	});

	test("an external id is Python's int(): trailing junk, decimals and hex are a miss", async () => {
		// parseInt read `409574abc` as 409574 and `1.5` as 1; upstream's `_as_int` rejects both.
		for (const path of ["/cards/multiverse/409574abc", "/cards/mtgo/1.5", "/cards/multiverse/0x10"]) {
			const res = await testDispatch(ctx, path);
			expect(res.status).toBe(404);
			expect((await json(res)).code).toBe("not_found");
		}
		expect((await json(await testDispatch(ctx, "/cards/multiverse/%2012345%20"))).object).toBe("card");
		const collection = await testDispatch(
			postCtx({ identifiers: [{ multiverse_id: 1.5 }] }),
			"/cards/collection",
			"POST",
		);
		// The collection body was already strict about this; the two surfaces now agree.
		expect(collection.status).toBe(400);
	});

	test("/cards/:code/:number defaults to the ENGLISH printing when a foreign row shares the address", async () => {
		// The language rides IN THE QUERY (`card_lang == "en"` when the segment is absent), like
		// upstream's SQL filter. The fixture ja row shares m15/18 with the en row and sits FIRST in
		// the fake's lookup order, so a resolver that dropped the implicit English would answer a
		// card object saying lang: ja at a URL Scryfall defines as English.
		const body = await json(await testDispatch(ctx, "/cards/m15/18"));
		expect(body.object).toBe("card");
		expect(body.lang).toBe("en");
		expect(body.id).toBe("aaaaaaaa-0000-4000-8000-000000000002");
	});

	test("/cards/:code/:number/:lang resolves the named foreign printing", async () => {
		const body = await json(await testDispatch(ctx, "/cards/m15/18/ja"));
		expect(body.object).toBe("card");
		expect(body.lang).toBe("ja");
		expect(body.id).toBe("aaaaaaaa-0000-4000-8000-000000000003");
	});

	test("a language no printing carries 404s rather than answering another one", async () => {
		// Answering the English card for /de would be a card object that says lang: en at a URL
		// that asked for German — same 404 as upstream, now produced by the query itself.
		const res = await testDispatch(ctx, "/cards/m15/18/de");
		expect(res.status).toBe(404);
	});

	test("a foreign-only printing resolves without a language segment, and by its own language", async () => {
		// The pt-only fixture. Scryfall answers an address no English printing carries with the
		// printing that does (`/cards/hoc/95` is the Dwarvish Arcane Signet, measured 2026-09-11),
		// so the segment-less lookup falls through to it rather than 404ing — while the English
		// default above still wins wherever an English row exists, and a NAMED wrong language
		// still misses.
		const fallback = await json(await testDispatch(ctx, "/cards/grn/212"));
		expect(fallback.object).toBe("card");
		expect(fallback.lang).toBe("pt");
		const body = await json(await testDispatch(ctx, "/cards/grn/212/pt"));
		expect(body.object).toBe("card");
		expect(body.lang).toBe("pt");
		expect((await testDispatch(ctx, "/cards/grn/212/en")).status).toBe(404);
	});

	test("a miss carries the body Scryfall words for that SHAPE, not one generic string", async () => {
		// Measured against api.scryfall.com on 2026-08-12. Upstream answers all of these with one
		// generic body, and that body is not even the generic one Scryfall sends — it carries a
		// "Please double-check your URI and try again." tail Scryfall does not.
		const cases: [string, string][] = [
			// The path addresses nothing at all.
			["/cards/not-a-uuid", "The requested object or REST method was not found."],
			["/cards/multiverse", "The requested object or REST method was not found."],
			// A well-formed address that resolves to no card.
			[
				"/cards/aaaaaaaa-0000-4000-8000-00000000dead",
				"No card found with the given ID or set code and collector number.",
			],
			["/cards/multiverse/99999999", "No card found with the given ID or set code and collector number."],
			// `/cards/<x>/rulings` where x is not an id reads as a set code and a collector number
			// called "rulings", so Scryfall answers the CARD miss rather than the rulings one.
			["/cards/not-a-uuid/rulings", "No card found with the given ID or set code and collector number."],
			// The rulings shapes, worded for the routes that take a multiverse id too.
			[
				"/cards/aaaaaaaa-0000-4000-8000-00000000dead/rulings",
				"No card found with the given ID, multiverse ID, or set code & collector number.",
			],
			[
				"/cards/multiverse/99999999/rulings",
				"No card found with the given ID, multiverse ID, or set code & collector number.",
			],
		];
		// Nothing resolves, so every one of these is a miss — including the external-id and
		// set/collector-number lookups, which the plain fake answers unconditionally.
		class MissEngine extends FakeEngine {
			override async scryfallCardById(): Promise<null> {
				return null;
			}
			override async scryfallCardByExternalId(): Promise<null> {
				return null;
			}
			override async scryfallFirstOfEach(trees: string[]): Promise<null[]> {
				return trees.map(() => null);
			}
		}
		const missCtx = makeCtx({ engine: new MissEngine() });
		for (const [path, details] of cases) {
			const res = await testDispatch(missCtx, path);
			expect(res.status).toBe(404);
			expect((await json(res)).details).toBe(details);
		}
	});

	test("path segments are percent-decoded, per segment, before they reach a route", async () => {
		// `new URL("/cards/war/184★")` percent-encodes the star in `pathname`, and the engine compares
		// collector numbers verbatim, so until resolveAction decoded segments every ★ / † / Φ
		// printing was a 404 here and a card on Scryfall. Upstream is Falcon, which decodes.
		class CaptureEngine extends FakeEngine {
			trees: string[] = [];
			override async scryfallFirstOfEach(trees: string[]): Promise<null[]> {
				this.trees.push(...trees);
				return trees.map(() => null);
			}
		}
		const collectorNumbersOf = (engine: CaptureEngine): string[] =>
			engine.trees.map((tree) => {
				const node = JSON.parse(tree) as { kwargs: { operands: { kwargs: Record<string, unknown> }[] } };
				const clause = node.kwargs.operands.find(
					(c) => (c.kwargs.lhs as { kwargs: { attribute_name: string } }).kwargs.attribute_name === "collector_number",
				);
				if (!clause) throw new Error(`no collector_number clause in ${tree}`);
				return (clause.kwargs.rhs as { kwargs: { value: string } }).kwargs.value;
			});
		for (const path of ["/cards/war/184★", "/cards/war/184%E2%98%85"]) {
			const engine = new CaptureEngine();
			const res = await testDispatch(makeCtx({ engine }), path);
			expect(res.status).toBe(404);
			expect(new Set(collectorNumbersOf(engine))).toEqual(new Set(["184★"]));
		}
		// An encoded slash stays inside its segment rather than minting a fourth one.
		const slashed = new CaptureEngine();
		await testDispatch(makeCtx({ engine: slashed }), "/cards/war/1%2F2");
		expect(new Set(collectorNumbersOf(slashed))).toEqual(new Set(["1/2"]));
		// A segment that is not a valid escape sequence identifies nothing: the 404 object, and the
		// engine is never asked.
		const broken = new CaptureEngine();
		const res = await testDispatch(makeCtx({ engine: broken }), "/cards/war/184%E2");
		expect(res.status).toBe(404);
		expect((await json(res)).code).toBe("not_found");
		expect(broken.trees).toEqual([]);
	});

	test("import_rulings is not a public route", async () => {
		// Upstream's route loads the bulk file into Postgres and, like every other import, lives
		// behind the Basic-Auth /_admin mount since #963; here the nightly import publishes rulings
		// to KV. The old public path is a plain 404 and the mount is a 401 (src/routes/admin.ts).
		expect((await testDispatch(ctx, "/import_rulings")).status).toBe(404);
		expect((await testDispatch(ctx, "/_admin/import_rulings")).status).toBe(401);
	});
});

describe("GET /cards/:id/rulings", () => {
	const ORACLE_ID = "bbbbbbbb-0000-4000-8000-000000000002";
	const OTHER_ORACLE_ID = "cccccccc-0000-4000-8000-000000000003";

	/** The fixture cards, with an oracle id — which is what rulings hang off. */
	class RulingsEngine extends FakeEngine {
		oracleId = ORACLE_ID;
		/** A reversible printing's card object: no top-level oracle_id, the card's on every face. */
		faceOnly = false;

		private withOracle(card: Record<string, unknown> | null): Record<string, unknown> | null {
			if (card === null) return null;
			if (!this.faceOnly) return { ...card, oracle_id: this.oracleId };
			const { oracle_id: _, ...rest } = card;
			const face = { object: "card_face", oracle_id: this.oracleId };
			return { ...rest, layout: "reversible_card", card_faces: [face, { ...face }] };
		}

		override async scryfallCardById(id: string, baseUrl: string): Promise<Record<string, unknown> | null> {
			return this.withOracle(await super.scryfallCardById(id, baseUrl));
		}

		override async scryfallCardByExternalId(
			namespace: string,
			externalId: number,
			baseUrl: string,
		): Promise<Record<string, unknown> | null> {
			return this.withOracle(await super.scryfallCardByExternalId(namespace, externalId, baseUrl));
		}

		override async scryfallFirstOfEach(trees: string[], baseUrl: string): Promise<(Record<string, unknown> | null)[]> {
			return (await super.scryfallFirstOfEach(trees, baseUrl)).map((card) => this.withOracle(card));
		}
	}

	const RULINGS: RulingRow[] = [
		{ oracle_id: ORACLE_ID, source: "wotc", published_at: "2019-07-12", comment: "The second ruling." },
		{ oracle_id: ORACLE_ID, source: "wotc", published_at: "2014-07-18", comment: "The first ruling." },
		{ oracle_id: OTHER_ORACLE_ID, source: "scryfall", published_at: "2020-01-01", comment: "Another card's." },
	];

	/** A context whose KV holds the bucket each of those oracle ids belongs in. */
	function rulingsCtx(rows: RulingRow[] = RULINGS): { ctx: RouteContext; kv: FakeKV } {
		const kv = new FakeKV();
		for (const bucket of new Set(rows.map((row) => rulingsBucketOf(row.oracle_id) as number))) {
			const inBucket = rows.filter((row) => rulingsBucketOf(row.oracle_id) === bucket);
			kv.put(rulingsBucketKey(bucket), encodeRulingsBucket(inBucket).bytes);
		}
		return { ctx: makeCtx({ engine: new RulingsEngine(), kv }), kv };
	}

	test("answers a List of Ruling objects for the card's oracle id", async () => {
		const res = await testDispatch(rulingsCtx().ctx, "/cards/aaaaaaaa-0000-4000-8000-000000000001/rulings");
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
		const body = await json(res);
		expect(body.object).toBe("list");
		expect(body.has_more).toBe(false);
		// Scryfall's rulings List carries no total_cards — it is not a card list.
		expect(body.total_cards).toBeUndefined();
		const data = body.data as Record<string, unknown>[];
		expect(data.length).toBe(2);
		expect(data[0]).toEqual({
			object: "ruling",
			oracle_id: ORACLE_ID,
			source: "wotc",
			published_at: "2019-07-12",
			comment: "The second ruling.",
		});
		// Newest date first, which is Scryfall's order — NOT upstream's ascending one. See
		// encodeRulingsBucket and the README's deviations list.
		expect(data[1]?.published_at).toBe("2014-07-18");
	});

	test("the same rulings answer every way the card can be addressed", async () => {
		for (const path of [
			"/cards/aaaaaaaa-0000-4000-8000-000000000001/rulings",
			"/cards/multiverse/12345/rulings",
			"/cards/m15/18/rulings",
		]) {
			const body = await json(await testDispatch(rulingsCtx().ctx, path));
			expect(body.object).toBe("list");
			expect((body.data as unknown[]).length).toBe(2);
		}
	});

	test("a card with no rulings is an empty list, not a 404", async () => {
		// The 404 is about the CARD. A card the corpus holds and Scryfall has never ruled on
		// answers 200 with data: [], which is what Scryfall itself does.
		const engine = new RulingsEngine();
		engine.oracleId = "dddddddd-0000-4000-8000-000000000004";
		const kv = new FakeKV();
		kv.put(rulingsBucketKey(rulingsBucketOf(engine.oracleId) as number), encodeRulingsBucket([]).bytes);
		const res = await testDispatch(makeCtx({ engine, kv }), "/cards/aaaaaaaa-0000-4000-8000-000000000001/rulings");
		expect(res.status).toBe(200);
		const body = await json(res);
		expect(body.object).toBe("list");
		expect(body.data).toEqual([]);
	});

	test("rulings for a card this deployment does not hold are the card's 404", async () => {
		const res = await testDispatch(rulingsCtx().ctx, "/cards/aaaaaaaa-0000-4000-8000-00000000dead/rulings");
		expect(res.status).toBe(404);
		const body = await json(res);
		expect(body.object).toBe("error");
		expect(body.code).toBe("not_found");
		// Not this port's routes-listing 404, which is not a Scryfall body at all.
		expect(body.description).toBeUndefined();
	});

	test("a bucket that was never published is a 503, not an empty list", async () => {
		// An empty list would claim the card has no rulings; the honest statement is that this
		// deployment has not published any yet. It is also the one rulings answer that must not
		// be cached for 16 hours — the next import fixes it.
		const res = await testDispatch(
			makeCtx({ engine: new RulingsEngine(), kv: new FakeKV() }),
			"/cards/aaaaaaaa-0000-4000-8000-000000000001/rulings",
		);
		expect(res.status).toBe(503);
		const body = await json(res);
		expect(body.object).toBe("error");
		expect(body.code).toBe("service_unavailable");
		expect(res.headers.get("cache-control")).toBe("no-store");
	});

	test("a KV read failure is a 500 that says so, never an empty list", async () => {
		const { ctx: failing, kv } = rulingsCtx();
		kv.failOn.add(rulingsBucketKey(rulingsBucketOf(ORACLE_ID) as number));
		const res = await testDispatch(failing, "/cards/aaaaaaaa-0000-4000-8000-000000000001/rulings");
		expect(res.status).toBe(500);
		expect((await json(res)).code).toBe("internal_error");
		expect(res.headers.get("cache-control")).toBe("no-store");
	});

	test("rulings carry the same 16-hour tier as every other /cards/* answer", async () => {
		const res = await testDispatch(rulingsCtx().ctx, "/cards/aaaaaaaa-0000-4000-8000-000000000001/rulings");
		expect(res.headers.get("cache-control")).toBe("public, max-age=57600, stale-while-revalidate=86400");
	});

	test("pretty indents the envelope", async () => {
		const res = await testDispatch(rulingsCtx().ctx, "/cards/aaaaaaaa-0000-4000-8000-000000000001/rulings?pretty=1");
		expect(await res.text()).toContain('\n  "data": ');
	});

	describe("a reversible printing: its oracle id is only on its faces", () => {
		// Real JSON: Scryfall's card object for Ugin, Eye of the Storms tdm/382 (the 2026-08-16 bulk)
		// and Scryfall's own answer for its rulings (api.scryfall.com, 2026-09-25). Scryfall's card
		// object carries no top-level oracle_id here, and neither does the engine's (card_object.rs,
		// pinned against the native build in engine/builder/tests/face_oracle_ids.rs) — so this
		// route answered `data: []` for all 81 reversible printings.
		const UGIN = JSON.parse(
			readFileSync(`${import.meta.dir}/../../engine/builder/src/fixtures/ugin_tdm_382.json`, "utf8"),
		) as Record<string, unknown> & { id: string };
		const SCRYFALL_BODY = readFileSync(`${import.meta.dir}/../fixtures/ugin-tdm-382-rulings.scryfall.json`, "utf8");
		const UGIN_ORACLE_ID = "5c58353a-fd60-4528-bf0d-669626cda0b2";
		const UGIN_RULINGS = (JSON.parse(SCRYFALL_BODY) as { data: RulingRow[] }).data;

		class UginEngine extends FakeEngine {
			calls = 0;
			override async scryfallCardById(id: string): Promise<Record<string, unknown> | null> {
				this.calls++;
				return id === UGIN.id ? UGIN : null;
			}
		}

		/**
		 * The body as Scryfall would compare it: the envelope's keys in order, and every Ruling object
		 * byte for byte. The three share one date, and WITHIN a date Scryfall's order is not
		 * reproducible from any data it publishes (see encodeRulingsBucket), so the objects are
		 * compared as a set — the one known deviation, and the same on every Ugin printing.
		 */
		function comparable(body: string): { envelope: string[]; rulings: string[] } {
			const parsed = JSON.parse(body) as Record<string, unknown> & { data: unknown[] };
			return { envelope: Object.keys(parsed), rulings: parsed.data.map((r) => JSON.stringify(r)).sort() };
		}

		function uginCtx(): { ctx: RouteContext; kv: FakeKV; engine: UginEngine } {
			const kv = new FakeKV();
			kv.put(rulingsBucketKey(rulingsBucketOf(UGIN_ORACLE_ID) as number), encodeRulingsBucket(UGIN_RULINGS).bytes);
			const engine = new UginEngine();
			return { ctx: makeCtx({ engine, kv }), kv, engine };
		}

		test("the fixture is the shape the bug needs: no top-level oracle_id, the card's on both faces", () => {
			expect(UGIN.layout).toBe("reversible_card");
			expect(UGIN.oracle_id).toBeUndefined();
			expect((UGIN.card_faces as { oracle_id: string }[]).map((f) => f.oracle_id)).toEqual([
				UGIN_ORACLE_ID,
				UGIN_ORACLE_ID,
			]);
			expect(UGIN_RULINGS.length).toBe(3);
		});

		test("answers Scryfall's rulings for the print (it answered `data: []`)", async () => {
			const { ctx } = uginCtx();
			const res = await testDispatch(ctx, `/cards/${UGIN.id}/rulings`);
			expect(res.status).toBe(200);
			expect(comparable(await res.text())).toEqual(comparable(SCRYFALL_BODY));
		});

		test("through the oracle index: the same bytes, and no engine call", async () => {
			const { ctx, kv, engine } = uginCtx();
			const flat = new Uint8Array(ORACLE_PAIR_BYTES);
			flat.set(uuidBytes(UGIN.id) as Uint8Array, 0);
			flat.set(uuidBytes(UGIN_ORACLE_ID) as Uint8Array, 16);
			const { buckets } = encodeOracleIndexBuckets(flat);
			for (let b = 0; b < buckets.length; b++) kv.put(oracleIndexBucketKey(b), buckets[b] as Uint8Array);
			const res = await testDispatch(ctx, `/cards/${UGIN.id}/rulings`);
			expect(comparable(await res.text())).toEqual(comparable(SCRYFALL_BODY));
			expect(engine.calls).toBe(0);
		});

		test("rulingsOracleIdOf: the top level first, else the first face that carries one", () => {
			expect(rulingsOracleIdOf(UGIN)).toBe(UGIN_ORACLE_ID);
			expect(rulingsOracleIdOf({ oracle_id: ORACLE_ID, card_faces: [{ oracle_id: OTHER_ORACLE_ID }] })).toBe(ORACLE_ID);
			expect(rulingsOracleIdOf({ card_faces: [{ name: "a" }, { oracle_id: OTHER_ORACLE_ID }] })).toBe(OTHER_ORACLE_ID);
			expect(rulingsOracleIdOf({ card_faces: [] })).toBe("");
			expect(rulingsOracleIdOf({})).toBe("");
		});
	});

	describe("the oracle index (src/engine/oracle-index.ts)", () => {
		const PRINTING = "aaaaaaaa-0000-4000-8000-000000000001";

		/** Publish an index holding `pairs` into `kv`, every bucket, as both publishers do. */
		function publishIndex(kv: FakeKV, pairs: [string, string][]): void {
			const flat = new Uint8Array(pairs.length * ORACLE_PAIR_BYTES);
			pairs.forEach(([s, o], i) => {
				flat.set(uuidBytes(s) as Uint8Array, i * ORACLE_PAIR_BYTES);
				flat.set(uuidBytes(o) as Uint8Array, i * ORACLE_PAIR_BYTES + 16);
			});
			const { buckets } = encodeOracleIndexBuckets(flat);
			for (let b = 0; b < buckets.length; b++) kv.put(oracleIndexBucketKey(b), buckets[b] as Uint8Array);
		}

		/**
		 * Counts every engine call, so a hit can be shown to have asked none. Folds the id's case
		 * the way the REAL engine does (card_engine's `parse_uuid_or_hash` reads an id as a u128),
		 * which FakeEngine's exact-string lookup does not — the index folds it too.
		 */
		class CountingEngine extends RulingsEngine {
			calls = 0;
			override async scryfallCardById(id: string, baseUrl: string): Promise<Record<string, unknown> | null> {
				this.calls++;
				return super.scryfallCardById(id.toLowerCase(), baseUrl);
			}
		}

		/** Everything a client can observe: status, every header, the body's exact bytes. */
		async function observed(res: Response): Promise<{ status: number; headers: [string, string][]; body: string }> {
			return {
				status: res.status,
				headers: [...res.headers.entries()].sort(([a], [b]) => a.localeCompare(b)),
				body: Buffer.from(await res.arrayBuffer()).toString("base64"),
			};
		}

		test("a printing the index holds answers without an engine call", async () => {
			const { kv } = rulingsCtx();
			publishIndex(kv, [[PRINTING, ORACLE_ID]]);
			const engine = new CountingEngine();
			const res = await testDispatch(makeCtx({ engine, kv }), `/cards/${PRINTING}/rulings`);
			expect(res.status).toBe(200);
			expect(((await json(res)).data as unknown[]).length).toBe(2);
			expect(engine.calls).toBe(0);
		});

		// THE CONTRACT: for every case the route distinguishes, the answer with the index published
		// is byte-for-byte the answer without it (today's engine path) — status, headers and body.
		test("every case answers exactly what the engine path answers", async () => {
			type Setup = { kv: FakeKV; engine: CountingEngine };
			const cases: { name: string; path: string; setup: (s: Setup) => void; hit: boolean }[] = [
				{ name: "hit, card with rulings", path: `/cards/${PRINTING}/rulings`, setup: () => {}, hit: true },
				{ name: "hit, pretty", path: `/cards/${PRINTING}/rulings?pretty=true`, setup: () => {}, hit: true },
				{ name: "hit, uppercase id", path: `/cards/${PRINTING.toUpperCase()}/rulings`, setup: () => {}, hit: true },
				{
					name: "hit, card with no rulings",
					path: `/cards/${PRINTING}/rulings`,
					setup: ({ kv, engine }) => {
						engine.oracleId = "dddddddd-0000-4000-8000-000000000004";
						kv.put(rulingsBucketKey(rulingsBucketOf(engine.oracleId) as number), encodeRulingsBucket([]).bytes);
					},
					hit: true,
				},
				{
					name: "hit, rulings bucket never published (503)",
					path: `/cards/${PRINTING}/rulings`,
					setup: ({ kv }) => kv.values.delete(rulingsBucketKey(rulingsBucketOf(ORACLE_ID) as number)),
					hit: true,
				},
				{
					name: "hit, rulings bucket unreadable (500)",
					path: `/cards/${PRINTING}/rulings`,
					setup: ({ kv }) => kv.failOn.add(rulingsBucketKey(rulingsBucketOf(ORACLE_ID) as number)),
					hit: true,
				},
				{
					name: "miss, an id nothing holds (404)",
					path: "/cards/aaaaaaaa-0000-4000-8000-00000000dead/rulings",
					setup: () => {},
					hit: false,
				},
				{
					// Both paths answer the faces' rulings: the engine path reads them off the faces
					// (`rulingsOracleIdOf`), and the index holds the printing under the same id.
					name: "hit, a reversible card object (oracle id only on its faces)",
					path: `/cards/${PRINTING}/rulings`,
					setup: ({ engine }) => {
						engine.faceOnly = true;
					},
					hit: true,
				},
				{
					name: "miss, a reversible card object the index predates",
					path: `/cards/${PRINTING}/rulings`,
					setup: ({ engine }) => {
						engine.faceOnly = true;
					},
					hit: false,
				},
			];
			for (const c of cases) {
				// Today: no index in KV at all.
				const before = rulingsCtx();
				const beforeEngine = new CountingEngine();
				c.setup({ kv: before.kv, engine: beforeEngine });
				const expected = await observed(await testDispatch(makeCtx({ engine: beforeEngine, kv: before.kv }), c.path));
				// With the index published — holding the printing only where the engine's card object
				// would carry an oracle id, exactly as oracle_pair_of decides.
				const after = rulingsCtx();
				const afterEngine = new CountingEngine();
				c.setup({ kv: after.kv, engine: afterEngine });
				if (c.hit) publishIndex(after.kv, [[PRINTING, afterEngine.oracleId]]);
				else publishIndex(after.kv, [["ffffffff-0000-4000-8000-000000000009", OTHER_ORACLE_ID]]);
				const actual = await observed(await testDispatch(makeCtx({ engine: afterEngine, kv: after.kv }), c.path));
				expect(actual, c.name).toEqual(expected);
				expect(afterEngine.calls, c.name).toBe(c.hit ? 0 : 1);
			}
		});

		// THE CONTRACT, for the rulings bucket's colo copy (readRulingsBucket): with a meta published
		// and the Cache API present, every case answers what the plain KV read answers — on the
		// isolate that fills the colo copy AND on a later isolate that is served from it.
		test("every case answers exactly the same through the rulings bucket's colo copy", async () => {
			type Setup = { kv: FakeKV; engine: CountingEngine };
			const cases: { name: string; path: string; setup: (s: Setup) => void; fromColo: boolean }[] = [
				{ name: "card with rulings", path: `/cards/${PRINTING}/rulings`, setup: () => {}, fromColo: true },
				{ name: "pretty", path: `/cards/${PRINTING}/rulings?pretty=true`, setup: () => {}, fromColo: true },
				{ name: "uppercase id", path: `/cards/${PRINTING.toUpperCase()}/rulings`, setup: () => {}, fromColo: true },
				{ name: "engine path (multiverse)", path: "/cards/multiverse/12345/rulings", setup: () => {}, fromColo: true },
				{
					name: "card with no rulings",
					path: `/cards/${PRINTING}/rulings`,
					setup: ({ kv, engine }) => {
						engine.oracleId = "dddddddd-0000-4000-8000-000000000004";
						kv.put(rulingsBucketKey(rulingsBucketOf(engine.oracleId) as number), encodeRulingsBucket([]).bytes);
					},
					fromColo: true,
				},
				{
					name: "rulings bucket never published (503)",
					path: `/cards/${PRINTING}/rulings`,
					setup: ({ kv }) => kv.values.delete(rulingsBucketKey(rulingsBucketOf(ORACLE_ID) as number)),
					fromColo: false,
				},
				{
					name: "rulings bucket unreadable (500)",
					path: `/cards/${PRINTING}/rulings`,
					setup: ({ kv }) => kv.failOn.add(rulingsBucketKey(rulingsBucketOf(ORACLE_ID) as number)),
					fromColo: false,
				},
				{
					name: "an id nothing holds (404)",
					path: "/cards/aaaaaaaa-0000-4000-8000-00000000dead/rulings",
					setup: () => {},
					fromColo: false,
				},
				{
					name: "a card object with no oracle_id ([])",
					path: `/cards/${PRINTING}/rulings`,
					setup: ({ engine }) => {
						engine.oracleId = undefined as unknown as string;
					},
					fromColo: false,
				},
			];
			const meta: RulingsMeta = {
				format_version: RULINGS_FORMAT_VERSION,
				content_generation: RULINGS_CONTENT_GENERATION,
				bucket_count: RULINGS_BUCKET_COUNT,
				built_at: "1758700000",
				ruling_count: RULINGS.length,
			};
			/** Another isolate: the same KV contents behind a new binding object, so empty memos. */
			const isolateOf = (kv: FakeKV): FakeKV => {
				const other = new FakeKV();
				for (const [k, v] of kv.values) other.put(k, v);
				for (const k of kv.failOn) other.failOn.add(k);
				return other;
			};
			/** The same index on both sides, so the only difference is how the rulings bucket is read. */
			const indexFor = (kv: FakeKV, engine: CountingEngine): void =>
				publishIndex(
					kv,
					typeof engine.oracleId === "string"
						? [[PRINTING, engine.oracleId]]
						: [["ffffffff-0000-4000-8000-000000000009", OTHER_ORACLE_ID]],
				);
			const g = globalThis as { caches?: unknown };
			for (const c of cases) {
				// Today: no meta, no Cache API — the plain KV read through the isolate memo.
				const before = rulingsCtx();
				const beforeEngine = new CountingEngine();
				c.setup({ kv: before.kv, engine: beforeEngine });
				indexFor(before.kv, beforeEngine);
				const expected = await observed(await testDispatch(makeCtx({ engine: beforeEngine, kv: before.kv }), c.path));

				const entries = new Map<string, Uint8Array>();
				g.caches = {
					default: {
						match: async (url: string) => {
							const hit = entries.get(url);
							return hit ? new Response(hit.slice()) : undefined;
						},
						put: async (url: string, res: Response) => {
							entries.set(url, new Uint8Array(await res.arrayBuffer()));
						},
					},
				};
				try {
					const after = rulingsCtx();
					const afterEngine = new CountingEngine();
					c.setup({ kv: after.kv, engine: afterEngine });
					indexFor(after.kv, afterEngine);
					after.kv.put(RULINGS_META_KEY, JSON.stringify(meta));
					const filling = await observed(await testDispatch(makeCtx({ engine: afterEngine, kv: after.kv }), c.path));
					expect(filling, `${c.name}, filling`).toEqual(expected);
					await new Promise((resolve) => setTimeout(resolve, 0)); // the deferred puts land

					const later = isolateOf(after.kv);
					const served = await observed(await testDispatch(makeCtx({ engine: afterEngine, kv: later }), c.path));
					expect(served, `${c.name}, from the colo`).toEqual(expected);
					const rulingsReads = later.reads.filter((k) => k.startsWith("rulings:"));
					if (c.fromColo) expect(rulingsReads, c.name).toEqual([]);
				} finally {
					delete g.caches;
				}
			}
		});

		test("the index's oracle id wins: it is the one the route reads rulings for", async () => {
			const { kv } = rulingsCtx();
			publishIndex(kv, [[PRINTING, OTHER_ORACLE_ID]]);
			const body = await json(
				await testDispatch(makeCtx({ engine: new CountingEngine(), kv }), `/cards/${PRINTING}/rulings`),
			);
			expect((body.data as Record<string, unknown>[])[0]?.comment).toBe("Another card's.");
		});

		test("a printing the index lacks (newer than the publish) falls back to the engine", async () => {
			const { kv } = rulingsCtx();
			publishIndex(kv, [["ffffffff-0000-4000-8000-000000000009", OTHER_ORACLE_ID]]);
			const engine = new CountingEngine();
			const res = await testDispatch(makeCtx({ engine, kv }), `/cards/${PRINTING}/rulings`);
			expect(res.status).toBe(200);
			expect(((await json(res)).data as unknown[]).length).toBe(2);
			expect(engine.calls).toBe(1);
		});

		test("an unpublished, unreadable or failing index bucket falls back, never fails the request", async () => {
			const bucketKey = oracleIndexBucketKey(oracleIndexBucketOf(PRINTING) as number);
			for (const breakIt of [
				(_kv: FakeKV) => {},
				(kv: FakeKV) => kv.put(bucketKey, new TextEncoder().encode("not a bucket")),
				(kv: FakeKV) => kv.failOn.add(bucketKey),
				(kv: FakeKV) => {
					// A value from the WRONG bucket under this key: refused, not searched.
					publishIndex(kv, [[PRINTING, OTHER_ORACLE_ID]]);
					const wrong = kv.values.get(oracleIndexBucketKey(0)) as Uint8Array;
					kv.put(bucketKey, wrong);
				},
			]) {
				const { kv } = rulingsCtx();
				breakIt(kv);
				const engine = new CountingEngine();
				const res = await testDispatch(makeCtx({ engine, kv }), `/cards/${PRINTING}/rulings`);
				expect(res.status).toBe(200);
				expect(((await json(res)).data as Record<string, unknown>[])[0]?.oracle_id).toBe(ORACLE_ID);
				expect(engine.calls).toBe(1);
			}
		});

		test("only the /cards/:id/rulings shape reads it; set/number and external ids ask the engine", async () => {
			const { kv } = rulingsCtx();
			publishIndex(kv, [[PRINTING, OTHER_ORACLE_ID]]);
			for (const path of ["/cards/multiverse/12345/rulings", "/cards/m15/18/rulings"]) {
				const body = await json(await testDispatch(makeCtx({ engine: new RulingsEngine(), kv }), path));
				expect((body.data as Record<string, unknown>[])[0]?.oracle_id).toBe(ORACLE_ID);
			}
			// A plain card read never touches the index either.
			await testDispatch(makeCtx({ engine: new RulingsEngine(), kv }), `/cards/${PRINTING}`);
			expect(kv.reads.filter((k) => k.startsWith("oracle-index:")).length).toBe(0);
		});

		test("a bucket is read once per isolate while fresh, in its own memo pool", async () => {
			const { kv } = rulingsCtx();
			publishIndex(kv, [[PRINTING, ORACLE_ID]]);
			const c = makeCtx({ engine: new CountingEngine(), kv });
			for (let i = 0; i < 5; i++) await testDispatch(c, `/cards/${PRINTING}/rulings?i=${i}`);
			expect(kv.reads.filter((k) => k.startsWith("oracle-index:")).length).toBe(1);
		});
	});
});

describe("the card object", () => {
	const row = {
		scryfall_id: "aaaaaaaa-0000-4000-8000-000000000001",
		oracle_id: "bbbbbbbb-0000-4000-8000-000000000002",
		name: "Llanowar Elves",
		set_code: "m15",
		collector_number: "165",
		lang: "en",
		mana_cost: "{G}",
		oracle_text: "{T}: Add {G}.",
		colors: ["G"],
		color_identity: ["G"],
		card_keywords: [],
		games: ["paper"],
		finishes: ["nonfoil"],
		price_usd: 0.25,
		tcgplayer_id: 1234,
		// Everything Scryfall would OMIT for this card is absent from the row, as the engine
		// renders an absent field: null.
		watermark: null,
		penny_rank: null,
		promo_types: [],
	};

	test("absent keys stay absent rather than becoming null", () => {
		const card = toScryfallCard(row);
		// The one rule that makes this a drop-in: a client comparing shapes must not see a
		// difference on every row.
		expect("watermark" in card).toBe(false);
		expect("penny_rank" in card).toBe(false);
		expect("promo_types" in card).toBe(false);
		expect("flavor_text" in card).toBe(false);
		// Scryfall omits it on the 731 printings it has none for (unk/CAa); it never sends null.
		expect("illustration_id" in card).toBe(false);
		// A creature has no loyalty, and must not sprout one.
		expect("loyalty" in card).toBe(false);
	});

	test("a planeswalker's loyalty is the printed STRING, beside power/toughness", () => {
		// The integer `planeswalker_loyalty` column answers `loy:` and cannot hold "X" or "1+*",
		// so the card object reads the text out of the residue instead. Emitting nothing at all
		// is what left mtg-seeker's verifier reading a planeswalker with no loyalty.
		const walker = toScryfallCard({ ...row, name: "Jace Beleren", loyalty: "3" });
		expect(walker.loyalty).toBe("3");

		// Scryfall's own key order: loyalty sits with the creature stats it is the analogue of.
		const keys = Object.keys(walker);
		expect(keys.indexOf("loyalty")).toBeGreaterThan(keys.indexOf("type_line"));

		// "X" is a real printed loyalty (Nissa, Steward of Elements) and must survive verbatim
		// rather than being coerced through the integer column.
		expect(toScryfallCard({ ...row, loyalty: "X" }).loyalty).toBe("X");
	});

	test("cmc is a decimal, as Scryfall types it", () => {
		// api.scryfall.com answers `"cmc":1.0`, not `"cmc":1`
		// (https://api.scryfall.com/cards/named?exact=Lightning+Bolt). The field is decimal because
		// fractional mana values are real: Little Girl costs {HW} and answers `"cmc":0.5`. A
		// whole-numbered mana value therefore still carries its decimal point, and JavaScript —
		// which has one number type and writes `JSON.stringify(1.0)` as `"1"` — cannot express that
		// without help. See stringifyScryfall.
		const body = stringifyScryfall(toScryfallCard({ ...row, cmc: 1 }));
		expect(body).toContain('"cmc":1.0');
		// A half mana value passes through untouched, for the day funny sets are imported.
		expect(stringifyScryfall({ cmc: 0.5 })).toBe('{"cmc":0.5}');
		// And a card with no mana value still says so.
		expect(stringifyScryfall(toScryfallCard({ ...row, cmc: null }))).toContain('"cmc":null');
	});

	test("every derived URI is a pure function of the ids", () => {
		const card = toScryfallCard(row, "https://example.test");
		expect(card.uri).toBe("https://example.test/cards/aaaaaaaa-0000-4000-8000-000000000001");
		expect(card.rulings_uri).toBe("https://example.test/cards/aaaaaaaa-0000-4000-8000-000000000001/rulings");
		expect(card.set_search_uri).toBe("https://example.test/cards/search?order=set&q=e%3Am15&unique=prints");
		expect(card.scryfall_uri).toBe("https://scryfall.com/card/m15/165/llanowar-elves?utm_source=api");
		// This port sources images from Scryfall's CDN rather than upstream's CloudFront mirror,
		// and the card object has to agree with the pages that already do.
		const images = card.image_uris as Record<string, string>;
		expect(images.jpeg).toBe("https://cards.scryfall.io/normal/front/a/a/aaaaaaaa-0000-4000-8000-000000000001.jpg");
	});

	test("prices are Scryfall's two-decimal strings, with null for the ones it has no value for", () => {
		const prices = toScryfallCard(row).prices as Record<string, string | null>;
		expect(prices.usd).toBe("0.25");
		expect(prices.usd_foil).toBeNull();
	});

	test("purchase_uris: a product link per marketplace id, a NAME SEARCH for each id the card lacks", () => {
		// Per KEY, not per card: this row has a tcgplayer_id and no cardmarket/mtgo one, and
		// Scryfall answers exactly that shape (verified live across khm). All three keys always
		// present — the search form is what every foreign printing gets, since marketplace product
		// ids belong to the English printing and never reach an annex row.
		const uris = toScryfallCard(row).purchase_uris as Record<string, string>;
		expect(uris.tcgplayer).toBe("https://www.tcgplayer.com/product/1234?page=1");
		expect(uris.cardmarket).toBe("https://www.cardmarket.com/en/Magic/Products/Search?searchString=Llanowar+Elves");
		expect(uris.cardhoarder).toBe("https://www.cardhoarder.com/cards?data%5Bsearch%5D=Llanowar+Elves");
	});

	test("purchase_uris search on a multi-face card uses the FRONT FACE name, not the joined one", () => {
		// Scryfall searches TCGplayer for `Invasion of Alara`, never for the ` // `-joined name:
		// the joined string matches no product. `related_uris`' tcgplayer_infinite_* links DO
		// carry the joined name (verified live), so the two strings deliberately differ.
		const card = toScryfallCard({
			...row,
			name: "Invasion of Alara // Awaken the Maelstrom",
			tcgplayer_id: undefined,
			card_faces: [{ name: "Invasion of Alara" }, { name: "Awaken the Maelstrom" }],
		});
		const uris = card.purchase_uris as Record<string, string>;
		expect(uris.tcgplayer).toBe(
			"https://www.tcgplayer.com/search/magic/product?productLineName=magic&q=Invasion+of+Alara&view=grid",
		);
		expect(uris.cardmarket).toBe("https://www.cardmarket.com/en/Magic/Products/Search?searchString=Invasion+of+Alara");
		const related = card.related_uris as Record<string, string>;
		expect(related.tcgplayer_infinite_articles).toContain("Invasion+of+Alara+%2F%2F+Awaken+the+Maelstrom");
	});

	test("purchase_uris search takes the JOINED name on a split, a reversible and a double-faced token", () => {
		// The same three layouts `related_uris.edhrec` joins for — measured on api.scryfall.com
		// 2026-08-31, on printings missing the marketplace ids so the SEARCH form is what Scryfall
		// emits: `Snake // Zombie` (cc2/9, double_faced_token) searches cardmarket, cardhoarder and
		// the tcgplayer link inside Scryfall's partner redirect for `Snake // Zombie`, and
		// `Bind // Liberate` (split) and `Mechtitan // Mechtitan` (reversible_card) do the same.
		// Cutting the front face off here spelled the first of those `Snake`.
		const card = toScryfallCard({
			...row,
			name: "Bind // Liberate",
			layout: "split",
			tcgplayer_id: undefined,
			card_faces: [{ name: "Bind" }, { name: "Liberate" }],
		});
		const uris = card.purchase_uris as Record<string, string>;
		expect(uris.cardhoarder).toBe("https://www.cardhoarder.com/cards?data%5Bsearch%5D=Bind+%2F%2F+Liberate");
		expect(uris.cardmarket).toBe(
			"https://www.cardmarket.com/en/Magic/Products/Search?searchString=Bind+%2F%2F+Liberate",
		);
		expect(uris.tcgplayer).toBe(
			"https://www.tcgplayer.com/search/magic/product?productLineName=magic&q=Bind+%2F%2F+Liberate&view=grid",
		);
		expect((card.related_uris as Record<string, string>).edhrec).toBe(
			"https://edhrec.com/route/?cc=Bind+%2F%2F+Liberate",
		);
	});

	test("a multi-face card carries card_faces and NOT the text they replace", () => {
		const card = toScryfallCard({
			...row,
			// A two-image layout: the picture and the cost belong to the faces, so neither is at the
			// top level. On a split or adventure both ARE, which is the sibling case below.
			layout: "transform",
			card_faces: [
				{ name: "Delver of Secrets", mana_cost: "{U}", oracle_text: "..." },
				{ name: "Insectile Aberration", mana_cost: null, oracle_text: "..." },
			],
		});
		expect(Array.isArray(card.card_faces)).toBe(true);
		expect("mana_cost" in card).toBe(false);
		expect("image_uris" in card).toBe(false);
		const faces = card.card_faces as Record<string, unknown>[];
		expect(faces.length).toBe(2);
		const [front, back] = faces as [Record<string, unknown>, Record<string, unknown>];
		expect(front.object).toBe("card_face");
		// Each face gets its own front/back image, which the engine deliberately does not store.
		expect((back.image_uris as Record<string, string>).jpeg).toContain("/back/");
		// A face's absent key stays absent, exactly like the card's — `null` here, not `""`, which
		// on `mana_cost` would be the costless back face Scryfall does send.
		expect("mana_cost" in back).toBe(false);
	});

	test("a one-image multi-face card keeps its picture and its joined cost at the top level", () => {
		const card = toScryfallCard({
			...row,
			layout: "split",
			name: "Fire // Ice",
			card_faces: [
				{ name: "Fire", mana_cost: "{1}{R}", oracle_text: "..." },
				{ name: "Ice", mana_cost: "{1}{U}", oracle_text: "..." },
			],
		});
		// Scryfall serves ONE image for a split card and joins the faces' costs; the faces carry
		// neither a picture nor a colour list of their own.
		expect(card.mana_cost).toBe("{1}{R} // {1}{U}");
		expect((card.image_uris as Record<string, string>).jpeg).toContain("/front/");
		const faces = card.card_faces as Record<string, unknown>[];
		expect("image_uris" in (faces[0] as Record<string, unknown>)).toBe(false);
		expect("colors" in (faces[0] as Record<string, unknown>)).toBe(false);
		// ...and edhrec files a split under both halves, unlike every other multi-face layout.
		expect((card.related_uris as Record<string, string>).edhrec).toBe("https://edhrec.com/route/?cc=Fire+%2F%2F+Ice");
	});
});
