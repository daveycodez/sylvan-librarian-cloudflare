// Scryfall's ignore-and-continue query policy, term by term.
//
// Every expectation here is a MEASUREMENT against api.scryfall.com, not a design: the warning
// sentences, the 20-character expression echo, its DOWNCASE, which characters fold, which keywords
// Scryfall does not know and which of its own it refuses to negate were all read off live
// responses. See src/routes/scryfall-compat/query-terms.ts for the request that produced each.
// Dated 2026-08-16 unless a comment says otherwise; the colour hints and the echo downcase are
// 2026-08-28.
//
// A row typed in lower case cannot measure a case rule. Two of the tests here quoted a mixed-case
// term back verbatim and passed for months because every OTHER row was already lower-case — so a
// case-sensitive expectation belongs on a query whose case is MIXED, and on both halves of it.

import { describe, expect, test } from "bun:test";
import { parseScryfallQuery } from "../../src/parser";
import {
	COLOR_ALIAS_TO_CODES,
	COLOR_COUNT_NAMES,
	COLUMN_SCOPED_COUNT_NAMES,
	DB_COLUMNS,
} from "../../src/parser/db-info";
import { foldSmartQuotes, scryfallTermPolicy } from "../../src/routes/scryfall-compat/query-terms";

describe("typographic quote folding", () => {
	test("the four Scryfall folds, and only those four", () => {
		expect(foldSmartQuotes("o:\u201Cdraw\u201D")).toBe('o:"draw"');
		expect(foldSmartQuotes("o:\u2018draw\u2019")).toBe("o:'draw'");
		// `‘’` fold to the APOSTROPHE, not to the double quote. The discriminator is measured:
		// `name:‘Gaea"s Blessing’` finds nothing on Scryfall, which only holds if the result is
		// `name:'Gaea"s Blessing'`; folding all four to `"` would have made it find the card.
		expect(foldSmartQuotes("name:\u201CGaea\u2019s Blessing\u201D")).toBe('name:"Gaea\'s Blessing"');
		for (const literal of [
			"\u00AB",
			"\u00BB",
			"\u2039",
			"\u203A",
			"\u201E",
			"\u201A",
			"\u2032",
			"\u2033",
			"\uFF02",
			"\u300C",
			"\u02BC",
			"`",
			"\u00B4",
		]) {
			expect(foldSmartQuotes(`o:${literal}draw${literal}`)).toBe(`o:${literal}draw${literal}`);
		}
	});

	test("a query with nothing to fold is the same string", () => {
		const q = 't:creature c:r o:"draw a card"';
		expect(foldSmartQuotes(q)).toBe(q);
	});
});

describe("queries with nothing to ignore pass through untouched", () => {
	// The property the whole policy rests on: it may only ever act on a term it has a measured
	// reason to act on. A rebuild that "normalized" an ordinary query would put every search on
	// this file's conscience.
	for (const q of [
		't:creature c:r cmc<=2 o:"draw a card"',
		'!"Lightning Bolt"',
		"(t:creature or t:land) e:khm",
		"-t:creature e:lea",
		"name:/^Whenever/ e:khm",
		"cmc>=3 pow>tou",
		"otag:draw atag:forest",
		// `-cn:1` only. `-date:2021` and `-cmc!=3` used to sit on this line as untouched terms and
		// they are not — see "a negated comparison is not applied" below, which measured both.
		"-cn:1 -r>=rare -c>=2 -produces>=2",
		"m:{2}{R} devotion:{R}{R}",
		"r>=rare f:modern lang:ja oracleid:0d5f3b41-1b4d-4d8b-8d4c-3f1b2c9e8a70",
	]) {
		test(q, () => {
			const result = scryfallTermPolicy(q);
			expect(result.query).toBe(q);
			expect(result.warnings).toEqual([]);
			expect(result.allIgnored).toBe(false);
		});
	}
});

describe("an apostrophe inside a word is not a quote", () => {
	// The lexer keeps `don't` as one word (tokenizer.ts scanWordEnd); the policy's scanners used to
	// run to the next `'` on any apostrophe, refusing `(o:don't) e:khm` as unclosed parentheses and
	// hiding a second term behind `o:don't`.
	test("a single apostrophe in a word does not swallow the rest of the query", () => {
		expect(scryfallTermPolicy("(o:don't) e:khm").unclosedParens).toBe(false);
		expect(scryfallTermPolicy("(o:don't or o:can't) t:creature")).toEqual({
			query: "(o:don't or o:can't) t:creature",
			warnings: [],
			allIgnored: false,
			unclosedParens: false,
			include: { extras: false, variations: false, multilingual: false },
			directives: [],
		});
		expect(scryfallTermPolicy("o:urza' e:khm").unclosedParens).toBe(false);
	});

	test("the term after an apostrophe-carrying word is still scanned on its own", () => {
		const result = scryfallTermPolicy("o:don't f:notaformat");
		expect(result.query).toBe("o:don't");
		expect(result.warnings).toEqual([
			"Invalid expression “f:notaformat” was ignored. Unknown game format “notaformat”",
		]);
	});

	test("a quoted string still opens with an apostrophe at a token start", () => {
		expect(scryfallTermPolicy("name:'power' t:x").query).toBe("name:'power' t:x");
		expect(scryfallTermPolicy("'don t' o:x").query).toBe("'don t' o:x");
		expect(scryfallTermPolicy("(name:'a (b' t:x").unclosedParens).toBe(true);
	});
});

describe("Scryfall's regex dialect is PostgreSQL's: what its compiler refuses is ignored in its words", () => {
	// THIS BLOCK USED TO ASSERT THE OPPOSITE — that inline flags, named and atomic groups and
	// possessive quantifiers are "kept", on the belief that Scryfall compiles with Onigmo. Measured
	// on api.scryfall.com 2026-10-03 (x66), each of them is ignored with PostgreSQL's
	// `quantifier operand invalid`, which is exactly the sentence the old comment called "the wrong
	// warning". The requests are beside `postgresSyntaxReason` in query-terms.ts.
	const QUANTIFIER = "Invalid regular expression: quantifier operand invalid.";
	const ESCAPE = "Invalid regular expression: invalid escape \\ sequence.";
	const reasonOf = (body: string) => {
		const result = scryfallTermPolicy(`o:/${body}/ t:instant`);
		return result.warnings.map((w) => w.slice(w.indexOf("was ignored. ") + "was ignored. ".length));
	};

	test.each([
		"(?i)destroy target creature",
		"destroy(?i) target creature",
		"(?-i)destroy target creature",
		"(?i:destroy) target creature",
		"(?s:destroy) target creature",
		"(?<a>destroy) target creature",
		"(?P<a>destroy) target creature",
		"(?'n'destroy) target creature",
		"(?>destroy) target creature",
		"(?|destroy) target creature",
		"destroy++ target creature",
		"destroy*+ target creature",
		"destroy?+ target creature",
		"destroy+* target creature",
		"destroy{1}+ target creature",
		"destroy{1}{2} target creature",
		"destroy??? target creature",
		"^*destroy",
		"destroy$* target",
		"destroy\\y+ target creature",
		"destroy target creature\\b{2}",
		"(?=d)*destroy target creature",
		"destroy(*) target",
		"destroy |* target",
		"{2}a",
		"a|{2}",
		"(?#x)*a",
		"(?<x",
		"(a++",
		"a++[",
	])("quantifier operand invalid: %s", (body) => {
		expect(reasonOf(body)).toEqual([QUANTIFIER]);
	});

	test.each([
		"\\p{L}estroy target creature",
		"destroy\\htarget creature",
		"destroy target creature\\z",
		"destroy target creature\\Z",
		"destroy target creature\\k",
		"(o)\\g1",
		"destroy \\Qtarget\\E creature",
		"destro[\\p{L}] target creature",
		"\\x",
		"\\xg",
		"\\u12",
		"\\c",
		"\\p[",
	])("invalid escape: %s", (body) => {
		expect(reasonOf(body)).toEqual([ESCAPE]);
	});

	test("every letter that runs after a backslash, and every letter that does not", () => {
		for (const letter of "abdefmnrstvwyABDEFMNRSTVWY")
			expect(reasonOf(`destroy target creature\\${letter}`)).toEqual([]);
		for (const letter of "cghijklopquxzCGHIJKLOPQUXZ") {
			expect(reasonOf(`destroy target creature\\${letter}`)).toEqual([ESCAPE]);
		}
	});

	test.each([
		"(?:destroy) target creature",
		"destroy target creature(?=\\.)",
		"(?<=destroy )target creature",
		"(?<!x(y))destroy target creature",
		"destroy target (?#comment)creature",
		"a(?#x)*",
		"destroy*? target creature",
		"destroy+? target creature",
		"destroy?? target creature",
		"destroy{1}? target creature",
		"destroy target creature{1,}?",
		"destroy target creature{1}",
		"destroy target creature{,2}",
		"{r}",
		"[[:alpha:]]estroy target creature",
		"destroy target [[:word:]]+",
		"destroy target [\\w]+",
		"destroy \\ytarget\\y creature",
		"destroy \\mtarget\\M creature",
		"destroy\\x20target creature",
		"destroy\\u0020target creature",
		"destroy \\cA?target creature",
		"destroy(|x) target creature",
		"(?:)*a",
		"()*a",
		"[+]+",
		"\\(this creature",
		"\\+1\\/\\+1",
	])("runs: %s", (body) => {
		expect(reasonOf(body)).toEqual([]);
	});

	test("the first error, left to right, is the one reported", () => {
		expect(reasonOf("a)++")).toEqual(["Invalid regular expression: parentheses () not balanced."]);
		expect(reasonOf("[a++")).toEqual(["Invalid regular expression: brackets [] not balanced."]);
		expect(reasonOf("a{2,1}++")).toEqual(["Invalid regular expression: invalid repetition count(s)."]);
		expect(reasonOf("[\\p]")).toEqual([ESCAPE]);
		expect(reasonOf("a{51")).toEqual(["Invalid regular expression: braces {} not balanced."]);
		expect(reasonOf("a{256,}")).toEqual(["Invalid regular expression: invalid repetition count(s)."]);
		expect(reasonOf("a{255,}")).toEqual([]); // runs, as on api.scryfall.com (openRepeats, 2026-10-30)
	});

	test("the colour columns never read a regex, so `c:/(?i)w/` is a colour value's business", () => {
		expect(scryfallTermPolicy("c:/w/ e:khm").warnings).toEqual([]);
	});
});

describe("keywords Scryfall does not know", () => {
	test("an upstream-only spelling is dropped and named", () => {
		const result = scryfallTermPolicy("subtype:eldrazi e:khm");
		expect(result.query).toBe("e:khm");
		expect(result.warnings).toEqual([
			"Invalid expression \u201csubtype:eldrazi\u201d was ignored. Unknown keyword \u201csubtype\u201d.",
		]);
		expect(result.allIgnored).toBe(false);
	});

	test("the minus is INSIDE the quoted keyword", () => {
		expect(scryfallTermPolicy("-subtype:human t:cleric").warnings).toEqual([
			"Invalid expression \u201c-subtype:human\u201d was ignored. Unknown keyword \u201c-subtype\u201d.",
		]);
	});

	test("the Scryfall spelling of the same predicate survives", () => {
		// `oracle_tags:` is upstream's and `otag:` is Scryfall's; both reach the same column here,
		// which is what makes ignoring one of them a compat-layer decision rather than a loss.
		expect(scryfallTermPolicy("otag:draw e:khm").warnings).toEqual([]);
		expect(scryfallTermPolicy("oracle_tags:draw e:khm").query).toBe("e:khm");
	});

	for (const keyword of ["subtypes", "types", "color_identity", "coloridentity", "art_tags"]) {
		test(`${keyword}: is unknown to Scryfall`, () => {
			expect(scryfallTermPolicy(`${keyword}:x e:khm`).query).toBe("e:khm");
		});
	}
});

