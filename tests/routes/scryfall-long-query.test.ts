/**
 * What a long query is spared — a parse per bare number, a second lex, six walks of its tree — has to
 * be what the parse, the lex and the walks would have said.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CardAttributeNode } from "../../src/parser/card-query-nodes";
import { ALIAS_TO_FIELD_INFOS, ParserClass } from "../../src/parser/db-info";
import { parseQuery } from "../../src/parser/parser";
import { pyUpper } from "../../src/parser/pystr";
import {
	expandDerivedPredicates,
	extractDirectives,
	hasRewritableLeaf,
	lowerLiteralRegexes,
	negateNotPrefix,
	prefixGameValues,
	rewriteQuery,
	unsupportedIsWarnings,
} from "../../src/parser/rewrite";
import {
	hasNestedScryfallDisplayOption,
	knownReading,
	readsAsFilter,
	scryfallTermPolicy,
} from "../../src/routes/scryfall-compat/query-terms";
import { scryfallNegations } from "../../src/routes/scryfall-compat/trees";

describe("knownReading", () => {
	const aliases = [...ALIAS_TO_FIELD_INFOS.keys()].flatMap((alias) => [alias, alias.toUpperCase()]);
	const segments = [
		"1",
		"007",
		"1.5",
		"2rr",
		"1e5",
		"r2d2",
		"spell",
		"x",
		"_",
		"and",
		"OR",
		"not",
		"sort",
		"power",
		"cn",
	];

	test("is what the parser says, for every pair of segments and every alias", () => {
		const disagreed: string[] = [];
		let known = 0;
		const check = (text: string) => {
			const reading = knownReading(text);
			if (reading === null) return;
			known++;
			if (reading !== readsAsFilter(text)) disagreed.push(text);
		};
		for (const sign of ["", "-"]) {
			for (const a of [...segments, ...aliases]) {
				check(sign + a);
				for (const joint of ["-", "/", "--", "//", ".", "*", ","]) {
					check(sign + a + joint);
					for (const b of segments) {
						check(sign + a + joint + b);
						check(sign + a + joint + b + joint + b);
						check(`${sign}${a}${joint}${b}-1/2`);
					}
				}
			}
		}
		expect(disagreed).toEqual([]);
		expect(known).toBeGreaterThan(5000);
	});

	test("answers the common spellings and leaves the rest to the parser", () => {
		for (const text of ["2", "-1", "1.5", "1/1", "2021-02-03"]) expect(knownReading(text)).toBe(false);
		for (const text of ["2rr", "spell2", "will-o-the-wisp", "t-rex"]) expect(knownReading(text)).toBe(true);
		for (const text of ["power-1", "cmc-power", "and-1", "or-x", "1.", "1//1", "1+1", "9".repeat(60), "é-1"]) {
			expect(knownReading(text)).toBeNull();
		}
	});
});

describe("scryfallTermPolicy", () => {
	const list = (count: number, term: (i: number) => string, by = " or ") =>
		Array.from({ length: count }, (_, i) => term(i)).join(by);

	test("respells every bare number of a list and keeps its words, order and duplicates", () => {
		const policy = scryfallTermPolicy(list(30, (i) => `(spell ${i % 20})`));
		expect(policy.query).toBe(list(30, (i) => `(spell name:${i % 20})`));
		expect(policy.warnings).toEqual([]);
		expect(scryfallTermPolicy("(bolt 1/1) or (bolt -2) or (~1 x)").query).toBe(
			"(bolt name:1 name:1) or (bolt -name:2) or (~1 x)",
		);
	});

	test("a list with nothing to respell comes back as it was", () => {
		for (const query of [
			list(30, (i) => `(lightning -bolt${"x".repeat(i)})`),
			list(25, (i) => `!"Card ${i}"`),
			list(20, (i) => `will-o-${i}`),
		]) {
			expect(scryfallTermPolicy(query).query).toBe(query);
		}
	});

	test("still warns of a term in the middle of a list", () => {
		const policy = scryfallTermPolicy(`${list(20, (i) => `(spell ${i})`)} or (nonsense:x spell)`);
		expect(policy.query).toBe(`${list(20, (i) => `(spell name:${i})`)} or (spell)`);
		expect(policy.warnings).toHaveLength(1);
	});

	test("parentheses are balanced or not whichever one is missing", () => {
		expect(scryfallTermPolicy("a) b").unclosedParens).toBe(true);
		expect(scryfallTermPolicy("(a b").unclosedParens).toBe(true);
		expect(scryfallTermPolicy("a b").unclosedParens).toBe(false);
	});
});

test("a nested display option is found however its colon is spaced and its keyword cased", () => {
	for (const keyword of ["unique", "order", "sort", "dir", "direction", "prefer", "include", "display", "as"]) {
		for (const joint of [":", " :", "\t: ", " , :"]) {
			expect(hasNestedScryfallDisplayOption(`(t:elf ${keyword.toUpperCase()}${joint}x)`)).toBe(true);
		}
		expect(hasNestedScryfallDisplayOption(`(t:elf ${keyword}=x)`)).toBe(false);
		expect(hasNestedScryfallDisplayOption(`(t:elf) ${keyword}:x`)).toBe(false);
	}
});

describe("rewriteQuery's early return", () => {
	const fixtures = ["corpus", "extra-cases", "fuzz"].flatMap(
		(name) =>
			JSON.parse(readFileSync(join(import.meta.dir, "../parser/fixtures", `${name}.json`), "utf8")) as {
				query: string;
			}[],
	);

	test("is taken only by a query every pass leaves alone", () => {
		let skipped = 0;
		for (const { query } of fixtures) {
			let parsed: ReturnType<typeof parseQuery>;
			try {
				parsed = parseQuery(query);
			} catch {
				continue;
			}
			if (hasRewritableLeaf(parsed.root)) continue;
			skipped++;
			expect(unsupportedIsWarnings(parsed)).toEqual([]);
			expect(extractDirectives(parsed)).toEqual({ query: parsed, directives: [] });
			for (const pass of [prefixGameValues, negateNotPrefix, expandDerivedPredicates, lowerLiteralRegexes]) {
				expect(pass(parsed)).toBe(parsed);
			}
			expect(parsed.loweredRegexTerms).toEqual([]);
			expect(parsed.expandedDerivedTerms).toEqual([]);
		}
		expect(skipped).toBeGreaterThan(500);
	});

	test("clears or keeps what an earlier rewrite of the same query attached, as the passes do", () => {
		const directive = rewriteQuery(parseQuery("bolt unique:prints"));
		expect(directive.directives).toHaveLength(1);
		expect(rewriteQuery(directive).directives).toEqual([]);
		const regex = rewriteQuery(parseQuery("o:/abc/"));
		expect(regex.loweredRegexTerms).toHaveLength(1);
		expect(rewriteQuery(regex).loweredRegexTerms).toEqual([]);
		const plain = parseQuery("bolt");
		plain.warnings = ["left by an earlier rewrite"];
		expect(rewriteQuery(plain).warnings).toEqual([]);
		// The one record the passes carry over: the extras gate reads which terms `is:split` stood for.
		const derived = rewriteQuery(parseQuery("is:split"));
		const expanded = derived.expandedDerivedTerms;
		expect(expanded).toHaveLength(1);
		expect(hasRewritableLeaf(derived.root)).toBe(false);
		expect(rewriteQuery(derived).expandedDerivedTerms).toBe(expanded);
	});

	test("is not taken for a leaf a pass reads, however deep", () => {
		for (const leaf of ["is:split", "not:foil", "has:watermark", "game:paper", "o:/x/", "mana:/p/", "unique:prints"]) {
			expect(hasRewritableLeaf(parseQuery(`spell or (bolt -(elf ${leaf}))`).root)).toBe(true);
		}
		expect(hasRewritableLeaf(parseQuery("spell or (bolt -(elf t:goblin cmc+1>3))").root)).toBe(false);
	});
});

test("only ASCII spells a connector", () => {
	// parser.ts isConnector looks at two or three UTF-16 units; this is why no other spelling reads as one.
	for (let cp = 0x80; cp <= 0x10ffff; cp++) {
		if (cp >= 0xd800 && cp <= 0xdfff) continue;
		const upper = pyUpper(String.fromCodePoint(cp));
		if (/^[ANDOR]*$/.test(upper)) throw new Error(`U+${cp.toString(16)} upper-cases to ${upper}`);
	}
	expect(parseQuery("a Or b oR c").toJson()).toEqual(parseQuery("a or b or c").toJson());
	expect(parseQuery("a And b aND c").toJson()).toEqual(parseQuery("a and b and c").toJson());
});

test("an attribute reads the same the second time, and a bad one fails every time", () => {
	for (const alias of ["name", "name", "NAME"]) {
		const node = new CardAttributeNode(alias, ParserClass.TEXT);
		expect(node.toJson().kwargs).toEqual({ attribute_name: "card_name", original_attribute: "name" });
	}
	for (let i = 0; i < 2; i++) {
		expect(() => new CardAttributeNode("name", ParserClass.NUMERIC)).toThrow("not enough values to unpack");
	}
});

test("scryfallNegations copies only what a renamed group is under", () => {
	const plain = parseQuery("spell or (bolt -(elf t:goblin))").toJson();
	expect(scryfallNegations(plain)).toBe(plain);
	const tree = parseQuery("spell or (bolt -(elf pow>=3))").toJson();
	const before = JSON.stringify(tree);
	const renamed = scryfallNegations(tree);
	expect(JSON.stringify(tree)).toBe(before);
	expect(JSON.stringify(renamed)).toBe(before.replace('"NotNode"', '"ScryfallNotNode"'));
});
