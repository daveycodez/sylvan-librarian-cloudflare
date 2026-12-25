/**
 * titlecase() against CPython, and against patterns that spell Python's Unicode classes out.
 *
 * Its own patterns are ASCII and read a stand-in for the text, which costs V8 ~3.5ms less on the
 * first accented name (src/parser/titlecase.ts). The two have to be the same function.
 */

import { describe, expect, test } from "bun:test";
import {
	ALPHA_ADD,
	ALPHA_DEL,
	CASE_IGNORABLE_ADD,
	CASE_IGNORABLE_DEL,
	CASED_ADD,
	CASED_DEL,
} from "../../src/parser/py-unicode-data";
import { collateName, isAlnumChar, isAlphaCp, isCased, isCaseIgnorable, pyLower } from "../../src/parser/pystr";
import { titlecase } from "../../src/parser/titlecase";
import { referenceTitlecase } from "./titlecase-reference";

/** [input, titlecase(input)] from CPython 3.13, titlecase 2.4.1, no `regex` package installed. */
const PYTHON: ReadonlyArray<readonly [string, string]> = [
	["bolt", "Bolt"],
	["lightning bolt", "Lightning Bolt"],
	["LIGHTNING BOLT", "Lightning Bolt"],
	["sword of the ages", "Sword of the Ages"],
	["SWORD OF THE AGES", "Sword of the Ages"],
	["of the", "Of The"],
	["the", "The"],
	["an offer you can't refuse", "An Offer You Can't Refuse"],
	["jace, the mind sculptor", "Jace, the Mind Sculptor"],
	["circle of protection: the red", "Circle of Protection: The Red"],
	["who/what/when/where/why", "Who/What/When/Where/Why"],
	["fire // ice", "Fire // Ice"],
	["wear // tear", "Wear // Tear"],
	["and/or", "And/Or"],
	["will-o'-the-wisp", "Will-O'-the-Wisp"],
	["man-o'-war", "Man-O'-War"],
	["in-the-money", "In-the-Money"],
	["d'avenant archer", "d'Avenant Archer"],
	["l'arc de triomphe", "l'Arc De Triomphe"],
	["o'brien", "O'Brien"],
	["O'NEIL", "O'NEIL"],
	["dol's", "Dol's"],
	["mcdonald", "McDonald"],
	["MCDONALD", "McDonald"],
	["Mc", "Mc"],
	["mcmcdonald", "McMcDonald"],
	["mc-the of", "Mc-the Of"],
	["kev mckay", "Kev McKay"],
	["mr. orfeo, the boulder", "Mr. Orfeo, the Boulder"],
	["mr", "Mr"],
	["MRS", "MRS"],
	["dr", "Dr"],
	["dR", "DR"],
	["dr. julius jumblemorph", "Dr. Julius Jumblemorph"],
	["r.o.b.", "r.o.b."],
	["U.S.", "U.S."],
	["u.s.", "u.s."],
	["B.F.M.", "B.F.M."],
	["u.n.i.t. the", "u.n.i.t. The"],
	["iPod", "iPod"],
	["eBay of", "eBay Of"],
	["IBM", "Ibm"],
	["hydr", "Hydr"],
	["xyz", "Xyz"],
	["bc", "Bc"],
	["b.f.m. (big furry monster)", "b.f.m. (Big Furry Monster)"],
	['(the) "of"', '(The) "Of"'],
	['"the"', '"The"'],
	["the_", "The_"],
	["_the", "_The"],
	["1st of the", "1st of The"],
	["+2 mace", "+2 Mace"],
	["x!", "X!"],
	["a: the b. of", "A: The B. Of"],
	["one\tof the", "One of The"],
	["of  the", "Of  The"],
	["", ""],
	["  ", "  "],
	[" the ", " the "],
	["a\nof the\r\nan", "A\nOf The\nAn"],
	["v. v", "V. V"],
	["batman vs. superman vs", "Batman vs. Superman Vs"],
	["s.n.o.t", "s.n.o.t"],
	["lim-dûl's vault", "Lim-Dûl's Vault"],
	["LIM-DÛL'S VAULT", "Lim-Dûl's Vault"],
	["dûl", "Dûl"],
	["séance", "Séance"],
	["márton stromgald", "Márton Stromgald"],
	["jötun grunt of the", "Jötun Grunt of The"],
	["ærathi berserker", "Ærathi Berserker"],
	["urza’s tower", "Urza’s Tower"],
	["o’brien", "O’brien"],
	["D‘arc", "d‘Arc"],
	["d'été", "d'Été"],
	["“the” end", "“The” End"],
	["the–of", "The–Of"],
	["bolt — the end", "Bolt — The End"],
	["mcévoy", "McÉvoy"],
	["MCÉVOY", "McÉvoy"],
	["é.b", "é.b"],
	["the/é", "The/É"],
	["é-the", "É-The"],
	["éthe", "Éthe"],
	["ιστ ΟΔΟΣ", "Ιστ ΟΔΟΣ"],
	["гоблин в", "Гоблин В"],
	["жук", "Жук"],
	["稲妻", "稲妻"],
	["火 of 日本", "火 of 日本"],
	["the日", "The日"],
	["ßa", "SSa"],
	["ŉa", "ʼNa"],
	["ǆa", "Ǆa"],
	["ſa", "Sa"],
	["𝐚 of", "𝐚 Of"],
	["𐐨a", "𐐀a"],
	["1² the", "1² The"],
	["éa the", "Éa The"],
	["mcé", "Mcé"],
	["mcéa", "McÉa"],
	["mc𝒜", "Mc𝒜"],
	["mc𝒜b", "Mc𝒜b"],
	["Mc“the", "Mc“The"],
	["MC𐐨X", "Mc𐐀X"],
	["d'𐐨a", "d'𐐀a"],
	["l‘été", "l‘Été"],
	["o'été's", "O'Été's"],
	["é.é", "é.é"],
	["𐐨.a", "𐐨.A"],
	["a.𐐨", "A.𐐨"],
	["𐐨", "𐐀"],
	["“𐐨the”", "“𐐀the”"],
	["𝒜 the 𝒜", "𝒜 the 𝒜"],
	["the😀", "The😀"],
	["😀the", "😀The"],
	["of 😀 the", "Of 😀 The"],
	["е\u0301the", "Е\u0301The"],
	["e\u0301clair of the", "E\u0301clair of The"],
	["the\u0301 x", "The\u0301 X"],
	["x of\u0301", "X Of\u0301"],
	["a\u0301.b", "A\u0301.b"],
	["K the", "K The"],
	["mr\u017f x", "Mr\u017f X"],
	["of a\u017f", "Of A\u017f"],
	["k\u017f\u017f", "KSS"],
	["BK\u017f", "BK\u017f"],
	["\u017f the", "S The"],
	["ÉCLAIR OF THE", "Éclair of The"],
	["ÉCLAIR U.S. V. THE", "Éclair U.S. V. The"],
	["İSTANBUL OF THE", "İstanbul of The"],
	["ΟΔΟΣ THE ΣΑΣ", "Οδος the Σας"],
	["ⅷ the", "Ⅷ The"],
	["ⓐ the", "ⓐ The"],
	["v. é", "V. É"],
	["é v.", "É V."],
	["é vs. the", "É vs. The"],
	["via/é-the", "Via/É-The"],
	["é-mcdonald/of-é", "É-McDonald/of-É"],
	["—the—", "—The—"],
	["é: the é", "É: The É"],
	["é — of é", "É — Of É"],
	["dr é", "Dr É"],
	["mrs. é", "Mrs. É"],
	["é\u2028the", "É\u2028The"],
	["é\u00a0of", "É\u00a0Of"],
	["é\nthe of", "É\nThe Of"],
	["THE É\nof", "The É\nOf"],
	["the٣", "The٣"],
	["٣the", "٣the"],
	["ªthe", "ªthe"],
	["×the", "×The"],
	["a×b", "A×b"],
	["稲妻 of", "稲妻 Of"],
	["the稲妻", "The稲妻"],
	["of/稲妻-the", "Of/稲妻-The"],
	["ﬁre of", "FIre Of"],
	["ǆungla and", "Ǆungla And"],
	["ŉ of", "ʼN Of"],
];