describe("a comparison Scryfall does not implement is honored and matches nothing", () => {
	// ONE rule, not two. An unknown keyword under `>` `>=` `<` `<=` `!=` and a TEXT column under the
	// same five reach the same answer by the same route: the term is kept, it matches nothing, and
	// there is no `warnings` key at all. Under `:`/`=` both run a validator and are ignored-and-warned
	// instead, which is the pair that separates the two mechanisms:
	//
	//   nonsense:1   151 + `Unknown keyword “nonsense”.`   nonsense>=1   404, no warning
	//   t:creature   151                                   t>creature    404, no warning
	//   f:notaformat 151 + `Unknown game format`           f>notaformat  404, no warning
	//   lang:zz      151 + `Unknown language \`zz\``         lang>zz       404, no warning
	//
	// The boundary is a KEYWORD table, enumerated rather than guessed: every alias in DB_COLUMNS
	// and every directive name was probed as `<alias>>=0 e:khm t:creature` against api.scryfall.com
	// on 2026-08-16. See COMPARABLE_KEYWORDS for the three classes the 78 rows fell into.

	// UNDER `>` AND `<` THE TERM IS A NAME WORD (2026-10-25): the operator is collated away with the
	// rest of the punctuation, so `t:goblin a>b` is `t:goblin ab`'s 14 and `lightning>bolt` Lightning
	// Bolt's 2 — and `nonsense>1` the name word "nonsense1", which no card has: the 404 above. Under
	// `>=` `<=` `!=` the collation keeps the `=`, so the word can match no name and `cmc<0` says so.
	test("an unknown keyword under a comparison is NOT the ignore machinery", () => {
		for (const [op, query] of [
			[">", "name:nonsense1"],
			["<", "name:nonsense1"],
			[">=", "cmc<0"],
			["<=", "cmc<0"],
			["!=", "cmc<0"],
		] as const) {
			const result = scryfallTermPolicy(`nonsense${op}1 e:khm t:creature`);
			expect(result.warnings).toEqual([]);
			expect(result.query).toBe(`${query} e:khm t:creature`);
		}
		expect(scryfallTermPolicy("lightning>bolt").query).toBe("name:lightningbolt"); // 2
		expect(scryfallTermPolicy("t:goblin a<b").query).toBe("t:goblin name:ab"); // 14
		// …and under `:`/`=` it still is.
		for (const op of [":", "="]) {
			expect(scryfallTermPolicy(`nonsense${op}1 e:khm`).warnings).toEqual([
				`Invalid expression “nonsense${op}1” was ignored. Unknown keyword “nonsense”.`,
			]);
		}
	});

	test("a text column under a comparison matches nothing", () => {
		for (const [term, query] of [
			["t>creature", "name:tcreature"],
			["t!=creature", "cmc<0"],
			["o!=flying", "cmc<0"],
			["name!=a", "cmc<0"],
			["a>guay", "name:aguay"],
			["ft>zzz", "name:ftzzz"],
			["wm>zzz", "name:wmzzz"],
		] as const) {
			const result = scryfallTermPolicy(`${term} e:khm`);
			expect(result.warnings).toEqual([]);
			expect(result.query).toBe(`${query} e:khm`);
		}
		// The `:` twins are ordinary searches and must be untouched.
		for (const term of ["t:creature", "o:flying", "name:a", "t=creature"]) {
			expect(scryfallTermPolicy(`${term} e:khm`).query).toBe(`${term} e:khm`);
		}
	});

	test("it runs BEFORE every value validator, so those go quiet under a comparison", () => {
		// `f>notaformat`, `lang>zz`, `oracleid>abc` and `is>foil` are one 404 each with no warning,
		// where `f:notaformat`, `lang:zz` and `oracleid:abc` are all ignored-and-warned.
		for (const term of ["f>notaformat", "lang>zz", "oracleid>abc", "is>foil", "layout>normal", "border>black"]) {
			const result = scryfallTermPolicy(`${term} e:khm t:creature`);
			expect(result.warnings).toEqual([]);
			expect(result.query).toBe(`name:${term.replace(">", "")} e:khm t:creature`);
		}
	});

	test("the directive names take it too", () => {
		for (const keyword of ["unique", "sort", "order", "direction", "dir", "prefer"]) {
			expect(scryfallTermPolicy(`${keyword}>=0 e:khm`).query).toBe("cmc<0 e:khm");
		}
	});

	test("the keywords Scryfall DOES compare are untouched", () => {
		// The other two classes of the enumeration: a real comparison (a count comes back), and a
		// real comparison that checks its value first (rarity, date, devotion — tested above).
		for (const term of [
			"c>=2",
			"ci>=2",
			"colour>=2",
			"commander>=2",
			"id>=2",
			"produces>=2",
			"m>=2",
			"cmc>=3",
			"mv>=3",
			"manavalue>=3",
			"pow>=1",
			"power>=1",
			"tou>=1",
			"toughness>=1",
			"loy>=3",
			"loyalty>=3",
			"usd>=1",
			"eur>=1",
			"tix>=1",
			"cn>=100",
			"number>=100",
			"year>=2022",
			"date>=2022",
			"r>=rare",
			"rarity>=rare",
		]) {
			expect(scryfallTermPolicy(`${term} e:khm`).query).toBe(`${term} e:khm`);
		}
	});

	test("the negated form still takes the tautology, and this rule does not steal it", () => {
		// `-nonsense>=1` and `-t>creature` are 151 with `warnings` absent — the always-true leaf the
		// negation rule installs, NOT this rule's empty one. The negation block runs first, so a
		// negated comparison never reaches here.
		// Under `>` and `<` the negated term is the negated name word instead: `t:goblin -a>b` is
		// `-ab`'s 547 and `-lightning>bolt` 33,825 — the complement, not every card.
		for (const [term, query] of [
			["-nonsense>=1", "-cmc<0"],
			["-t>creature", "-name:tcreature"],
			["-lang>zz", "-name:langzz"],
		] as const) {
			const result = scryfallTermPolicy(`${term} e:khm t:creature`);
			expect(result.warnings).toEqual([]);
			expect(result.query).toBe(`${query} e:khm t:creature`);
		}
	});
});

describe("negated numeric equality, which Scryfall cannot express", () => {
	test("mana value gets the value sentence", () => {
		expect(scryfallTermPolicy("-cmc:3 e:lea").warnings).toEqual([
			"Invalid expression \u201c-cmc:3\u201d was ignored. The value must be a number, or \u201ceven\u201d/\u201codd\u201d",
		]);
	});

	test("the other numeric columns get an unknown-keyword sentence", () => {
		expect(scryfallTermPolicy("-tou:1 t:elf").warnings).toEqual([
			"Invalid expression \u201c-tou:1\u201d was ignored. Unknown keyword \u201c-tou\u201d.",
		]);
		expect(scryfallTermPolicy("-usd:0 e:lea").warnings).toEqual([
			"Invalid expression \u201c-usd:0\u201d was ignored. Unknown keyword \u201c-usd\u201d.",
		]);
	});

	test("negation itself is fine — it is negated EQUALITY on these columns that is not", () => {
		for (const q of ["-t:creature e:lea", "-cn:1", "-o:flying e:khm", "-is:foil e:khm"]) {
			expect(scryfallTermPolicy(q).warnings).toEqual([]);
			expect(scryfallTermPolicy(q).query).toBe(q);
		}
	});
});

describe("mv:even and mv:odd — the two words the value sentence always named", () => {
	// Measured on api.scryfall.com 2026-10-03, corpus `mv>=0` = 33,649. See MANA_VALUE_PARITY_FLIP in
	// query-terms.ts for the whole table; each test below is one of its rows.
	const kept = (q: string) =>
		expect(scryfallTermPolicy(q)).toMatchObject({ query: q, warnings: [], allIgnored: false });

	test("the positive term is kept as written, on every spelling and under both operators", () => {
		// mv:even 17,331 = cmc:even = manavalue=even = mv=even; mv:odd 16,317 = manavalue:odd = cmc=odd.
		for (const keyword of ["mv", "cmc", "manavalue"]) {
			for (const op of [":", "="]) {
				kept(`${keyword}${op}even`);
				kept(`${keyword}${op}odd t:creature`);
			}
		}
		// mv:EVEN, mv:eVeN and mv:"even" are each 17,331: case and quotes are immaterial.
		kept("mv:EVEN");
		kept("mv:eVeN");
		kept('mv:"even"');
	});

	test("a NEGATED parity is the other parity, not the complement", () => {
		// -mv:even 16,317 = mv:odd and -cmc:odd 17,331 = mv:even, where the complements are 16,318 and
		// 17,332: Little Girl's mana value is 0.5, which is neither, and `-mv:even mv=0.5` is 404.
		expect(scryfallTermPolicy("-mv:even")).toMatchObject({ query: "mv:odd", warnings: [], allIgnored: false });
		expect(scryfallTermPolicy("-mv=even").query).toBe("mv=odd");
		expect(scryfallTermPolicy("-cmc:odd t:goblin").query).toBe("cmc:even t:goblin");
		expect(scryfallTermPolicy('-mv:"odd"').query).toBe("mv:even");
		expect(scryfallTermPolicy("-MANAVALUE:EVEN").query).toBe("MANAVALUE:odd");
		// A number under the same `-` is still refused, with the sentence that names the two words.
		expect(scryfallTermPolicy("-mv:3").warnings).toEqual([
			"Invalid expression “-mv:3” was ignored. The value must be a number, or “even”/“odd”",
		]);
	});

	test("the GROUP is the honest complement, so it is left for the parser to negate", () => {
		// -(mv:even) is 16,318 and -(mv:even or mv:odd) is Little Girl alone.
		kept("-(mv:even)");
		kept("-(mv:even or mv:odd)");
	});

	test("under a comparison the word is not a number: kept, and matching nothing", () => {
		// mv>even, mv<even, mv>=odd, mv<=odd, mv!=even, mv!=odd are each a 404 with NO warnings key,
		// and `mv>even or (t:goblin t:wizard)` is the other arm's 18.
		for (const q of ["mv>even", "mv<even", "mv>=odd", "mv<=odd", "mv!=even", "mv!=odd"]) {
			expect(scryfallTermPolicy(q)).toMatchObject({ query: "cmc<0", warnings: [], allIgnored: false });
		}
		expect(scryfallTermPolicy("mv>even or (t:goblin t:wizard)").query).toBe("cmc<0 or (t:goblin t:wizard)");
		// -mv>even and -mv!=even are 33,649: the silent tautology every negated comparison is.
		expect(scryfallTermPolicy("-mv>even").query).toBe("-cmc<0");
		expect(scryfallTermPolicy("-mv!=even").query).toBe("-cmc<0");
	});

	test("the words belong to mana value alone", () => {
		// pow:even, tou:odd and loy:even are each `Unknown keyword`, and `pow>even or (…)` is 18.
		for (const keyword of ["pow", "tou", "loy"]) {
			expect(scryfallTermPolicy(`${keyword}:even t:goblin`)).toMatchObject({
				query: "t:goblin",
				warnings: [`Invalid expression “${keyword}:even” was ignored. Unknown keyword “${keyword}”.`],
			});
		}
		expect(scryfallTermPolicy("pow>even or (t:goblin t:wizard)").query).toBe("cmc<0 or (t:goblin t:wizard)");
		// And only the two: `mv:foo` and `mv:evening` are the value sentence, as before.
		expect(scryfallTermPolicy("mv:evening").allIgnored).toBe(true);
	});
});

describe("a quoted value is a string, never a number", () => {
	// Measured 2026-10-03, anchor `e:khm t:god` = 12. This policy used to unquote before asking
	// whether the value was numeric, which kept the term for a parser that refuses a quoted number.
	test("under : and = the term is ignored, with the column's own sentence", () => {
		for (const term of ['mv:"2"', 'mv="2"']) {
			expect(scryfallTermPolicy(`${term} e:khm t:god`)).toMatchObject({
				query: "e:khm t:god",
				warnings: [`Invalid expression “${term}” was ignored. The value must be a number, or “even”/“odd”`],
			});
		}
		for (const [term, keyword] of [
			['pow:"2"', "pow"],
			['tou:"2"', "tou"],
			['loy="3"', "loy"],
			['usd:"1"', "usd"],
			['year:"2021"', "year"],
		] as const) {
			expect(scryfallTermPolicy(`${term} e:khm t:god`)).toMatchObject({
				query: "e:khm t:god",
				warnings: [`Invalid expression “${term}” was ignored. Unknown keyword “${keyword}”.`],
			});
		}
	});

	test("under a comparison it is kept, and matches nothing", () => {
		// mv>"2" or (t:goblin t:wizard) and pow>="2" or (…) are both 18, with no warnings key.
		expect(scryfallTermPolicy('mv>"2" or (t:goblin t:wizard)')).toMatchObject({
			query: "cmc<0 or (t:goblin t:wizard)",
			warnings: [],
		});
		expect(scryfallTermPolicy('pow>="2" or (t:goblin t:wizard)').query).toBe("cmc<0 or (t:goblin t:wizard)");
	});

	test("an unquoted number, and a column name, are what they were", () => {
		for (const q of ["mv:2", "pow>=2", "usd>1.50", "pow>tou", "cmc<=pow"]) {
			expect(scryfallTermPolicy(q)).toMatchObject({ query: q, warnings: [] });
		}
		// `tou<.5` is still a number and still kept, now in the spelling the parser reads: as
		// written it was a query the lexer refused (scryfall-numeric-values.test.ts, ODD_NUMBER_RE).
		expect(scryfallTermPolicy("tou<.5")).toMatchObject({ query: "tou<0.5", warnings: [] });
	});
});

