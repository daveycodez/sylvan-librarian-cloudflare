/**
 * What a long query is spared — a parse per bare number, a second lex, six walks of its tree — has to
 * be what the parse, the lex and the walks would have said.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CardAttributeNode } from "../../src/parser/card-query-nodes";
import { ALIAS_TO_FIELD_INFOS, GAME_IS_TAGS, ParserClass } from "../../src/parser/db-info";
import { AndNode, NotNode, nodeToJson, OrNode, Query, type QueryNode } from "../../src/parser/nodes";
import { parseQuery } from "../../src/parser/parser";
import { pyUpper } from "../../src/parser/pystr";
import {
	expandDerivedPredicates,
	extractDirectives,
	flattenAndDeduplicateCompounds,
	hasRewritableLeaf,
	lowerLiteralRegexes,
	negateNotPrefix,
	prefixGameValues,
	rewriteQuery,
	SUPPORTED_HAS_VALUES,
	SUPPORTED_IS_VALUES,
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
		"1,",
		"don't",
		"1'",
		'"a b"',
		"[1]",
		"x+",
		"~1",
		"é",
		"!",
		"{w}",
		"",
	];

	test("is what the parser says, for every pair of segments and every alias", () => {
		const disagreed: string[] = [];
		let known = 0;
		const check = (text: string) => {
			const reading = knownReading(text);
			if (reading === null) return;
			known++;
			if (reading !== readsAsFilter(text)) disagreed.push(text);
			// What is respelled as numbers holds nothing but numbers and what joins them.
			if (!reading && !/^[\d./,-]+$/.test(text)) disagreed.push(text);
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
		for (const text of ["2rr", "spell2", "will-o-the-wisp", "t-rex", "1.", "é-1", "1+1", "don't"])
			expect(knownReading(text)).toBe(true);
		for (const text of ["power-1", "cmc-power", "and-1", "or-x", "AND", "1//1", "1--1", "1-x", "1/x", "9".repeat(33)]) {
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

	test("a plain word is no term any rule changes, whatever else it names", () => {
		const words = [...ALIAS_TO_FIELD_INFOS.keys(), "not", "sort", "include", "extras", "foil", "azorius", "even"];
		for (const word of words.filter((word) => /^[a-z]+$/i.test(word))) {
			for (const text of [word, `-${word}`, word.toUpperCase(), `(bolt or ${word}) t:elf`]) {
				const policy = scryfallTermPolicy(text);
				expect({ text, query: policy.query, warnings: policy.warnings }).toEqual({ text, query: text, warnings: [] });
			}
		}
	});

	test("letters and digits glued to what opens or closes a region change neither", () => {
		// A letter outside ASCII is as much a word character, and the scanners look at it the long way.
		// (Behind a colon the two would differ for another reason: only an ASCII word is a keyword.)
		const glue = ["(", ")", '"', "'", "/", "{", "}", ":", ",", "\\", "-", " "];
		for (const a of glue) {
			for (const b of glue) {
				for (const c of glue) {
					const text = `q${a}q${b}q${c}q`;
					const ascii = scryfallTermPolicy(text);
					const long = scryfallTermPolicy(text.replaceAll("q", "é"));
					expect({ text, unclosed: ascii.unclosedParens }).toEqual({ text, unclosed: long.unclosedParens });
					if (text.includes(":")) continue;
					expect(ascii.query).toBe(long.query.replaceAll("é", "q"));
					expect(ascii.warnings.join().replaceAll("q", "é")).toBe(long.warnings.join().replaceAll("q", "é"));
				}
			}
		}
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

	test("is taken by no alias under which any value is rewritten", () => {
		const values = [...SUPPORTED_IS_VALUES, ...SUPPORTED_HAS_VALUES, ...GAME_IS_TAGS, "2015", "old", "bolt", "3", "w"];
		let rewritable = 0;
		for (const alias of ALIAS_TO_FIELD_INFOS.keys()) {
			for (const value of values) {
				for (const text of [`${alias}:${value}`, `-${alias}=${value}`]) {
					let parsed: ReturnType<typeof parseQuery>;
					try {
						parsed = parseQuery(text);
					} catch {
						continue;
					}
					if (hasRewritableLeaf(parsed.root)) {
						rewritable++;
						continue;
					}
					for (const pass of [prefixGameValues, negateNotPrefix, expandDerivedPredicates, lowerLiteralRegexes]) {
						if (pass(parsed) !== parsed) throw new Error(`${text} is rewritten`);
					}
					if (unsupportedIsWarnings(parsed).length > 0) throw new Error(`${text} is warned of`);
				}
			}
		}
		expect(rewritable).toBeGreaterThan(300);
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

describe("flattenAndDeduplicateCompounds", () => {
	const LEAVES = ["bolt", "t:elf", "cmc=2", "f:modern"];

	/** Whether `node` holds, given which leaves do. */
	const holds = (node: QueryNode, truth: ReadonlySet<string>): boolean => {
		if (node instanceof AndNode) return node.operands.every((operand) => holds(operand, truth));
		if (node instanceof OrNode) return node.operands.some((operand) => holds(operand, truth));
		if (node instanceof NotNode) return !holds(node.operand, truth);
		return truth.has(JSON.stringify(nodeToJson(node)));
	};
	/** A key that knows operands by their set, the plain way: worked out afresh for every node. */
	const setKey = (node: QueryNode): string => {
		if (node instanceof NotNode) return `not(${setKey(node.operand)})`;
		if (!(node instanceof AndNode || node instanceof OrNode)) return JSON.stringify(nodeToJson(node));
		return `${node.nodeType}(${[...new Set(node.operands.map(setKey))].sort().join()})`;
	};
	const check = (node: QueryNode, inside?: string): void => {
		if (node instanceof NotNode) {
			check(node.operand);
			return;
		}
		if (!(node instanceof AndNode || node instanceof OrNode)) return;
		expect(node.operands.length).toBeGreaterThan(1);
		expect(node.nodeType).not.toBe(inside as string);
		expect(new Set(node.operands.map(setKey)).size).toBe(node.operands.length);
		for (const operand of node.operands) check(operand, node.nodeType);
	};

	test("leaves no nesting, no repeat and the same meaning, and changes nothing the second time", () => {
		let seed = 21;
		const random = (n: number) => {
			seed = (seed * 1103515245 + 12345) % 2147483648;
			return Math.floor((seed / 2147483648) * n);
		};
		const tree = (depth: number): QueryNode => {
			const kind = depth === 0 ? 0 : random(5);
			if (kind === 0) return parseQuery(LEAVES[random(LEAVES.length)] as string).root;
			if (kind === 1) return new NotNode(tree(depth - 1));
			const operands = Array.from({ length: 1 + random(4) }, () => tree(depth - 1));
			return kind < 4 ? new AndNode(operands) : new OrNode(operands);
		};
		const leaves = LEAVES.map((leaf) => JSON.stringify(nodeToJson(parseQuery(leaf).root)));
		let changed = 0;
		for (let i = 0; i < 1500; i++) {
			const query = new Query(tree(4));
			const before = JSON.stringify(query.toJson());
			const out = flattenAndDeduplicateCompounds(query);
			expect(JSON.stringify(query.toJson())).toBe(before);
			if (out !== query) changed++;
			check(out.root);
			for (let bits = 0; bits < 16; bits++) {
				const truth = new Set(leaves.filter((_, leaf) => bits & (1 << leaf)));
				if (holds(out.root, truth) !== holds(query.root, truth)) throw new Error(`means another thing: ${before}`);
			}
			expect(flattenAndDeduplicateCompounds(out)).toBe(out);
		}
		expect(changed).toBeGreaterThan(500);
	});

	test("keeps the first of its duplicates, in the order written", () => {
		const written = parseQuery("(t:elf bolt) or cmc=2 or -(bolt or t:elf) or (bolt t:elf) or -(t:elf or bolt) or bolt");
		const kept = parseQuery("(t:elf bolt) or cmc=2 or -(bolt or t:elf) or bolt");
		expect(flattenAndDeduplicateCompounds(written).toJson()).toEqual(kept.toJson());
	});
});