/** The texts of `texts` that titlecase() and the reference answer differently, with either ending. */
function differences(texts: Iterable<string>): string[] {
	const different: string[] = [];
	for (const s of texts) {
		if (titlecase(s) !== referenceTitlecase(s) || titlecase(s, false) !== referenceTitlecase(s, false)) {
			different.push(s);
		}
	}
	return different;
}

/** Each way a pattern can meet a character: alone, at either edge of a small word, after Mc, ... */
function around(c: string): string[] {
	return [
		c,
		`${c}the`,
		`the${c}`,
		`of ${c}the${c}`,
		`mc${c}`,
		`MC${c}of`,
		`d'${c}`,
		`o'${c}s's`,
		`x${c}y`,
		`${c}.b`,
		`A.${c}`,
		`BC${c}`,
		`${c}-an/${c}`,
	];
}

/**
 * Runs `use` on a copy of the module that has built no patterns yet, and records every pattern that
 * is executed meanwhile, as a class costs nothing until its pattern first runs, and the source of
 * every `new RegExp`. The callers are `test.serial`, because they replace globals. A new query string
 * each time, because bun keeps the module of one it has seen.
 */
async function withFreshModule(
	use: (fresh: typeof titlecase, executed: ReadonlySet<RegExp>, built: readonly string[]) => void,
): Promise<void> {
	const built: string[] = [];
	const RealRegExp = globalThis.RegExp;
	globalThis.RegExp = new Proxy(RealRegExp, {
		construct(target, args) {
			built.push(String(args[0]));
			return Reflect.construct(target, args);
		},
	});
	const executed = new Set<RegExp>();
	const realExec = RegExp.prototype.exec;
	RegExp.prototype.exec = function (this: RegExp, text: string) {
		executed.add(this);
		return realExec.call(this, text);
	};
	try {
		const path = `../../src/parser/titlecase.ts?fresh=${crypto.randomUUID()}`;
		use(((await import(path)) as { titlecase: typeof titlecase }).titlecase, executed, built);
	} finally {
		globalThis.RegExp = RealRegExp;
		RegExp.prototype.exec = realExec;
	}
}