describe("pt and powtou — the combined power-and-toughness keyword", () => {
	// Measured on api.scryfall.com 2026-10-03. Before this the keyword had no column here: `pt<6`
	// took the unknown-keyword comparison's 404 against Scryfall's 10,818, `pt=2 t:creature` answered
	// all 18,760 creatures with `Unknown keyword “pt”.` against 2,127, and `powtou=2` was the 400
	// "All of your terms were ignored." against 2,129.
	const kept = (q: string) =>
		expect(scryfallTermPolicy(q)).toMatchObject({ query: q, warnings: [], allIgnored: false });

	test("every comparator, on both spellings, is kept as written", () => {
		// pt=2 / powtou=2 2,129 · pt:6 / powtou:6 2,724 · pt<6 10,818 · pt<=6 13,542 · pt>6 5,357 ·
		// pt>=6 8,081 · pt!=6 16,175 — and powtou the same seven numbers.
		for (const keyword of ["pt", "powtou", "PT"]) {
			for (const op of ["=", ":", "<", "<=", ">", ">=", "!="]) {
				kept(`${keyword}${op}6`);
			}
		}
		kept("pt=2 t:creature");
		kept("pt<6 ci<=br -ci=c t:creature");
		kept("pt=2.0");
	});

	test("it stands on either side of a column comparison", () => {
		// pt>pow 18,477 · pt>tou = powtou>tou = tou<pt 17,862 · pt=pow = pow=pt 472 · pt<pow = pow>pt
		// 44 · pt>mv 15,207 · pt=cmc 2,328 · mv>pt 1,364.
		for (const q of [
			"pt>pow",
			"pt>tou",
			"powtou>tou",
			"tou<pt",
			"pt=pow",
			"pow=pt",
			"pow>pt",
			"pt>mv",
			"pt=cmc",
			"mv>pt",
		]) {
			kept(q);
		}
	});

	test("the negated forms are the two sentences every numeric column gets", () => {
		// `-pt=2` alone is the 400 with the minus inside the quotes; `-pt>=3 e:khm t:creature` is
		// the anchor's 141 with no warning — the silent tautology.
		expect(scryfallTermPolicy("-pt=2")).toMatchObject({
			allIgnored: true,
			warnings: ["Invalid expression “-pt=2” was ignored. Unknown keyword “-pt”."],
		});
		expect(scryfallTermPolicy("-pt>=3 e:khm t:creature")).toMatchObject({
			query: "-cmc<0 e:khm t:creature",
			warnings: [],
		});
		// `-( … )` is honored: `-(pt<6) e:khm` is 72, the 146 with a pt less `pt<6`'s 74.
		kept("-(pt<6) e:khm");
	});

	test("a value that is not a number is the keyword's own sentence, or an empty comparison", () => {
		// pt:foo t:goblin is 561 + `Unknown keyword “pt”.`; pt:even and pt="2" alone are the 400.
		expect(scryfallTermPolicy("pt:foo t:goblin")).toMatchObject({
			query: "t:goblin",
			warnings: ["Invalid expression “pt:foo” was ignored. Unknown keyword “pt”."],
		});
		for (const term of ["pt:even", 'pt="2"']) {
			expect(scryfallTermPolicy(term)).toMatchObject({
				allIgnored: true,
				warnings: [`Invalid expression “${term}” was ignored. Unknown keyword “pt”.`],
			});
		}
		expect(scryfallTermPolicy("powtou>notanumber e:khm").query).toBe("cmc<0 e:khm");
	});

	test("`pow+tou` is no keyword on Scryfall — `pow+tou<6` is the name word it reads", () => {
		// api.scryfall.com answers `pow+tou<6` with a 404 and no warning: a sum is no keyword there,
		// so the term is one bare word, its `<` collated away and its `+` kept (scryfallBareWords).
		// This port used to answer it as its own arithmetic, over the cross product of a card's faces.
		expect(scryfallTermPolicy("pow+tou<6 ci<=br -ci=c t:creature")).toMatchObject({
			query: '(name:powtou6 name:"w+t") ci<=br -ci=c t:creature',
			warnings: [],
		});
	});
});

describe("a numeric column compared with itself", () => {
	// Measured 2026-10-03. This port answered `pow=pow` with every card that has a power (18,981).
	const SIDES = "The sides of your comparison must be different.";

	test("is ignored with Scryfall's sentence, across spellings of one column and under any operator", () => {
		// pt=pt, pt>powtou, pow=pow, pow=power, cmc=mv, tou>toughness alone: each the 400 with it.
		for (const term of ["pt=pt", "pt>powtou", "pow=pow", "pow=power", "cmc=mv", "tou>toughness"]) {
			expect(scryfallTermPolicy(term)).toMatchObject({
				allIgnored: true,
				warnings: [`Invalid expression “${term}” was ignored. ${SIDES}`],
			});
		}
		// loy=loy, pow>power and pt=powtou with `e:khm t:god`: each its 12, with the warning.
		for (const term of ["loy=loy", "pow>power", "pt=powtou"]) {
			expect(scryfallTermPolicy(`${term} e:khm t:god`)).toMatchObject({
				query: "e:khm t:god",
				warnings: [`Invalid expression “${term}” was ignored. ${SIDES}`],
			});
		}
		// Case is immaterial on both sides, as it is for the keyword everywhere else.
		expect(scryfallTermPolicy("POW=Power e:khm").warnings).toEqual([
			`Invalid expression “pow=power” was ignored. ${SIDES}`,
		]);
	});

	test("two DIFFERENT columns are a comparison, and the negated forms keep their own rules", () => {
		for (const q of ["pow>tou", "tou<=pow", "cmc<pow", "pt>pow", "pow>pt"]) {
			expect(scryfallTermPolicy(q)).toMatchObject({ query: q, warnings: [] });
		}
		// -pow=pow e:khm t:god is 12 + `Unknown keyword “-pow”.`; -pow>pow is 12 with no warning.
		expect(scryfallTermPolicy("-pow=pow e:khm t:god")).toMatchObject({
			query: "e:khm t:god",
			warnings: ["Invalid expression “-pow=pow” was ignored. Unknown keyword “-pow”."],
		});
		expect(scryfallTermPolicy("-pow>pow e:khm t:god")).toMatchObject({ query: "-cmc<0 e:khm t:god", warnings: [] });
	});
});

describe("a negated comparison is not applied — it is always-true, and silently so", () => {
	// The general case of the block above, measured on api.scryfall.com 2026-08-16 with the anchor
	// `e:khm t:creature` = 151. A row answering 151 is a term that did nothing; see
	// NEGATION_HONORING_COMPARISONS in query-terms.ts for the full 65-row table.
	const ALWAYS = "-cmc<0";

	test("every operator, on every column whose positive comparison Scryfall honors", () => {
		//   pow>=1 = 146 / -pow>=1 = 151     cmc!=3 = 106 / -cmc!=3 = 151
		//   tou!=1 = 133 / -tou!=1 = 151     usd>=1 =  28 / -usd>=1 = 151
		for (const keyword of ["pow", "power", "tou", "toughness", "cmc", "mv", "loy", "usd", "eur", "tix", "year", "cn"]) {
			for (const op of [">", ">=", "<", "<=", "!="]) {
				const result = scryfallTermPolicy(`-${keyword}${op}1 e:khm t:creature`);
				expect(result.query).toBe(`${ALWAYS} e:khm t:creature`);
				expect(result.warnings).toEqual([]);
			}
		}
	});

	test("a text column or a keyword neither side knows takes it too, and stays QUIET", () => {
		// `name>zzz`, `t>creature` and `nonsense>=1` are all 404 positive — so the negated form
		// matching everything is ordinary — but `-nonsense>=1 e:khm t:creature` is 151 with NO
		// `warnings` key, where `nonsense:1` is ignored-and-warned. That silence is the assertion.
		for (const q of ["-nonsense>=1", "-subtype>=1"]) {
			const result = scryfallTermPolicy(`${q} e:khm`);
			expect(result.query).toBe(`${ALWAYS} e:khm`);
			expect(result.warnings).toEqual([]);
		}
		// Under `>` the term is the negated NAME WORD (`t:goblin -a>b` is `-ab`'s 547 on Scryfall,
		// 2026-10-25) — every card here too, since no card is named "namezzz", and just as quiet.
		for (const [q, query] of [
			["-name>zzz", "-name:namezzz"],
			["-o>draw", "-name:odraw"],
			["-t>creature", "-name:tcreature"],
			["-layout>normal", "-name:layoutnormal"],
		] as const) {
			const result = scryfallTermPolicy(`${q} e:khm`);
			expect(result.query).toBe(`${query} e:khm`);
			expect(result.warnings).toEqual([]);
		}
	});

	test("it runs BEFORE the value validators, because Scryfall's does", () => {
		// Each of these is ignored-and-warned unnegated and 151-with-no-warning negated.
		expect(scryfallTermPolicy("-cmc>=notanumber e:khm")).toMatchObject({ query: `${ALWAYS} e:khm`, warnings: [] });
		// Under `>` the negated name word, as quiet (see above).
		for (const [q, query] of [
			["-lang>zz", "-name:langzz"],
			["-f>notaformat", "-name:fnotaformat"],
			["-oracleid>abc", "-name:oracleidabc"],
		] as const) {
			expect(scryfallTermPolicy(`${q} e:khm`)).toMatchObject({ query: `${query} e:khm`, warnings: [] });
		}
	});

	test("the set-comparison columns negate correctly and must be left alone", () => {
		// `r>=rare` 52 / `-r>=rare` 99, `c>=2` 19 / `-c>=2` 132, `m>=2` 102 / `-m>=2` 49,
		// `produces>=2` 5 / `-produces>=2` 146, `devotion>={r}{r}` 7 / negated 144 — all exact
		// complements of the 151 anchor, so the boundary is the KEYWORD and not the operator.
		for (const keyword of ["c", "color", "colors", "colour", "colours", "id", "identity", "ci", "commander"]) {
			expect(scryfallTermPolicy(`-${keyword}>=2 e:khm`).query).toBe(`-${keyword}>=2 e:khm`);
		}
		for (const q of ["-r>=rare", "-rarity!=rare", "-m>=2", "-mana!=2", "-produces>=2", "-devotion>={R}{R}"]) {
			expect(scryfallTermPolicy(`${q} e:khm`).query).toBe(`${q} e:khm`);
		}
	});

	test("`-( … )` is honored — the fault is how `-` binds to a LEAF", () => {
		// `-(cmc>=3) e:khm t:creature` = 39, the complement of `cmc>=3`'s 112, where the bare
		// `-cmc>=3` = 151.
		expect(scryfallTermPolicy("-(cmc>=3) e:khm").query).toBe("-(cmc>=3) e:khm");
		expect(scryfallTermPolicy("-(pow>=1 t:god) e:khm").query).toBe("-(pow>=1 t:god) e:khm");
	});

	test("it is a TAUTOLOGY, not a dropped term — which only an `or` can tell apart", () => {
		// `(-pow>=1 or t:god) e:khm` = 323, all of Kaldheim; `(t:god) e:khm` = 13, which is what a
		// REMOVED arm answers. And `-pow>=1` alone is 200 with the whole 33,599-card corpus, where
		// `-pow:1` alone is the 400 "All of your terms were ignored." — two different mechanisms.
		expect(scryfallTermPolicy("(-pow>=1 or t:god) e:khm").query).toBe(`(${ALWAYS} or t:god) e:khm`);
		expect(scryfallTermPolicy("-pow>=1")).toMatchObject({ query: ALWAYS, allIgnored: false, warnings: [] });
		expect(scryfallTermPolicy("-pow:1").allIgnored).toBe(true);
	});

	test("the two mechanisms coexist without borrowing each other's sentence", () => {
		// `-pow>=1 -cmc:3 e:khm t:creature` is 151 warning ONLY about `-cmc:3`.
		expect(scryfallTermPolicy("-pow>=1 -cmc:3 e:khm")).toMatchObject({
			query: `${ALWAYS} e:khm`,
			warnings: ["Invalid expression “-cmc:3” was ignored. The value must be a number, or “even”/“odd”"],
		});
	});

	test("`date` discards the minus instead — every operator, `:` and `=` included", () => {
		// Measured with values that separate all three readings: `date>=2022` = 11 and
		// `-date>=2022` = 11 (honored would be 140, dropped would be the anchor's 151);
		// `date<2022` = 141 = `-date<2022`. `year`, the same column under another name, takes the
		// tautology instead — `year>=2022` = 11, `-year>=2022` = 151 — which the first test pins.
		for (const op of [">", ">=", "<", "<=", "!=", ":", "="]) {
			expect(scryfallTermPolicy(`-date${op}2021 e:khm`).query).toBe(`date${op}2021 e:khm`);
		}
		expect(scryfallTermPolicy("-date>2021 e:khm").warnings).toEqual([]);
	});
});

