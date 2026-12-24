/**
 * The alias map is read only for a query with a tag term (parser/index.ts DeferredTagParse), and
 * leaving it unread changes no tree.
 *
 * The reference is the eager parse, which has the tables in hand from the start. Over every query
 * the parser fixtures hold, in both lexers: the same bytes or the same error, from at most one
 * load, and the load happens for exactly the queries whose tree has a tag leaf that resolves.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseTagAliasTables } from "../../src/engine/tag-aliases";
import {
	canonicalStringify,
	EMPTY_TAG_ALIASES,
	type LexOptions,
	parseScryfallQuery,
	parseScryfallQueryDeferringTags,
	parseScryfallQueryWithDirectives,
	type TagAliasMap,
	type TagAliasTables,
	type TagSpellings,
} from "../../src/parser";
import { SCRYFALL_LEX } from "../../src/routes/scryfall-compat/query-terms";

const FIXTURE = parseTagAliasTables(readFileSync(join(import.meta.dir, "../fixtures/tag-aliases.json"), "utf8"));

const LEXERS: [string, LexOptions | undefined][] = [
	["upstream's lexer", undefined],
	["the Scryfall lexer", SCRYFALL_LEX],
];

const entriesOf = (map: TagAliasMap) =>
	[...map.keys()].map((alias): [string, string] => [alias, map.get(alias) as string]);

/** Queries whose tree depends on the build's map, by every road into a tag column. */
const TAG_QUERIES = [
	"otag:reanimate-copy",
	"oracletag:reanimate-copy",
	"function:reanimate-copy",
	"oracle_tags:reanimate-copy",
	"art:flames",
	"atag:flames",
	"arttag=flames",
	'art:"open mouth"',
	"OTAG:Board_Wipe",
	"otag:wrathofgod",
	"art:blackbeard",
	"-art:blackbeard",
	"art>blackbeard",
	// Two tags a hyphen apart share it, and one of them is the spelling itself.
	"art:aura",
	"art:au-ra",
	"otag!=reanimate-copy",
	"t:elf (c:g or (cmc<3 -otag:reanimate-copy))",
	"otag:reanimate-copy otag:reanimate-copy art:flames",
	// Rewritten to otag: before the tree exists; the text names no tag.
	"is:fetchland",
	"not:shockland",
	"t:land (is:triome or is:storageland)",
	// A regex with no metacharacter IS its literal, so this one is a tag.
	"otag:/reanimate-copy/",
	// A slug as typed still has to be looked up: only the map says it is nobody's alias.
	"otag:ramp",
	"otag:no-such-tag-anywhere",
];

/** Queries no map can change — the ones that only look like tag queries included. */
const ORDINARY_QUERIES = [
	"",
	"bolt",
	"t:creature c:r cmc<4",
	'!"Lightning Bolt"',
	"is:foil is:split is:commander",
	'o:"otag:ramp"',
	"name:'art:flames'",
	"o:/otag:reanimate-copy|art:flames/",
	'!"otag:ramp"',
	"otag",
	"art",
	"function",
	"a:flames",
	"kw:flying",
	"e:khm sort:cmc unique:art",
	// Still regexes in the tree: the engine refuses them, and no slug is looked up on the way.
	"otag:/^reanimate/",
	"art=/fla.es/",
];

/** The eager and the deferred parse of one query, each as its tree's bytes or its error. */
async function both(query: string, options: LexOptions | undefined, tables: TagAliasTables = FIXTURE) {
	const outcome = (run: () => string) => {
		try {
			return run();
		} catch (err) {
			return `${(err as Error).constructor.name}: ${(err as Error).message}`;
		}
	};
	const eager = outcome(() => {
		const { tree, ...rest } = parseScryfallQueryWithDirectives(query, tables, options);
		return `${canonicalStringify(tree)} ${JSON.stringify(rest)}`;
	});
	let loads = 0;
	let deferred: string;
	let parsed: ReturnType<typeof parseScryfallQueryDeferringTags> | undefined;
	try {
		parsed = parseScryfallQueryDeferringTags(query, options);
		const { resolveTree, respell: _, ...rest } = parsed;
		const { tree } = await resolveTree(async () => {
			loads++;
			return tables;
		});
		deferred = `${canonicalStringify(tree)} ${JSON.stringify(rest)}`;
	} catch (err) {
		// Nothing after the synchronous parse may be what refuses a query.
		expect({ query, refusedBy: parsed ? "resolveTree" : "parse" }).toEqual({ query, refusedBy: "parse" });
		deferred = `${(err as Error).constructor.name}: ${(err as Error).message}`;
	}
	return { eager, deferred, loads };
}

/** Whether a wire tree has a leaf on a tag column whose value is slugs, read off the tree itself. */
function hasTagLeaf(node: unknown): boolean {
	if (Array.isArray(node)) return node.some(hasTagLeaf);
	if (!node || typeof node !== "object") return false;
	const { lhs, rhs } = node as { lhs?: { kwargs?: { attribute_name?: string } }; rhs?: unknown };
	const column = lhs?.kwargs?.attribute_name;
	if ((column === "card_oracle_tags" || column === "card_art_tags") && Array.isArray(rhs)) return true;
	return Object.values(node).some(hasTagLeaf);
}