describe("titlecase", () => {
	test("answers what Python answers, in either order and again", () => {
		for (const cases of [PYTHON, PYTHON.toReversed(), PYTHON]) {
			for (const [input, expected] of cases) expect([input, titlecase(input)]).toEqual([input, expected]);
		}
		for (const [input, expected] of PYTHON) expect([input, referenceTitlecase(input)]).toEqual([input, expected]);
	});

	test("answers what the reference does on every ASCII pair, and on every three of a chosen alphabet", () => {
		const ascii = Array.from({ length: 128 }, (_, i) => String.fromCharCode(i));
		const alphabet = [..."aoOdMcrstvB1_ -./'!?:"];
		expect(differences(ascii.flatMap((a) => ascii.map((b) => a + b)))).toEqual([]);
		expect(differences(ascii.flatMap(around))).toEqual([]);
		expect(differences(alphabet.flatMap((a) => alphabet.flatMap((b) => alphabet.map((c) => a + b + c))))).toEqual([]);
	});

	test("answers what the reference does on every three of a mixed alphabet", () => {
		// Accented, combining, caseless, astral, a lone surrogate, marks of PUNCT, a sigma, and the
		// three characters case folding moves: ſ, the Kelvin sign, the combining iota.
		const single = "aMcdvs. -'éßΣ日𐐨😀“‘—";
		const alphabet = [...single, "of", "the", "\u0301", "\u017f", "\u212a", "\u0345", "\ud801"];
		expect(differences(alphabet.flatMap((a) => alphabet.flatMap((b) => alphabet.map((c) => a + b + c))))).toEqual([]);
	});

	test("answers what the reference does beside characters of every script", () => {
		const cps: number[] = [];
		for (let cp = 0x80; cp < 0x3100; cp++) cps.push(cp);
		for (let cp = 0x3100; cp < 0x110000; cp += 89) cps.push(cp);
		expect(differences(cps.flatMap((cp) => around(String.fromCodePoint(cp))))).toEqual([]);
	});

	test("only ſ, the Kelvin sign and the combining iota fold into what a pattern spells", () => {
		const word = /[\p{L}\p{N}_]/u;
		const foldedWord = /[\p{L}\p{N}_]/iu;
		const foldedAscii = /[a-z]/iu;
		const found: number[] = [];
		for (let cp = 0x80; cp < 0x110000; cp++) {
			const ch = String.fromCodePoint(cp);
			if (word.test(ch) !== foldedWord.test(ch) || foldedAscii.test(ch)) found.push(cp);
		}
		expect(found).toEqual([0x017f, 0x0345, 0x212a]);
	});

	test("isAlnumChar is the property class on every code point", () => {
		const alnum = /[\p{L}\p{Nd}\p{Nl}\p{No}]/u;
		const different: number[] = [];
		for (let cp = 0; cp < 0x110000; cp++) {
			const ch = String.fromCodePoint(cp);
			if (isAlnumChar(ch) !== alnum.test(ch)) different.push(cp);
		}
		expect(different).toEqual([]);
		expect(collateName("Lim-Dûl's 2× 火_𐐨 😀Vault")).toBe("LimDûls2火𐐨Vault");
	});

	test("the letter and case predicates are their class and Python's exceptions on every code point", () => {
		type Runs = ReadonlyArray<readonly [number, number]>;
		const listed = (runs: Runs, cp: number) => runs.some(([from, to]) => cp >= from && cp <= to);
		const predicates: ReadonlyArray<readonly [(cp: number) => boolean, RegExp, Runs, Runs]> = [
			[isAlphaCp, /\p{L}/u, ALPHA_ADD, ALPHA_DEL],
			[isCased, /\p{Cased}/u, CASED_ADD, CASED_DEL],
			[isCaseIgnorable, /\p{Case_Ignorable}/u, CASE_IGNORABLE_ADD, CASE_IGNORABLE_DEL],
		];
		const different: string[] = [];
		for (const [predicate, property, add, del] of predicates) {
			for (let cp = 0; cp < 0x110000; cp++) {
				const expected = listed(add, cp) || (!listed(del, cp) && property.test(String.fromCodePoint(cp)));
				if (predicate(cp) !== expected) different.push(`${property} U+${cp.toString(16)}`);
			}
		}
		expect(different).toEqual([]);
	});

	test("a capital sigma is final after a cased letter and before none, past what case ignores", () => {
		// From CPython 3.13's str.lower().
		for (const [input, expected] of [
			["ΟΔΟΣ ΣΑΣ", "οδος σας"],
			["Σ", "σ"],
			["ΑΣ'", "ας'"],
			["ΑΣ'Α", "ασ'α"],
			["Α.Σ", "α.ς"],
			["日Σ", "日σ"],
			["AΣ日", "aς日"],
			["Α\u0301Σ—Α", "α\u0301ς—α"],
			["ΑーΣ", "αーς"],
		] as const) {
			expect([input, pyLower(input)]).toEqual([input, expected]);
		}
	});

	test("a run of Mc is answered as the reference does, whatever it runs into", () => {
		const ends = [
			"",
			"a",
			"ab",
			"é",
			"aé",
			"𐐨",
			"𐐨a",
			"the",
			"a-the",
			"/of",
			"-mcmcé",
			".b",
			"‘of",
			"'the",
			"\u0345",
			"\u0345a",
		];
		const runs = ["mc", "MC", "Mc", "mcmc", "McMCmc", "mC", "mcmC", "MCMC", "mc".repeat(40)];
		const texts = runs.flatMap((run) => ends.map((end) => run + end));
		expect(differences([...texts, ...texts.map((s) => `of ${s} the`), ...texts.map((s) => `é/${s}`)])).toEqual([]);
	});

	test("a long run of Mc does not nest a call for each", () => {
		// Far past what the recursion could hold, and past any query's length limit.
		for (const end of ["ab", "aé"]) {
			expect(titlecase("mc".repeat(100_000) + end)).toBe("Mc".repeat(100_000) + titlecase(end));
		}
	});

	test("smallFirstLast = false leaves a small word at either end small", () => {
		expect(titlecase("the", false)).toBe("the");
		expect(titlecase("the é", false)).toBe("the É");
	});

	test.serial(
		"importing the module builds no pattern, and the first text builds them for every later one",
		async () => {
			await withFreshModule((fresh, _executed, built) => {
				expect(built).toEqual([]);
				expect(fresh("lightning bolt")).toBe("Lightning Bolt");
				const first = [...built];
				expect(first.length).toBeGreaterThan(0);
				expect(new Set(first).size).toBe(first.length);
				// Every way a call reaches the patterns again: Mc, a slash, a hyphen, all capitals, other scripts.
				for (const text of ["mcdonald", "fire/ice of the-end", "SWORD OF THE AGES", "éclair", "稲妻", "mc𐐨x"])
					fresh(text);
				expect(built).toEqual(first);
			});
		},
	);

	test.serial("importing the module runs no pattern, and an accented Latin name no Unicode class", async () => {
		await withFreshModule((fresh, executed) => {
			expect(executed.size).toBe(0);
			expect(fresh("mcdonald of the-end")).toBe("McDonald of the-End");
			expect(fresh("éclair of lim-dûl's mcévoy")).toBe("Éclair of Lim-Dûl's McÉvoy");
			// More than its patterns run; that they are among them shows literals are recorded too.
			expect([...executed].some((pattern) => pattern.source === "\\w[.]\\w")).toBe(true);
			expect([...executed].filter((pattern) => pattern.unicode)).toEqual([]);
		});
	});

	test.serial("a name in a common script runs no class, and one in another only the lexer's", async () => {
		await withFreshModule((fresh, executed) => {
			// The recorder keeps the pattern itself, so a second one spelled the same would show.
			const unicode = () => [...executed].filter((pattern) => pattern.unicode).map(String);
			expect(fresh("the 稲妻/ウルザ・ー of жук 闪电 번개 οδος ọ")).toBe("The 稲妻/ウルザ・ー of Жук 闪电 번개 Οδος Ọ");
			expect(fresh("ΟΔΟΣ ΣΑΣ ΤΗΣ")).toBe("Οδος Σας Της");
			expect(unicode()).toEqual([]);
			expect(isAlphaCp(0x10d0)).toBe(true);
			expect(fresh("the mc𐐨x")).toBe("The Mc𐐀x");
			expect(unicode()).toEqual(["/^\\p{L}$/u"]);
		});
	});
});