describe("values a known keyword cannot take", () => {
	test("format", () => {
		expect(scryfallTermPolicy("f:notaformat e:khm").warnings).toEqual([
			"Invalid expression \u201cf:notaformat\u201d was ignored. Unknown game format \u201cnotaformat\u201d",
		]);
		// Measured as honored despite not being a `legalities` key; `pauperedh` and `frontier` are
		// measured as ignored, so this list is a boundary rather than a superset.
		expect(scryfallTermPolicy("f:explorer").warnings).toEqual([]);
	});

	test("language — backticks, not quotes", () => {
		expect(scryfallTermPolicy("lang:zz e:khm").warnings).toEqual([
			"Invalid expression \u201clang:zz\u201d was ignored. Unknown language `zz`",
		]);
		for (const ok of ["lang:ja", "lang:any", "lang:pt-br", "lang:chinesesimplified", "language:english"]) {
			expect(scryfallTermPolicy(`${ok} e:khm`).warnings).toEqual([]);
		}
	});

	test("a language's other spellings are respelled to the code the store carries — lang: and in:", () => {
		// Measured 2026-11-14: each answers its code's count on api.scryfall.com; the engine
		// compares the code, so the spelling alone matched nothing here.
		const cases: [string, string][] = [
			["lang:jp t:goblin", "lang:ja t:goblin"],
			["lang:Japanese t:goblin", "lang:ja t:goblin"],
			["language:german", "language:de"],
			["lang:cs", "lang:zhs"],
			["lang:tw", "lang:zht"],
			['lang:"simplified chinese"', "lang:zhs"],
			['lang:"ancient greek"', "lang:grc"],
			["lang:quenya", "lang:qya"],
			["lang:pt-br", "lang:pt"],
			["-lang:kr t:goblin", "-lang:ko t:goblin"],
			["in:jp t:goblin", "in:ja t:goblin"],
			["in:korean", "in:ko"],
			["-in:cn", "-in:zhs"],
		];
		for (const [query, expected] of cases) {
			const result = scryfallTermPolicy(query);
			expect(result.warnings).toEqual([]);
			expect(result.query).toBe(expected);
		}
		// The codes themselves, and `any`, are left as typed.
		for (const query of ["lang:ja", "lang:any", "in:ja", "in:any"]) expect(scryfallTermPolicy(query).query).toBe(query);
	});

	test("rarity — the full stop is INSIDE the quotes, which is Scryfall's", () => {
		expect(scryfallTermPolicy("r:notarare e:khm").warnings).toEqual([
			"Invalid expression \u201cr:notarare\u201d was ignored. Unknown rarity \u201cnotarare.\u201d",
		]);
		// A COMPARISON on rarity is ordinary and must survive.
		expect(scryfallTermPolicy("r>=rare e:khm").warnings).toEqual([]);
	});

	test("rarity checks its value under EVERY operator, not only `:`", () => {
		// Rarity is an ordered enum, so `r>rare` is a comparison Scryfall really performs — and it
		// therefore checks the value the same way it does under equality. Anchor `e:khm t:creature`
		// = 151, one request each: all seven of these answer 151 carrying the same sentence, where
		// this port used to answer `400 Failed to parse query` for the five comparisons.
		for (const op of [":", "=", ">", ">=", "<", "<=", "!="]) {
			expect(scryfallTermPolicy(`r${op}notarare e:khm t:creature`).warnings).toEqual([
				`Invalid expression “r${op}notarare” was ignored. Unknown rarity “notarare.”`,
			]);
		}
		// `rarity>=0` is 151 with `Unknown rarity “0.”` — a number is not a rarity either.
		expect(scryfallTermPolicy("rarity>=0 e:khm").warnings).toEqual([
			"Invalid expression “rarity>=0” was ignored. Unknown rarity “0.”",
		]);
		// And the real comparisons still pass through untouched, in both polarities.
		for (const term of ["r>rare", "r<=mythic", "r!=common", "-r>=rare"]) {
			expect(scryfallTermPolicy(`${term} e:khm`).warnings).toEqual([]);
		}
	});

	test("devotion takes one colour repeated, or one hybrid PAIR repeated", () => {
		// Measured against api.scryfall.com 2026-08-16, anchor `e:khm t:creature` = 151.
		const devotion = "Devotion can only match single color or hybrid mana.";
		for (const [value, reason] of [
			["2", devotion],
			["{c}", devotion],
			["{s}", devotion],
			["{x}", devotion],
			["{1}", devotion],
			["{2/r}", devotion],
			["{r/p}", devotion],
			["{w}{u}", devotion],
			["{r}{g}", devotion],
			["rg", devotion],
			["{r}{r/g}", devotion],
			// Not a mana symbol at all — a different sentence, and the echo is the value as
			// written with toUpperCase applied.
			["{p}", "Unknown mana symbols “{P}”."],
			["{}", "Unknown mana symbols “{}”."],
			["notmana", "Unknown mana symbols “NOTMANA”."],
		] as [string, string][]) {
			expect(scryfallTermPolicy(`devotion:${value} e:khm`).warnings).toEqual([
				`Invalid expression “devotion:${value}” was ignored. ${reason}`,
			]);
		}
		// Honored: one colour repeated, one hybrid pair repeated, either brace order, unbraced.
		for (const value of [
			"{r}",
			"{R}",
			"r",
			"{r}{r}",
			"rr",
			"{r}{r}{r}",
			"{r/g}",
			"{g/r}",
			"{r/g}{r/g}",
			"{r/g}{g/r}",
		]) {
			expect(scryfallTermPolicy(`devotion:${value} e:khm`).warnings).toEqual([]);
		}
	});

	test("devotion checks its value in BOTH polarities and under every operator", () => {
		// `-devotion>2` and `-devotion:2` are 151 with the devotion sentence, the same as their
		// positive twins — a VALUE check, not a negation rule. `devotion` is in
		// NEGATION_HONORING_COMPARISONS, which is what lets a negated comparison reach the
		// validator instead of being swallowed as an always-true leaf.
		for (const term of ["devotion:2", "devotion>2", "devotion>=2", "-devotion:2", "-devotion>2"]) {
			expect(scryfallTermPolicy(`${term} e:khm t:creature`).warnings).toEqual([
				`Invalid expression “${term}” was ignored. Devotion can only match single color or hybrid mana.`,
			]);
		}
		expect(scryfallTermPolicy("-devotion>={r}{r} e:khm").warnings).toEqual([]);
	});

	test("oracle id must be a v4 UUID", () => {
		expect(scryfallTermPolicy("oracleid:notauuid e:khm").warnings).toEqual([
			"Invalid expression \u201coracleid:notauuid\u201d was ignored. You must provide a valid v4 UUID.",
		]);
	});

	test("a numeric column asked for a word: ignored under `:`, unsatisfiable under a comparison", () => {
		// Two different Scryfall answers, so two different rules: `q=cmc:notanumber` is the 400 with
		// a warning, and `q=cmc>=notanumber` is the ordinary 404 — the term is HONORED and matches
		// nothing. Dropping the second would have turned `cmc>=notanumber e:khm` into all of
		// Kaldheim where Scryfall answers "no cards".
		expect(scryfallTermPolicy("cmc:notanumber").allIgnored).toBe(true);
		expect(scryfallTermPolicy("pow:notanumber").warnings).toEqual([
			"Invalid expression \u201cpow:notanumber\u201d was ignored. Unknown keyword \u201cpow\u201d.",
		]);
		const comparison = scryfallTermPolicy("cmc>=notanumber e:khm");
		expect(comparison.warnings).toEqual([]);
		expect(comparison.allIgnored).toBe(false);
		expect(comparison.query).toBe("cmc<0 e:khm");
	});
});

describe("regular expressions the pattern cannot be", () => {
	// Scryfall compiles in Ruby and reports Onigmo's sentence; these four were read off live
	// responses. The port's own 503 on this input — a non-JSON body from user text — is what the
	// pre-validation exists to prevent.
	const cases: [string, string][] = [
		["o:/[unclosed/", "brackets [] not balanced."],
		["name:/[a-/", "brackets [] not balanced."],
		["o:/(unclosed/", "parentheses () not balanced."],
		["o:/a)/", "parentheses () not balanced."],
		["o:/a{2,1}/", "invalid repetition count(s)."],
	];
	for (const [q, reason] of cases) {
		test(q, () => {
			expect(scryfallTermPolicy(q).warnings).toEqual([
				`Invalid expression \u201c${q}\u201d was ignored. Invalid regular expression: ${reason}`,
			]);
		});
	}

	test("a pattern that compiles is left alone, escapes and all", () => {
		for (const q of ["o:/\\(this creature/", "name:/\\./ e:khm", "o:/\\+1\\/\\+1/", "cn:/\\d/"]) {
			expect(scryfallTermPolicy(q).warnings).toEqual([]);
			expect(scryfallTermPolicy(q).query).toBe(q);
		}
	});
});

describe("what is left when terms leave", () => {
	test("a group whose every arm went takes its parentheses with it", () => {
		const result = scryfallTermPolicy("(subtype:elf or subtype:goblin) e:war");
		expect(result.query).toBe("e:war");
		expect(result.warnings).toHaveLength(2);
	});

	test("a group that keeps an arm keeps its parentheses", () => {
		expect(scryfallTermPolicy("(subtype:elf t:creature) e:war").query).toBe("(t:creature) e:war");
	});

	test("a connector orphaned by a drop goes too", () => {
		expect(scryfallTermPolicy("t:creature or subtype:elf").query).toBe("t:creature");
		expect(scryfallTermPolicy("subtype:elf or t:creature").query).toBe("t:creature");
	});

	test("every term ignored is the 400 case", () => {
		const result = scryfallTermPolicy("subtype:elf or subtype:goblin");
		expect(result.allIgnored).toBe(true);
		expect(result.warnings).toHaveLength(2);
	});

	test("an empty group is all-ignored even with nothing to warn about", () => {
		expect(scryfallTermPolicy("()").allIgnored).toBe(true);
		expect(scryfallTermPolicy("()").warnings).toEqual([]);
	});

	test("a dangling operator is the bare KEYWORD, searched as a name", () => {
		// Not a dropped term and not a vacuous one: `t:` is `t`, and a bare word is `name:t`.
		// Sixteen live pairs pin it (see danglingOperatorTerm); the ones this asserts are
		// `t: e:khm` = `t e:khm` = 215, `-t: e:khm` = 108, and `t:` alone = `name:t` = 22,261
		// rather than the 400 that "every term was ignored" would produce.
		expect(scryfallTermPolicy("t: e:khm")).toMatchObject({
			query: "name:t e:khm",
			warnings: [],
			allIgnored: false,
		});
		expect(scryfallTermPolicy("-t: e:khm").query).toBe("-name:t e:khm");
		const alone = scryfallTermPolicy("t:");
		expect(alone.allIgnored).toBe(false);
		expect(alone.warnings).toEqual([]);
		expect(alone.query).toBe("name:t");
	});

	test("the operator characters stay on the word for the =-family, and only for it", () => {
		// `t>` = `t<` = `t:` = 215 in Kaldheim; `t=`, `t>=`, `t<=` and `t!=` are all 404, the same
		// answer `name:"t="` gives. The split is measured, not tidied.
		expect(scryfallTermPolicy("t> e:khm").query).toBe("name:t e:khm");
		expect(scryfallTermPolicy("t< e:khm").query).toBe("name:t e:khm");
		expect(scryfallTermPolicy("t= e:khm").query).toBe('name:"t=" e:khm');
		expect(scryfallTermPolicy("t>= e:khm").query).toBe('name:"t>=" e:khm');
		expect(scryfallTermPolicy("t!= e:khm").query).toBe('name:"t!=" e:khm');
	});

	test("a keyword neither side knows is still a bare word once its value is gone", () => {
		// `nonsense:x` is "Unknown keyword"; `nonsense:` is the 404 `q=nonsense` gives, because
		// the term never reaches the keyword table at all.
		expect(scryfallTermPolicy("nonsense: e:khm")).toMatchObject({
			query: "name:nonsense e:khm",
			warnings: [],
		});
		expect(scryfallTermPolicy("cmc: e:khm").query).toBe("name:cmc e:khm");
		expect(scryfallTermPolicy("subtype: e:khm").query).toBe("name:subtype e:khm");
	});
});