for (const [lexer, options] of LEXERS) {
	describe(lexer, () => {
		test("a tag term loads the map once and answers what the eager parse does", async () => {
			for (const query of TAG_QUERIES) {
				const { eager, deferred, loads } = await both(query, options);
				expect({ query, deferred, loads }).toEqual({ query, deferred: eager, loads: 1 });
			}
		});

		test("a query without one never loads it, whatever its text looks like", async () => {
			for (const query of ORDINARY_QUERIES) {
				const { eager, deferred, loads } = await both(query, options);
				expect({ query, deferred, loads }).toEqual({ query, deferred: eager, loads: 0 });
			}
		});

		test("every fixture query: the eager parse's bytes or its error, and a load exactly for a tag leaf", async () => {
			const queries = ["corpus", "extra-cases", "fuzz"].flatMap(
				(name) =>
					JSON.parse(readFileSync(join(import.meta.dir, `fixtures/${name}.json`), "utf8")) as { query: string }[],
			);
			let withTags = 0;
			let without = 0;
			for (const { query } of queries) {
				const { eager, deferred, loads } = await both(query, options);
				let tagged = false;
				try {
					tagged = hasTagLeaf(parseScryfallQuery(query, FIXTURE, options));
				} catch {
					// Refused by both, which the comparison below holds to the same error — and to no load.
				}
				expect({ query, deferred, loads }).toEqual({ query, deferred: eager, loads: tagged ? 1 : 0 });
				if (tagged) withTags++;
				else without++;
			}
			expect(withTags).toBeGreaterThan(20);
			expect(without).toBeGreaterThan(2_000);
		});
	});
}

test("the map really decides these trees: the same queries under no tables read otherwise", async () => {
	for (const query of ["otag:reanimate-copy", "art:flames", "art:blackbeard", "otag:/reanimate-copy/"]) {
		const mapped = await both(query, undefined);
		const plain = await both(query, undefined, EMPTY_TAG_ALIASES);
		expect(mapped.deferred).not.toBe(plain.deferred);
	}
	// A build that renamed the slug a derived predicate is written with still answers it.
	const renamed: TagAliasTables = { oracle: new Map([["cycle-fetchland", "fetch-lands"]]), art: new Map() };
	expect((await both("is:fetchland", undefined, renamed)).deferred).toContain('"fetch-lands"');
});

test("a tree written again with another build's spellings is the tree that build's map writes", async () => {
	const renamed = new Map([
		...entriesOf(FIXTURE.oracle),
		["reanimate-copy", "renamed"],
		["cycle-fetchland", "renamed-too"],
	]);
	const groups = FIXTURE.foldGroups as NonNullable<TagAliasTables["foldGroups"]>;
	const other: TagAliasTables = {
		oracle: renamed,
		art: new Map([...entriesOf(FIXTURE.art), ["flames", "renamed"]]),
		foldGroups: { ...groups, art: new Map([...groups.art, ["blackbeard", ["black-beard", "third", "fourth"]]]) },
	};
	let changed = 0;
	for (const query of TAG_QUERIES) {
		const parsed = parseScryfallQueryDeferringTags(query);
		const mine = await parsed.resolveTree(async () => FIXTURE);
		const theirs = await parseScryfallQueryDeferringTags(query).resolveTree(async () => other);
		const again = canonicalStringify(parsed.respell(theirs.spellings as TagSpellings));
		expect({ query, again }).toEqual({ query, again: canonicalStringify(theirs.tree) });
		if (again !== canonicalStringify(mine.tree)) changed++;
	}
	expect(changed).toBeGreaterThan(10);
});

test("queries that wait at the same time each resolve through their own build's map", async () => {
	const gates: (() => void)[] = [];
	const slugOf = async (slug: string) => {
		const tables: TagAliasTables = { oracle: new Map([["x", slug]]), art: new Map() };
		const { tree } = await parseScryfallQueryDeferringTags("otag:x").resolveTree(async () => {
			await new Promise<void>((resolve) => gates.push(resolve));
			return tables;
		});
		return tree;
	};
	const first = slugOf("build-one");
	const second = slugOf("build-two");
	// Settled out of order, with an ordinary parse and a bare one between them.
	gates[1]?.();
	expect(canonicalStringify(await second)).toContain('"build-two"');
	expect(canonicalStringify(parseScryfallQuery("otag:x"))).toContain('"x"');
	gates[0]?.();
	expect(canonicalStringify(await first)).toContain('"build-one"');
	expect(canonicalStringify(parseScryfallQuery("otag:x"))).toContain('"x"');
});

test("what the load rejects with is what the tree rejects with, and only for a tag query", async () => {
	const down = async (): Promise<TagAliasTables> => {
		throw new Error("no manifest");
	};
	await expect(parseScryfallQueryDeferringTags("otag:ramp").resolveTree(down)).rejects.toThrow("no manifest");
	expect(await parseScryfallQueryDeferringTags("bolt").resolveTree(down)).toEqual({
		tree: parseScryfallQuery("bolt"),
		spellings: null,
	});
});