describe("colour values Scryfall refuses, and the sentence it refuses them with", () => {
	// The `m` rule reads the WHOLE value, cuts at five characters, and is decided BEFORE the
	// colored-and-colorless contradiction. All three halves are measured: `c:monocolor` spells a
	// `c` next to an `r` AND contains an `m`, and Scryfall answers the `m` sentence.
	const M_RULE: [string, string][] = [
		["c:mono", "no"],
		["c:mm", ""],
		["c:mwu", "uw"],
		["c:mzy", "yz"],
		["c:m1", "1"],
		["c:mono-red", "denor"],
		["c:monocolor", "clnor"],
		["c:monocolored", "cdeln"],
		["c:nephilim", "ehiln"],
		["c:chromatic", "achio"],
		["c:spectrum", "ceprs"],
		["c:prismatic", "acipr"],
	];
	for (const [term, rest] of M_RULE) {
		test(`${term} names ${rest === "" ? "nothing" : rest}`, () => {
			expect(scryfallTermPolicy(`${term} e:khm`).warnings).toEqual([
				`Invalid expression \u201c${term}\u201d was ignored. Using \u201cm\u201d with other colors is no longer supported. Use c>${rest} instead.`,
			]);
		});
	}

	test("the contradiction is what is left when there is no m", () => {
		for (const term of ["c:witch", "c:colorful", "c:wubrgc", "c:blackwhite"]) {
			expect(scryfallTermPolicy(`${term} e:khm`).warnings[0]).toContain("A card cannot be both colored and colorless.");
		}
	});

	test("produces: has no contradiction and a narrower name table", () => {
		// Colorless is a producible VALUE there, so `produces:wubrgc` is honoured and the three
		// WORDS for colorless are not names: `produces:colorless` answers the unknown-letter
		// sentence where `c:colorless` is simply accepted.
		expect(scryfallTermPolicy("produces:colorless e:khm").warnings).toEqual([
			"Invalid expression \u201cproduces:colorless\u201d was ignored. Unknown color \u201ce\u201d",
		]);
		expect(scryfallTermPolicy("produces:brown e:khm").warnings).toEqual([
			"Invalid expression \u201cproduces:brown\u201d was ignored. Unknown color \u201cn\u201d",
		]);
		expect(scryfallTermPolicy("produces:wubrgc e:khm").warnings).toEqual([]);
		expect(scryfallTermPolicy("c:brown e:khm").warnings).toEqual([]);
	});

	test("the names the parser learned are no longer ignored", () => {
		// Every one of these was a warned-and-dropped term until the parser gained
		// COLOR_ALIAS_TO_CODES; `all` is the one this table had to gain alongside it.
		for (const term of ["c:azorius", "id:bant", "ci:yore-tiller", "c:artifice", "c:rainbow", "c:all", "produces:all"]) {
			expect(scryfallTermPolicy(`${term} e:khm`).warnings).toEqual([]);
		}
	});

	test("the colour-COUNT names are silent here, on every operator and every column", () => {
		// These were listed in COLOR_NAMES without a parser spelling — silent here and a 400 from
		// the parser — until COLOR_COUNT_NAMES landed. They must stay silent, because Scryfall
		// honours them: `c:m e:khm` = `c>=2 e:khm` = 44, not an ignored term.
		//
		// `produces:` is in the list too, and still silent, even though the parser refuses a count
		// on that column (Scryfall counts six values there, colorless included). Silent-and-400 is
		// the deliberate posture for a value Scryfall HONOURS and this port cannot yet answer:
		// warning would claim a term was dropped that Scryfall applied, and widening the result.
		for (const term of [
			"c:m",
			"c:gold",
			"c:multicolor",
			"c:multicolour",
			"c:multicolored",
			"c:multicoloured",
			"c=m",
			"c>m",
			"c>=m",
			"c<m",
			"c<=m",
			"c!=m",
			"id:m",
			"ci<m",
			"identity!=gold",
			"produces:m",
			"produces<m",
			"produces<=m",
			"colour:m",
			"colours>=2",
			"commander:m",
			"commander:wu",
			"c:M",
			"c:GOLD",
		]) {
			expect(scryfallTermPolicy(`${term} e:khm`).warnings).toEqual([]);
		}
	});

	test("produces:any is honoured here, and c:any / id:any are still dropped", () => {
		// `any` is a produced_mana name and nothing else. Measured against api.scryfall.com
		// 2026-08-28: `produces:any` = 2,603 = `produces>=1`, so warning would claim a term was
		// dropped that Scryfall applied — while `c:any` on its own answers "All of your terms were
		// ignored" and `t:creature c:any` = `t:creature` = 18,753, so the drop is what Scryfall
		// does there. This port dropped BOTH, which is what made `produces:any` match everything.
		for (const op of [":", "=", ">", ">=", "<", "<=", "!="]) {
			expect(scryfallTermPolicy(`produces${op}any e:khm`).warnings).toEqual([]);
		}
		expect(scryfallTermPolicy("produces:ANY e:khm").warnings).toEqual([]);
		for (const kw of ["c", "color", "colors", "colour", "colours", "ci", "id", "identity", "commander"]) {
			expect(scryfallTermPolicy(`${kw}:any e:khm`).warnings).toEqual([
				`Invalid expression “${kw}:any” was ignored. Unknown color “a”`,
			]);
		}
		// Alone, with nothing left standing: every term ignored, exactly as Scryfall answers it.
		expect(scryfallTermPolicy("c:any").allIgnored).toBe(true);
		expect(scryfallTermPolicy("produces:any").allIgnored).toBe(false);
	});

	test("the identity spellings Scryfall REFUSES are unknown keywords, not colour values", () => {
		// Scryfall's identity vocabulary is a boundary — `id`/`identity`/`ci`/`commander` and
		// nothing else — so these answer "Unknown keyword", NOT a colour complaint. `coloridentity`
		// and `color_identity` are absent on purpose: this parser accepts them (upstream's own
		// spellings) where Scryfall does not, and answering where Scryfall warns costs nobody
		// anything, so they are not listed as unknown here either.
		for (const kw of ["cid", "colouridentity", "commanderidentity"]) {
			const warnings = scryfallTermPolicy(`${kw}:wu e:khm`).warnings;
			expect(warnings).toEqual([`Invalid expression “${kw}:wu” was ignored. Unknown keyword “${kw}”.`]);
		}
	});

	test("m beside another colour still gets the m sentence, on every column", () => {
		// The `m` rule is decided BEFORE the colored-and-colorless contradiction and BEFORE the
		// unknown-letter sentence, and gaining the count names must not move that line: `c:mc`
		// spells a `c` next to an `m` and still answers the `m` sentence, not the contradiction.
		for (const [term, hint] of [
			["c:mw", "c>w"],
			["c:wm", "c>w"],
			["c:mc", "c>c"],
			["c!=mw", "c>w"],
			["id:mw", "id>w"],
			["produces:mw", "produces>w"],
		] as [string, string][]) {
			expect(scryfallTermPolicy(`${term} e:khm`).warnings).toEqual([
				`Invalid expression “${term}” was ignored. Using “m” with other colors is no longer supported. Use ${hint} instead.`,
			]);
		}
	});

	// MEASURED 2026-08-28, one request each, anchor `e:khm` = 323. The hint echoes THE KEYWORD THE
	// USER TYPED — ten spellings, ten different hints — where this port said `c>` for all ten. The
	// `c:` spelling agreed by coincidence, which is why the divergence hid until the value-axis
	// sweep put a colour-count name on the other columns (42 cases).
	const HINT_BY_KEYWORD: [string, string, string][] = [
		["c", "mw", "c>w"],
		["color", "mw", "color>w"],
		["colors", "mw", "colors>w"],
		["colour", "mw", "colour>w"],
		["colours", "mw", "colours>w"],
		["ci", "mw", "ci>w"],
		["id", "mw", "id>w"],
		["identity", "mw", "identity>w"],
		["commander", "mw", "commander>w"],
		["produces", "mw", "produces>w"],
		// the two the sweep actually caught, verbatim off the live responses
		["id", "mono", "id>no"],
		["produces", "nephilim", "produces>ehiln"],
	];
	for (const [keyword, value, hint] of HINT_BY_KEYWORD) {
		test(`${keyword}:${value} hints ${hint}`, () => {
			expect(scryfallTermPolicy(`${keyword}:${value} e:khm`).warnings).toEqual([
				`Invalid expression “${keyword}:${value}” was ignored. Using “m” with other colors is no longer supported. Use ${hint} instead.`,
			]);
		});
	}

	test("the keyword echoed in the hint is LOWERCASED however it was typed", () => {
		// Measured 2026-08-28: `C:MW e:khm` comes back "… Use c>w instead." and `Id:mw` "… Use
		// id>w instead." — the hint is the keyword folded to lower case, never the letters as
		// typed. The WHOLE sentence is asserted now, echo included: this test used to stop at the
		// hint and leave the quoted expression unmeasured, which is exactly where the port was
		// wrong. See "the echoed expression is lower-cased" below for the rule.
		//
		// q=C:MW e:khm  → 200, 323, one warning, verbatim:
		expect(scryfallTermPolicy("C:MW e:khm").warnings).toEqual([
			"Invalid expression “c:mw” was ignored. Using “m” with other colors is no longer supported. Use c>w instead.",
		]);
		// q=Id:mw e:khm → 200, 323, one warning, verbatim:
		expect(scryfallTermPolicy("Id:mw e:khm").warnings).toEqual([
			"Invalid expression “id:mw” was ignored. Using “m” with other colors is no longer supported. Use id>w instead.",
		]);
	});
});

/**
 * THE ANTI-DRIFT ASSERTION.
 *
 * The compat layer's colour-name table and the parser's are one vocabulary, and keeping them as two
 * hand-written lists cost us the same bug twice: `produces:any` (fixed 3288c89) and then all five
 * Strixhaven colleges, which the parser has spelled since 2026-08-16 while the compat table did
 * not — so `c:lorehold e:khm t:creature` answered the UNFILTERED 151 with a warning where Scryfall
 * answers 2, across three columns and seven operators (105 sweep cases).
 *
 * query-terms now DERIVES its table from db-info, so an addition can no longer be missed. What
 * derivation cannot police is the other direction — the parser gaining a name Scryfall REFUSES,
 * which would turn a warning Scryfall emits into a silent answer — so that is what this asserts,
 * name by name, over the whole vocabulary and on every colour column.
 */
describe("the compat colour vocabulary is the parser's colour vocabulary", () => {
	const SET_NAMES = [...COLOR_ALIAS_TO_CODES.keys()];
	const COUNT_NAMES = [...COLOR_COUNT_NAMES];
	const ALL_NAMES = [...SET_NAMES, ...COUNT_NAMES];
	// Only `any` today, and it is produced_mana's alone — see db-info's COLUMN_SCOPED_COUNT_NAMES.
	const PRODUCES_ONLY = [...(COLUMN_SCOPED_COUNT_NAMES.get("produced_mana") ?? [])];
	// `produces:` refuses the WORDS for colorless, because colorless is a producible value there
	// spelled `c`. Derived from the codes, exactly as query-terms derives it.
	const COLORLESS_WORDS = SET_NAMES.filter((n) => COLOR_ALIAS_TO_CODES.get(n) === "c");

	test("every name the parser spells survives the policy on c: and id:, unwarned", () => {
		for (const name of ALL_NAMES) {
			for (const keyword of ["c", "id"]) {
				const verdict = scryfallTermPolicy(`${keyword}:${name} e:khm`);
				expect({ name, keyword, ...verdict }).toMatchObject({ query: `${keyword}:${name} e:khm`, warnings: [] });
			}
		}
	});

	test("every name the compat layer keeps, the parser can actually parse", () => {
		// The half derivation cannot give us: a name kept here that the parser cannot spell is a
		// 400 where Scryfall answers. Both directions are now bonded, not just documented.
		for (const name of ALL_NAMES) {
			for (const keyword of ["c", "id"]) {
				expect(() => parseScryfallQuery(`${keyword}:${name}`)).not.toThrow();
			}
		}
		for (const name of [...ALL_NAMES.filter((n) => !COLORLESS_WORDS.includes(n)), ...PRODUCES_ONLY]) {
			expect(() => parseScryfallQuery(`produces:${name}`)).not.toThrow();
		}
	});

	test("produces: takes the same vocabulary minus the words for colorless, plus its scoped names", () => {
		expect(COLORLESS_WORDS.sort()).toEqual(["brown", "colorless", "colourless"]);
		for (const name of ALL_NAMES.filter((n) => !COLORLESS_WORDS.includes(n))) {
			expect(scryfallTermPolicy(`produces:${name} e:khm`).warnings).toEqual([]);
		}
		for (const name of PRODUCES_ONLY) {
			expect(scryfallTermPolicy(`produces:${name} e:khm`).warnings).toEqual([]);
		}
	});

	test("the scoped names stay scoped: c:any and id:any are still dropped", () => {
		// The one entry the colour columns must NOT gain. `t:creature c:any` = `t:creature` =
		// 18,753 on Scryfall — the term is rejected and dropped, not applied.
		for (const keyword of ["c", "id"]) {
			for (const name of PRODUCES_ONLY) {
				expect(scryfallTermPolicy(`${keyword}:${name} e:khm`).warnings).toEqual([
					`Invalid expression “${keyword}:${name}” was ignored. Unknown color “${[...new Set(name)].sort()[0]}”`,
				]);
			}
		}
	});

	test("the words for colorless are refused on produces: and nowhere else", () => {
		expect(scryfallTermPolicy("produces:colorless e:khm").warnings).toEqual([
			"Invalid expression “produces:colorless” was ignored. Unknown color “e”",
		]);
		expect(scryfallTermPolicy("produces:brown e:khm").warnings).toEqual([
			"Invalid expression “produces:brown” was ignored. Unknown color “n”",
		]);
		expect(scryfallTermPolicy("c:colorless e:khm").warnings).toEqual([]);
		expect(scryfallTermPolicy("c:brown e:khm").warnings).toEqual([]);
	});

	test("the boundary is still a boundary: the names Scryfall refuses are still refused", () => {
		// Derivation must not have widened the table. These came back "Unknown color …" or the `m`
		// sentence live (2026-08-16), and none of them may become a silent answer.
		for (const name of ["yore", "glint", "dune", "ink", "witch", "five", "mono", "nephilim", "chromatic", "guild"]) {
			expect(scryfallTermPolicy(`c:${name} e:khm`).warnings.length).toBe(1);
		}
	});

	// THE FIVE COLLEGES, which is what the derivation was for. Scryfall's counts against
	// `e:khm t:creature` (151 unfiltered), measured 2026-08-28: c:lorehold 2, c:prismari 2,
	// c:quandrix 3, c:silverquill 2, c:witherbloom 4 — and id:lorehold 52, produces:lorehold 5,
	// so the term is honoured on all three columns rather than dropped.
	const COLLEGES: [string, string][] = [
		["lorehold", "rw"],
		["prismari", "ur"],
		["quandrix", "gu"],
		["silverquill", "wb"],
		["witherbloom", "bg"],
	];
	for (const [college, letters] of COLLEGES) {
		test(`${college} resolves on c:, id: and produces:, and spells ${letters}`, () => {
			expect(COLOR_ALIAS_TO_CODES.get(college)).toBe(letters);
			for (const keyword of ["c", "id", "produces"]) {
				for (const op of [":", "=", "!=", "<", "<=", ">", ">="]) {
					const term = `${keyword}${op}${college}`;
					expect({ term, ...scryfallTermPolicy(`${term} e:khm`) }).toMatchObject({
						query: `${term} e:khm`,
						warnings: [],
					});
				}
			}
		});
	}
});

test("a long expression is echoed at 20 characters, ellipsis included", () => {
	// Measured a character at a time: `f:abcdefghijklmnopqr` (19) comes back whole and one more
	// character comes back cut. Only the EXPRESSION is cut — the reason still names the full value.
	expect(scryfallTermPolicy("f:abcdefghijklmnopqr").warnings[0]).toContain("\u201cf:abcdefghijklmnopqr\u201d");
	const cut = scryfallTermPolicy("f:abcdefghijklmnopqrs").warnings[0] as string;
	expect(cut).toContain("\u201cf:abcdefghijklmnopq\u2026\u201d");
	expect(cut).toContain("Unknown game format \u201cabcdefghijklmnopqrs\u201d");
});

describe("the echoed expression is lower-cased, keyword AND value", () => {
	// MEASURED 2026-08-28 against api.scryfall.com, one request per row, anchor `e:khm` = 323 — the
	// exact query is the first column and the assertion is that response's `warnings[0]`, verbatim.
	//
	// `C:MW` alone cannot decide this: both halves are upper-case, so it is equally consistent with
	// a keyword-only downcase and with a whole-expression downcase. The three colour rows below are
	// the separator — `C:mw` and `c:MW` each contradict one of the two readings, and both come back
	// fully lower-cased — and the rows after them show the rule has nothing to do with colour
	// vocabulary: it holds for an unknown keyword, for a quoted string, and for the contents of a
	// regex literal, where case is unambiguously load-bearing to what the value spells.
	//
	// Echoing a downcased value is safe precisely because the term is being reported as IGNORED:
	// this text is display, and the query handed to the parser keeps the user's case (asserted at
	// the bottom of this block).
	const ECHO: [string, string][] = [
		// keyword upper, value lower — contradicts "only the value is downcased"
		[
			"C:mw e:khm",
			"Invalid expression “c:mw” was ignored. Using “m” with other colors is no longer supported. Use c>w instead.",
		],
		// keyword lower, value upper — contradicts "only the keyword is downcased"
		[
			"c:MW e:khm",
			"Invalid expression “c:mw” was ignored. Using “m” with other colors is no longer supported. Use c>w instead.",
		],
		// both upper — the probe that started this, and the one that could not decide it
		[
			"C:MW e:khm",
			"Invalid expression “c:mw” was ignored. Using “m” with other colors is no longer supported. Use c>w instead.",
		],
		[
			"c:MonoColor e:khm",
			"Invalid expression “c:monocolor” was ignored. Using “m” with other colors is no longer supported. Use c>clnor instead.",
		],
		[
			"Id:NePhIlIm e:khm",
			"Invalid expression “id:nephilim” was ignored. Using “m” with other colors is no longer supported. Use id>ehiln instead.",
		],
		// The REASON names a downcased value too, wherever it names one at all — the second half of
		// the same divergence, and invisible to every pre-existing test because they all typed
		// lower-case values.
		["F:NOTAFORMAT e:khm", "Invalid expression “f:notaformat” was ignored. Unknown game format “notaformat”"],
		["R:NotARare e:khm", "Invalid expression “r:notarare” was ignored. Unknown rarity “notarare.”"],
		["R>NotARare e:khm", "Invalid expression “r>notarare” was ignored. Unknown rarity “notarare.”"],
		["Lang:ZZ e:khm", "Invalid expression “lang:zz” was ignored. Unknown language `zz`"],
		// A keyword Scryfall does not know is downcased exactly like one it does.
		["SubType:Eldrazi e:khm", "Invalid expression “subtype:eldrazi” was ignored. Unknown keyword “subtype”."],
		["NotAKeyword:MiXeD e:khm", "Invalid expression “notakeyword:mixed” was ignored. Unknown keyword “notakeyword”."],
		// The negation prefix survives; everything after it is downcased.
		["-SubType:Human e:khm", "Invalid expression “-subtype:human” was ignored. Unknown keyword “-subtype”."],
		[
			"Oracleid:NotAUuid e:khm",
			"Invalid expression “oracleid:notauuid” was ignored. You must provide a valid v4 UUID.",
		],
		[
			"Devotion:XyZ e:khm",
			"Invalid expression “devotion:xyz” was ignored. Devotion can only match single color or hybrid mana.",
		],
		[
			"Cmc:NotANumber e:khm",
			"Invalid expression “cmc:notanumber” was ignored. The value must be a number, or “even”/“odd”",
		],
		// A regex literal's CONTENTS are downcased in the echo — the strongest evidence available
		// that this is a downcase of the TEXT and not a normalization of a case-insensitive
		// vocabulary, since `/[Unclosed/` and `/[unclosed/` are different patterns.
		[
			"O:/[Unclosed/ e:khm",
			"Invalid expression “o:/[unclosed/” was ignored. Invalid regular expression: brackets [] not balanced.",
		],
		[
			"Name:/(Unclosed/ e:khm",
			"Invalid expression “name:/(unclosed/” was ignored. Invalid regular expression: parentheses () not balanced.",
		],
		// Quotes are PRESERVED and the quoted words downcased — the echo is the source text, not a
		// term re-rendered from a parse.
		['SubType:"Big Elf" e:khm', 'Invalid expression “subtype:"big elf"” was ignored. Unknown keyword “subtype”.'],
		// Not an ASCII fold: `É` and `Ä` come back as `é` and `ä`.
		["SubType:ÉLDRÄZI e:khm", "Invalid expression “subtype:éldräzi” was ignored. Unknown keyword “subtype”."],
	];
	for (const [q, warning] of ECHO) {
		test(q, () => {
			expect(scryfallTermPolicy(q).warnings).toEqual([warning]);
		});
	}

	test("the downcase happens BEFORE the 20-character cut", () => {
		// q=F:ABCDEFGHIJKLMNOPQRS e:khm → 200, 323, `warnings[0]` verbatim below: the echo is the
		// LOWER-CASED text cut to 20, and the reason names the full value, also lower-cased.
		expect(scryfallTermPolicy("F:ABCDEFGHIJKLMNOPQRS e:khm").warnings).toEqual([
			"Invalid expression “f:abcdefghijklmnopq…” was ignored. Unknown game format “abcdefghijklmnopqrs”",
		]);
		// THE ORDER IS ONLY OBSERVABLE ON A CODEPOINT THAT CHANGES LENGTH WHEN DOWNCASED, so here is
		// one. `f:İABCDEFGHIJKLMNOPQ` is 20 characters as typed — under truncate-then-downcase it
		// would come back WHOLE — but `İ` (U+0130) downcases to `i` + U+0307, which makes it 21 and
		// pushes it over the cut. q=f:İABCDEFGHIJKLMNOPQ e:khm → 200, 323, and the live warning is
		// the string below character for character: cut after `…mno`, and the reason naming the full
		// 19-character downcased value. Ruby's `String#downcase` and JS's `toLowerCase()` agree on
		// this expansion, and slicing by CODE POINT rather than by UTF-16 unit is what keeps the
		// combining mark from being severed from its `i`.
		expect(scryfallTermPolicy("f:İABCDEFGHIJKLMNOPQ e:khm").warnings).toEqual([
			"Invalid expression “f:i̇abcdefghijklmno…” was ignored. Unknown game format “i̇abcdefghijklmnopq”",
		]);
	});

	test("the 400 all-ignored answer carries the SAME downcased warning", () => {
		// q=C:MW → 400 bad_request, details "All of your terms were ignored.", and a warnings array
		// character-for-character the one `C:MW e:khm` carries on its 200. The two answer shapes
		// format the echo identically, so this cannot be right on one path and wrong on the other.
		const alone = scryfallTermPolicy("C:MW");
		expect(alone.allIgnored).toBe(true);
		expect(alone.warnings).toEqual(scryfallTermPolicy("C:MW e:khm").warnings);
		// q=SubType:Eldrazi → 400, the same details, "Invalid expression “subtype:eldrazi” …".
		const unknown = scryfallTermPolicy("SubType:Eldrazi");
		expect(unknown.allIgnored).toBe(true);
		expect(unknown.warnings).toEqual(["Invalid expression “subtype:eldrazi” was ignored. Unknown keyword “subtype”."]);
	});

	test("the QUERY handed to the parser keeps the user's case", () => {
		// The downcase is display-only, and this is the assertion that keeps it that way. `T:Creature
		// e:khm` is 151 on Scryfall with no `warnings` key at all (measured 2026-08-28), so a term
		// that SURVIVES must reach the parser untouched — `o:` and `name:` values above all.
		expect(scryfallTermPolicy("T:Creature e:khm").warnings).toEqual([]);
		expect(scryfallTermPolicy("T:Creature e:khm").query).toBe("T:Creature e:khm");
		expect(scryfallTermPolicy('o:"Draw A Card" Name:Bolt').query).toBe('o:"Draw A Card" Name:Bolt');
		// And a survivor keeps its case even when a sibling is dropped and downcased in the warning.
		const mixed = scryfallTermPolicy('C:MW o:"Draw A Card"');
		expect(mixed.query).toBe('o:"Draw A Card"');
		expect(mixed.warnings[0]).toContain("“c:mw”");
	});
});

describe("parentheses that do not balance", () => {
	// Scryfall has its own sentence for the commonest search-box typo, and gives it for a stray
	// opener and a stray closer alike (measured 2026-08-16 on `e:khm (t:god`, `e:khm t:god)`, `(`).
	for (const q of ["e:khm (t:god", "e:khm t:god)", "(", ")", "((t:god)"]) {
		test(q, () => {
			expect(scryfallTermPolicy(q).unclosedParens).toBe(true);
		});
	}

	test("a parenthesis inside a string, a pattern or a mana symbol is not a parenthesis", () => {
		for (const q of ['name:"(a"', "o:/\\(this creature/", "(t:creature or t:land) e:khm", "m:{2}{R}"]) {
			expect(scryfallTermPolicy(q).unclosedParens).toBe(false);
		}
	});
});

/**
 * THE WHOLE REGEX SURFACE, one row per search alias `DB_COLUMNS` carries.
 *
 * Generated from a probe of api.scryfall.com on 2026-08-28 — every one of the 80 spellings, one
 * request each, `<alias>:/pattern/` with a pattern that means something on that column — and from
 * the Scryfall docs page the probe agrees with:
 * <https://scryfall.com/docs/regular-expressions> grants a regex to `type:`/`t:`, `oracle:`/`o:`,
 * `flavor:`/`ft:` and `name:` and to nothing else.
 *
 * FOUR OUTCOMES, and this table is how they are told apart:
 *
 *  1. BOTH ANSWER. `name:/^Ancient/` 38 = 38, `t:/creature/` 18,753 = 18,753,
 *     `o:/^whenever/` 6,255 = 6,255 on all four oracle spellings, `ft:/^the /` 2,423 / 2,451
 *     (the 28 are a corpus-vintage difference, not a dialect one).
 *  2. SCRYFALL ANSWERS, THIS PORT DID NOT. `st:/^exp/ t:goblin` and `date:/199/ t:goblin` are 563
 *     there and were `400 Failed to parse query` here; `kw:/^fly/ t:goblin` is 563 there and was
 *     404 here — the term having silently become the keyword `fly`. Fixed: the whole family is
 *     ignored-and-warned now, in Scryfall's own words.
 *  3. BOTH REJECT. Every `Unknown keyword` row below: `types`, `subtype`, `subtypes`,
 *     `color_identity`, `coloridentity`, `oracle_tags`, `art_tags` are not Scryfall keywords at
 *     all, so neither side ever reaches the regex question.
 *  4. SCRYFALL IS NOT RUNNING A REGEX. The colour and mana columns read `/…/` as part of the
 *     VALUE: `c:/w/` is 7,105 = `c:w`, `c:/wu/` is 718 = `c:wu`, `id:/w/` 7,993,
 *     `produces:/g/` 1,274, and `mana:/p/ mv=1` is 9 — every one Phyrexian, identical to
 *     `mana:/\smp/ mv=1`. Matching those means teaching the colour and mana value lexers to skip
 *     a `/`, which upstream's grammar does not do; they keep this port's sentence and are NOT
 *     changed here.
 *
 * A FIFTH, which is this port's own and deliberate: the rows under "answered here, warned by
 * Scryfall" are a SUPERSET. `a:/^rebecca/` 170, `s:/^kh/` 442, `cn:/^1/` 17,483,
 * `layout:/^trans/` 401, `border:/^black/` 32,817, `wm:/^az/` 107 — every string column the
 * engine stores takes a pattern (#907), and Scryfall answers each of those
 * `Unknown regular expression keyword`.
 */
describe("the regex surface, alias by alias", () => {
	/** `<alias>:/…/` spellings the policy KEEPS, with what the engine then does with them. */
	const KEPT: Record<string, string> = {
		// Scryfall's own four columns — outcome 1.
		name: "name:/^Ancient/",
		type: "type:/creature/",
		t: "t:/creature/",
		oracle: "oracle:/^whenever/",
		o: "o:/^whenever/",
		fo: "fo:/^whenever/",
		fulloracle: "fulloracle:/^whenever/",
		flavor: "flavor:/^the /",
		ft: "ft:/^the /",
		// This port's superset: the other string columns the engine stores.
		artist: "artist:/^rebecca/",
		a: "a:/^rebecca/",
		set: "set:/^kh/",
		s: "s:/^kh/",
		e: "e:/^kh/",
		number: "number:/^1/",
		cn: "cn:/^1/",
		layout: "layout:/^trans/",
		border: "border:/^black/",
		watermark: "watermark:/^guild/",
		wm: "wm:/^guild/",
		// PLAIN LITERALS on a collection column, which never reach a regex engine at all:
		// `lowerLiteralRegexes` has already turned them into the substring they spell, and the
		// answers are real (`is:/promo/` 6,126, `kw:/flying/` 3,285, `st:/expansion/` 24,741,
		// `frame:/1997/` 6,750, `otag:/removal/` 6,430, `art:/dragon/` 1,149). Scryfall drops
		// each of these; removing a working answer to match a warning buys a searcher nothing.
		frame: "frame:/1997/",
		keyword: "keyword:/flying/",
		kw: "kw:/flying/",
		otag: "otag:/removal/",
		oracletag: "oracletag:/removal/",
		function: "function:/removal/",
		art: "art:/dragon/",
		atag: "atag:/dragon/",
		arttag: "arttag:/dragon/",
		is: "is:/promo/",
		// Same column class as `is:`, same call: `in:/pap/ t:goblin` is dropped there (563, the
		// anchor, with `Unknown regular expression keyword “in”.` — 2026-09-04) and a plain literal
		// lowers to `in:pap` here, which answers where Scryfall refuses; the real regex is dropped
		// with Scryfall's sentence below.
		in: "in:/paper/",
		has: "has:/promo/",
		not: "not:/promo/",
		settype: "settype:/expansion/",
		st: "st:/expansion/",
		set_type: "set_type:/expansion/",
		// Outcome 4, now ANSWERED rather than merely kept. The colour family reads the slashes as
		// ordinary value characters and the mana family runs a real regex on the cost string;
		// either way the term survives the policy AND the parser, and the counts agree with
		// api.scryfall.com 2026-08-28: `c:/w/` 7,105 (= `c:w`), `c:/wu/` 718, `id:/w/` 7,993,
		// `produces:/g/` 1,274, `mana:/p/ mv=1` 9. These ten rows sat in DROPPED until the value
		// lexers learned the slash form, each pinned to `Unknown color “/”` — a sentence Scryfall
		// never says, naming a character that is not a colour question.
		color: "color:/w/",
		colors: "colors:/w/",
		colour: "colour:/w/",
		colours: "colours:/w/",
		c: "c:/w/",
		id: "id:/w/",
		identity: "identity:/w/",
		ci: "ci:/w/",
		commander: "commander:/w/",
		produces: "produces:/g/",
		mana: "mana:/p/",
		m: "m:/p/",
	};

	/** `<alias>:/…/` spellings the policy DROPS, with the exact sentence Scryfall answers. */
	const DROPPED: Record<string, [query: string, reason: string]> = {
		// Outcome 3 — not Scryfall keywords. The regex value still picks the sentence (measured
		// 2026-12-27): `Unknown regular expression keyword`, where `subtype:goblin` is `Unknown keyword` — but never
		// for a keyword with an underscore.
		subtype: ["subtype:/goblin/", "Unknown regular expression keyword \u201csubtype\u201d."],
		subtypes: ["subtypes:/goblin/", "Unknown regular expression keyword \u201csubtypes\u201d."],
		types: ["types:/creature/", "Unknown regular expression keyword \u201ctypes\u201d."],
		color_identity: ["color_identity:/w/", "Unknown keyword \u201ccolor_identity\u201d."],
		coloridentity: ["coloridentity:/w/", "Unknown regular expression keyword \u201ccoloridentity\u201d."],
		oracle_tags: ["oracle_tags:/draw/", "Unknown keyword \u201coracle_tags\u201d."],
		art_tags: ["art_tags:/dragon/", "Unknown keyword \u201cart_tags\u201d."],
		// Outcome 4, the FAILURE half — the delimiters are stripped before the value is judged, so
		// the letter named is the one inside them. Both sentences measured 2026-08-28: `c:/xyz/`
		// answers `Invalid expression “c:/xyz/” was ignored. Unknown color “x”`, echoing the term
		// WITH its slashes and naming the colour from WITHOUT them, exactly as `c:xyz` does.
		colorbad: ["c:/xyz/", "Unknown color \u201cx\u201d"],
		identitybad: ["id:/xyz/", "Unknown color \u201cx\u201d"],
		producesbad: ["produces:/xyz/", "Unknown color \u201cx\u201d"],
		// ...and the two spellings whose VALUE sentence Scryfall gives verbatim, per spelling.
		oracle_id: ["oracle_id:/^0000/", "You must provide a valid v4 UUID."],
		// The printing-id keywords split by spelling the same way (measured 2026-10-03:
		// `scryfall_id:/860aa0fe/` and `illustration_id:/9e42/` answer the UUID sentence).
		scryfall_id: ["scryfall_id:/^0000/", "You must provide a valid v4 UUID."],
		illustration_id: ["illustration_id:/^0/", "You must provide a valid v4 UUID."],
		// THE VALUE VALIDATOR GETS THERE FIRST on these three, even for a plain-literal pattern
		// that the parser would happily lower — `/ja/` is not a language and `/abcd/` is not a
		// UUID, so the term is dropped before the regex question is asked. Scryfall drops them
		// too and says `Unknown regular expression keyword …` instead; the OUTCOME is identical
		// and only the sentence differs, so this port keeps the sentence it can justify.
		lang: ["lang:/ja/", "Unknown language `/ja/`"],
		language: ["language:/ja/", "Unknown language `/ja/`"],
		oracleid: ["oracleid:/abcd/", "You must provide a valid v4 UUID."],
		scryfallid: ["scryfallid:/abcd/", "You must provide a valid v4 UUID."],
		illustrationid: ["illustrationid:/ab/", "You must provide a valid v4 UUID."],
		// Outcome 2, now fixed — a real pattern on a column with no regex path. Every sentence
		// below was read off api.scryfall.com; `st:` and `date:` were `400 Failed to parse query`
		// here before this rule, and the collection columns silently answered a DIFFERENT query.
		cmc: ["cmc:/1/", "Unknown regular expression keyword \u201ccmc\u201d."],
		mv: ["mv:/1/", "Unknown regular expression keyword \u201cmv\u201d."],
		manavalue: ["manavalue:/1/", "Unknown regular expression keyword \u201cmanavalue\u201d."],
		power: ["power:/1/", "Unknown regular expression keyword \u201cpower\u201d."],
		pow: ["pow:/1/", "Unknown regular expression keyword \u201cpow\u201d."],
		toughness: ["toughness:/1/", "Unknown regular expression keyword \u201ctoughness\u201d."],
		tou: ["tou:/1/", "Unknown regular expression keyword \u201ctou\u201d."],
		// Both read off `<kw>:/1/ t:goblin`, 561 with the warning (2026-10-03).
		pt: ["pt:/1/", "Unknown regular expression keyword \u201cpt\u201d."],
		powtou: ["powtou:/1/", "Unknown regular expression keyword \u201cpowtou\u201d."],
		loyalty: ["loyalty:/3/", "Unknown regular expression keyword \u201cloyalty\u201d."],
		loy: ["loy:/3/", "Unknown regular expression keyword \u201cloy\u201d."],
		devotion: ["devotion:/u/", "Unknown regular expression keyword \u201cdevotion\u201d."],
		usd: ["usd:/1/", "Unknown regular expression keyword \u201cusd\u201d."],
		eur: ["eur:/1/", "Unknown regular expression keyword \u201ceur\u201d."],
		tix: ["tix:/1/", "Unknown regular expression keyword \u201ctix\u201d."],
		rarity: ["rarity:/rare/", "Unknown regular expression keyword \u201crarity\u201d."],
		r: ["r:/rare/", "Unknown regular expression keyword \u201cr\u201d."],
		format: ["format:/modern/", "Unknown regular expression keyword \u201cformat\u201d."],
		f: ["f:/modern/", "Unknown regular expression keyword \u201cf\u201d."],
		legal: ["legal:/modern/", "Unknown regular expression keyword \u201clegal\u201d."],
		banned: ["banned:/modern/", "Unknown regular expression keyword \u201cbanned\u201d."],
		restricted: ["restricted:/modern/", "Unknown regular expression keyword \u201crestricted\u201d."],
		date: ["date:/199/", "Unknown regular expression keyword \u201cdate\u201d."],
		year: ["year:/199/", "Unknown regular expression keyword \u201cyear\u201d."],
		// `game:` takes the regex sentence and NOT its own `Unknown game` one, which is why
		// dateValueReason's sibling check is ordered after regexKeywordReason rather than before it:
		// measured 2026-09-03, `game:/^pap/ t:goblin` is 563 there carrying
		// `Unknown regular expression keyword “game”.`
		game: ["game:/^pap/", "Unknown regular expression keyword \u201cgame\u201d."],
		// The x68 keywords, each read off `<kw>:/\u2026/ e:khm` (305 with the warning, 2026-10-03).
		// `edition` is NOT given the regex path its siblings `set`/`s`/`e` were widened with: it is
		// a new spelling here, so it starts at Scryfall's answer (`edition:/khm/ t:god` is 95
		// carrying the sentence). A real pattern is used because a plain literal is lowered.
		edition: ["edition:/^kh/", "Unknown regular expression keyword \u201cedition\u201d."],
		collector: ["collector:/1/", "Unknown regular expression keyword \u201ccollector\u201d."],
		collectornumber: ["collectornumber:/1/", "Unknown regular expression keyword \u201ccollectornumber\u201d."],
		edhrec: ["edhrec:/1/", "Unknown regular expression keyword \u201cedhrec\u201d."],
		edhrecrank: ["edhrecrank:/1/", "Unknown regular expression keyword \u201cedhrecrank\u201d."],
		edhrec_rank: ["edhrec_rank:/1/", "Unknown regular expression keyword \u201cedhrec_rank\u201d."],
		usdfoil: ["usdfoil:/1/", "Unknown regular expression keyword \u201cusdfoil\u201d."],
		// The external ids and `stamp` take the sentence for a PLAIN-LITERAL pattern too
		// (`mtgoid:/87321/ e:khm`, `arenaid:/75036/ e:khm`, `tcgplayerid:/230675/ e:khm`,
		// `multiverseid:/503605/ e:khm` and `stamp:/oval/ e:khm` are each 305 carrying it): they are
		// new keywords here and have no lowered-literal answer to keep.
		...Object.fromEntries(
			[
				"mtgoid",
				"mtgo_id",
				"mtgo",
				"arenaid",
				"arena_id",
				"arena",
				"tcgplayerid",
				"tcgplayer_id",
				"tcgplayer",
				"multiverseid",
				"multiverse_id",
				"multiverse",
			].map((kw) => [kw, [`${kw}:/1/`, `Unknown regular expression keyword \u201c${kw}\u201d.`]]),
		),
		stamp: ["stamp:/oval/", "Unknown regular expression keyword \u201cstamp\u201d."],
		// `lore:/jace/ e:khm` is 305 carrying the sentence (2026-10-04), however plain the pattern.
		lore: ["lore:/jace/", "Unknown regular expression keyword \u201clore\u201d."],
		// `cheapest:/usd/ e:khm` is 305 carrying the sentence (2026-10-04).
		cheapest: ["cheapest:/usd/", "Unknown regular expression keyword \u201ccheapest\u201d."],
		// The six counts: `artists:/1/ e:khm` is 305 carrying the sentence; numeric columns all.
		...Object.fromEntries(
			["prints", "sets", "paperprints", "papersets", "illustrations", "artists"].map((kw) => [
				kw,
				[`${kw}:/1/`, `Unknown regular expression keyword \u201c${kw}\u201d.`],
			]),
		),
	};

	/**
	 * The rows above cover a PLAIN-LITERAL pattern on the collection columns; these are the same
	 * columns asked a pattern that needs a real engine, which is the shape that was answering a
	 * different query. Scryfall drops all of them with the same sentence.
	 */
	const DROPPED_ONLY_WHEN_REAL: [query: string, reason: string][] = [
		["kw:/^fly/", "Unknown regular expression keyword \u201ckw\u201d."],
		["keyword:/^fly/", "Unknown regular expression keyword \u201ckeyword\u201d."],
		["otag:/^remov/", "Unknown regular expression keyword \u201cotag\u201d."],
		["function:/^remov/", "Unknown regular expression keyword \u201cfunction\u201d."],
		["art:/^drag/", "Unknown regular expression keyword \u201cart\u201d."],
		["is:/^prom/", "Unknown regular expression keyword \u201cis\u201d."],
		["has:/^prom/", "Unknown regular expression keyword \u201chas\u201d."],
		["not:/^prom/", "Unknown regular expression keyword \u201cnot\u201d."],
		["in:/^pap/", "Unknown regular expression keyword \u201cin\u201d."],
		["frame:/^199/", "Unknown regular expression keyword \u201cframe\u201d."],
		["lang:/^ja/", "Unknown regular expression keyword \u201clang\u201d."],
		["oracleid:/^0000/", "Unknown regular expression keyword \u201coracleid\u201d."],
		["scryfallid:/^860a/", "Unknown regular expression keyword \u201cscryfallid\u201d."],
		["illustrationid:/^9/", "Unknown regular expression keyword \u201cillustrationid\u201d."],
		["st:/^exp/", "Unknown regular expression keyword \u201cst\u201d."],
		["settype:/^exp/", "Unknown regular expression keyword \u201csettype\u201d."],
		// The one spelling that gets a VALUE sentence instead — Scryfall's own split.
		["set_type:/^exp/", "Unknown set type \u201c/^exp/\u201d"],
	];

	for (const [alias, term] of Object.entries(KEPT)) {
		test(`${alias}: keeps a regex`, () => {
			const result = scryfallTermPolicy(`${term} t:goblin`);
			expect(result.query).toBe(`${term} t:goblin`);
			expect(result.warnings).toEqual([]);
		});
	}

	for (const [alias, [term, reason]] of Object.entries(DROPPED)) {
		test(`${alias}: a regex is ignored and named`, () => {
			const result = scryfallTermPolicy(`${term} t:goblin`);
			expect(result.query).toBe("t:goblin");
			expect(result.warnings).toEqual([`Invalid expression \u201c${term}\u201d was ignored. ${reason}`]);
		});
	}

	/**
	 * `mana:/…/` is a regex and `mana>=/…/` is not, so the delimiters are a VALUE error on every
	 * operator but `:` and `=`. Both sentences read off api.scryfall.com 2026-08-28 — and the two
	 * differ in WHAT they echo, which is the evidence that Scryfall's lexer consumed the `{R}` and
	 * choked on the leftover rather than rejecting the whole value.
	 */
	const MANA_SLASH_BY_OPERATOR: [query: string, reason: string | null][] = [
		["mana:/p/", null], // 9 at mv=1, every one Phyrexian
		["mana=/{r}/", null], // 6,853, exactly mana:/{r}/
		["m:/p/", null],
		["mana!=/^tap/", "Unknown mana symbols \u201c/^TAP/\u201d."],
		["mana>=/{r}/", "Unknown mana symbols \u201c//\u201d."],
		// `devotion` shares the parser class and gets the regex-KEYWORD sentence instead, which is
		// why the alias set is part of the rule rather than a guard on it.
		["devotion:/r/", "Unknown regular expression keyword \u201cdevotion\u201d."],
	];

	for (const [term, reason] of MANA_SLASH_BY_OPERATOR) {
		test(`${term}: ${reason === null ? "kept" : "ignored and named"}`, () => {
			const result = scryfallTermPolicy(`${term} t:goblin`);
			if (reason === null) {
				expect(result.query).toBe(`${term} t:goblin`);
				expect(result.warnings).toEqual([]);
				return;
			}
			expect(result.query).toBe("t:goblin");
			expect(result.warnings).toEqual([`Invalid expression \u201c${term}\u201d was ignored. ${reason}`]);
		});
	}

	for (const [term, reason] of DROPPED_ONLY_WHEN_REAL) {
		test(`${term} needs an engine, so it is ignored and named`, () => {
			const result = scryfallTermPolicy(`${term} t:goblin`);
			expect(result.query).toBe("t:goblin");
			expect(result.warnings).toEqual([`Invalid expression \u201c${term}\u201d was ignored. ${reason}`]);
		});
	}

	test("every alias in the vocabulary is classified", () => {
		const classified = new Set([...Object.keys(KEPT), ...Object.keys(DROPPED)]);
		const missing = [...new Set(DB_COLUMNS.flatMap((c) => c.searchAliases))].filter((a) => !classified.has(a));
		expect(missing).toEqual([]);
	});
});

/**
 * The two operators this port could not read at all, now that it can — every row measured against
 * api.scryfall.com on 2026-09-03 with the anchor `e:khm` = 323, so a KEPT term is one Scryfall
 * honored and a DROPPED one is a term it ignored with exactly this sentence.
 */
describe("game:, and a set code where a date goes", () => {
	const policy = (query: string) => scryfallTermPolicy(query);
	const dropped = (query: string, term: string, reason: string) => {
		const result = policy(`${query} e:khm`);
		expect(result.query).toBe("e:khm");
		expect(result.warnings).toEqual([`Invalid expression \u201c${term}\u201d was ignored. ${reason}`]);
	};

	test("game: is honored now — it left SCRYFALL_ONLY_KEYWORDS when the importer got the data", () => {
		for (const value of ["paper", "arena", "mtgo", "astral", "sega"]) {
			const result = policy(`game:${value} e:khm`);
			expect(result.query).toBe(`game:${value} e:khm`);
			expect(result.warnings).toEqual([]);
		}
		// And it parses, which is the half that was `400 Failed to parse query` before.
		expect(() => parseScryfallQuery("game:paper")).not.toThrow();
	});

	test("an unknown game is ignored and named, in backticks and lower-cased", () => {
		// `game:nonsense` comes back ``Unknown game `nonsense` `` — backticks, like `lang:`, not the
		// curly quotes `f:` and `r:` use. `game:PROMO` names `promo` and echoes the expression
		// lower-cased too, which is the same downcase every other value sentence takes.
		dropped("game:nonsense", "game:nonsense", "Unknown game `nonsense`");
		dropped("game:PROMO", "game:promo", "Unknown game `promo`");
	});

	test("a comparison on game: is honored and matches nothing, as it is for every text column", () => {
		// `game>=paper e:khm t:god` is 404 there where `game=paper e:khm t:god` is 12.
		expect(policy("game>=paper e:khm t:god").query).toBe("cmc<0 e:khm t:god");
		expect(policy("game=paper e:khm").query).toBe("game=paper e:khm");
	});

	test("the tag underneath game: is this port's own spelling, so it is dropped here", () => {
		// `is:game_paper` reaches the same rows as `game:paper` and Scryfall has no equivalent —
		// same class as `subtype:`. All three spellings take one sentence there: `is:nonsense`,
		// `has:nonsense` and `not:nonsense` each answer `Checking if cards are “nonsense” is not
		// supported`.
		for (const alias of ["is", "has", "not"]) {
			dropped(
				`${alias}:game_paper`,
				`${alias}:game_paper`,
				"Checking if cards are \u201cgame_paper\u201d is not supported",
			);
		}
		// ...and the spelling Scryfall DOES know is untouched, because this scan reads the raw query
		// text and the rewrite that turns one into the other happens later, inside the parser.
		expect(policy("game:paper e:khm").query).toBe("game:paper e:khm");
	});

	test("a set code is a date value, and survives the scan", () => {
		for (const term of ["date>=hob", "date:hob", "date<hob", 'date>="hob"', "date>=HOB", "date>=40k"]) {
			const result = policy(`${term} e:khm`);
			expect(result.query).toBe(`${term} e:khm`);
			expect(result.warnings).toEqual([]);
		}
	});

	test("a value that is neither a date nor a set code is ignored and named", () => {
		dropped("date>=zzzz", "date>=zzzz", "Invalid date or unknown set code \u201czzzz\u201d");
		// The sentence names the value lower-cased, and the echo is lower-cased with it.
		dropped("date>=ZZZZ", "date>=zzzz", "Invalid date or unknown set code \u201czzzz\u201d");
		// NOT zero-padded, so Scryfall never reads it as a date and falls through to the set table.
		dropped("date:2021-2", "date:2021-2", "Invalid date or unknown set code \u201c2021-2\u201d");
		dropped("date:99", "date:99", "Invalid date or unknown set code \u201c99\u201d");
		dropped("date:20210205", "date:20210205", "Invalid date or unknown set code \u201c20210205\u201d");
		dropped("date:2021-", "date:2021-", "Invalid date or unknown set code \u201c2021-\u201d");
	});

	/**
	 * THE ONE DATE RULE THAT HAS TO RUN BEFORE THE NEGATION STRIP. `-date>=zzzz` is dropped exactly
	 * as its unnegated twin is, and the warning echoes the MINUS with it — where every other
	 * negated comparison this file knows is either honored or replaced without a word.
	 */
	test("a negated date value is dropped too, echoing the minus", () => {
		dropped("-date>=zzzz", "-date>=zzzz", "Invalid date or unknown set code \u201czzzz\u201d");
		// The strip itself still happens for a value Scryfall can read.
		expect(policy("-date>=hob e:khm").query).toBe("date>=hob e:khm");
	});

	/**
	 * `date:2021-13` is a THIRD sentence there — `Invalid date “2021-13”`, without the set-code half
	 * — because the SHAPE parsed and only the month was out of range, and `date:2021-02-30` is a
	 * fourth answer again (404, honored and matching nothing). Both were `400 Failed to parse
	 * query` here until 2026-10-04; neither takes the set-code sentence above. The rest of both
	 * rules is pinned in scryfall-value-warnings.test.ts.
	 */
	test("a date-SHAPED value never takes the set-code sentence", () => {
		dropped("date:2021-13", "date:2021-13", "Invalid date “2021-13”");
		expect(policy("date:2021-02-30 e:khm").query).toBe("cmc<0 e:khm");
		expect(policy("date:2021-02-30 e:khm").warnings).toEqual([]);
	});
});

describe("a keyword Scryfall honors is never called unknown", () => {
	// Probed 2026-10-03 as `<keyword>:<value> e:khm t:god` (12 cards): each of these is HONORED on
	// api.scryfall.com — the count moves, or it is a plain 404 with no warnings — and each was being
	// dropped here with `Unknown keyword`, answering wider than Scryfall under a sentence that says
	// Scryfall would have ignored it too. They are left for the parser to refuse instead.
	//
	// The list shrinks as x68 answers them (tests/routes/scryfall-keywords-x68.test.ts): `edition`,
	// `edhrec`, `collector` and `collectornumber` are spellings of columns the parser had; the four
	// external ids, `usdfoil` and `stamp` read fields the store already held; and the six counts
	// (`prints`, `sets`, `paperprints`, `papersets`, `illustrations`, `artists`) are stored since
	// generation 58; `block`/`b` are rewritten into the sets of the block; `lore` is answered by the
	// engine since x71 and `cheapest` from store generation 61
	// (tests/routes/scryfall-keywords-x71.test.ts). What is left is listed, with the reason for
	// each, at SCRYFALL_ONLY_KEYWORDS.
	const HONORED_THERE = [
		// One of the five that were already here. `new:art` stood for `new:` until the store answered
		// it (generation 85) and `new:artist` after it, until generation 94 copied Scryfall's list —
		// tests/routes/scryfall-new-x72. `cube:` is membership of lists no bulk file holds.
		"cube:vintage",
	];

	test.each(HONORED_THERE)("%s is kept, unwarned, and the parser refuses the query", (term) => {
		const result = scryfallTermPolicy(`${term} e:khm t:god`);
		expect(result.warnings).toEqual([]);
		expect(result.query).toBe(`${term} e:khm t:god`);
		expect(() => parseScryfallQuery(result.query)).toThrow();
	});

	test("under a comparison they are honored-and-empty, as before", () => {
		expect(scryfallTermPolicy("cube>=5000 e:khm").query).toBe("cmc<0 e:khm");
	});

	test("`direct:` is the opposite case: Scryfall does not know it, so it is ignored and warned", () => {
		const result = scryfallTermPolicy("direct:x e:khm t:god");
		expect(result.query).toBe("e:khm t:god");
		expect(result.warnings).toEqual(["Invalid expression “direct:x” was ignored. Unknown keyword “direct”."]);
	});

	test("`cardmarketid:` and `flavorname:` really are unknown there", () => {
		for (const term of ["cardmarketid:1", "flavorname:x"]) {
			expect(scryfallTermPolicy(`${term} e:khm t:god`).warnings).toHaveLength(1);
		}
	});
});

describe("a slash between terms is no term", () => {
	// api.scryfall.com 2026-10-04: `fire // ice` (a double-faced card's pasted name) is `fire ice`'s
	// 4, `fire /` is `fire`'s 324 and `t:goblin /` is `t:goblin`'s 561 — each with an ABSENT
	// `warnings` key — and `/` or `//` alone is the 400 "All of your terms were ignored.". Both
	// parsers skip a stray slash themselves; the policy is what keeps a lone one from standing as a
	// term of its own, and from emptying nothing.
	test("a lone slash piece is dropped silently, wherever it stands", () => {
		for (const [query, kept] of [
			["fire // ice", "fire ice"],
			["fire / ice", "fire ice"],
			["fire /", "fire"],
			["/ fire", "fire"],
			["t:goblin /", "t:goblin"],
			["(fire // ice) t:instant", "(fire ice) t:instant"],
			["fire / or ice", "fire or ice"],
			["fire or /", "fire"],
		] as const) {
			const result = scryfallTermPolicy(query);
			expect(result.query).toBe(kept);
			expect(result.warnings).toEqual([]);
			expect(result.allIgnored).toBe(false);
		}
	});

	test("a query of nothing else is the 400 an emptied query is", () => {
		for (const query of ["/", "//", "/ //", "(/)"]) {
			expect(scryfallTermPolicy(query).allIgnored).toBe(true);
		}
	});

	test("a slash glued to a term is the parser's, and the policy leaves the query alone", () => {
		for (const query of [
			"fire//ice",
			"name:colossus//dark",
			"name:fire/ice",
			"o:1/1",
			"!lightning/bolt",
			"/fire",
			"name:/^x$/ e:khm",
		]) {
			const result = scryfallTermPolicy(query);
			expect(result.query).toBe(query);
			expect(result.warnings).toEqual([]);
			expect(parseScryfallQuery(result.query)).toBeDefined();
		}
	});
});
