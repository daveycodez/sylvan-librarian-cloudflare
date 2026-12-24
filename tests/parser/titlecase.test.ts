/**
 * titlecase() against CPython, and its ASCII patterns against its Unicode ones.
 *
 * ASCII text takes a second set of patterns that costs V8 ~3ms less to build
 * (src/parser/titlecase.ts). The two sets have to be the same function on that text.
 */

import { describe, expect, test } from "bun:test";
import { titlecase } from "../../src/parser/titlecase";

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
];

/**
 * Lines are cased one by one, but the pattern set is chosen from the whole text: an accented
 * second line makes the Unicode set answer for an ASCII first line.
 */
function throughUnicode(line: string): string {
	const cased = titlecase(`${line}\né`);
	expect(cased.endsWith("\nÉ")).toBe(true);
	return cased.slice(0, -2);
}

/**
 * Runs `use` on a copy of the module that has built no patterns yet, with every `new RegExp` it
 * makes recorded. The callers are `test.serial`: they replace a global. A new query string each time, because bun keeps the module of one it has seen.
 */
async function withFreshModule(
	use: (fresh: typeof titlecase, built: ReadonlyArray<{ source: string; flags: string }>) => void,
): Promise<void> {
	const built: { source: string; flags: string }[] = [];
	const RealRegExp = globalThis.RegExp;
	globalThis.RegExp = new Proxy(RealRegExp, {
		construct(target, args) {
			built.push({ source: String(args[0]), flags: String(args[1] ?? "") });
			return Reflect.construct(target, args);
		},
	});
	try {
		const path = `../../src/parser/titlecase.ts?fresh=${crypto.randomUUID()}`;
		use(((await import(path)) as { titlecase: typeof titlecase }).titlecase, built);
	} finally {
		globalThis.RegExp = RealRegExp;
	}
}

describe("titlecase", () => {
	test("answers what Python answers, in either order and again", () => {
		for (const cases of [PYTHON, PYTHON.toReversed(), PYTHON]) {
			for (const [input, expected] of cases) expect([input, titlecase(input)]).toEqual([input, expected]);
		}
	});

	test("the ASCII and Unicode patterns agree on every ASCII pair, and on every three of a chosen alphabet", () => {
		const alphabet = [..."aoOdMcrstvB1_ -./'!?:"];
		const different: string[] = [];
		const check = (s: string) => {
			if (titlecase(s) !== throughUnicode(s)) different.push(s);
		};
		// No line breaks: throughUnicode() reads one line. Python's cases cover those.
		const ascii = Array.from({ length: 128 }, (_, i) => String.fromCharCode(i)).filter((c) => !/[\r\n]/.test(c));
		for (const a of ascii) for (const b of ascii) check(a + b);
		for (const a of alphabet) {
			for (const b of alphabet) {
				for (const c of alphabet) check(a + b + c);
			}
		}
		expect(different).toEqual([]);
	});

	test("smallFirstLast = false leaves a small word at either end small", () => {
		expect(titlecase("the", false)).toBe("the");
		expect(titlecase("the é", false)).toBe("the É");
	});

	test("the ASCII and Unicode patterns agree on every ASCII character beside a word", () => {
		const different: string[] = [];
		for (let i = 0; i < 128; i++) {
			const c = String.fromCharCode(i);
			// A line break would move the word to a line of its own; Python's cases cover those.
			if (c === "\n" || c === "\r") continue;
			for (const s of [`${c}the`, `the${c}`, `x${c}y`, `of ${c}the${c}`, `mc${c}of`, `o'${c}s`, `A.${c}`]) {
				if (titlecase(s) !== throughUnicode(s)) different.push(s);
			}
		}
		expect(different).toEqual([]);
	});

	test.serial("importing the module builds nothing, and ASCII text never builds a Unicode class", async () => {
		await withFreshModule((fresh, built) => {
			expect(built).toEqual([]);
			expect(fresh("mcdonald of the-end")).toBe("McDonald of the-End");
			const ascii = built.length;
			expect(ascii).toBeGreaterThan(0);
			expect(built.filter((pattern) => pattern.source.includes("\\p{"))).toEqual([]);
			expect(fresh("lightning bolt")).toBe("Lightning Bolt");
			expect(built.length).toBe(ascii);
			expect(fresh("lim-dûl")).toBe("Lim-Dûl");
			expect(built.some((pattern) => pattern.source.includes("\\p{"))).toBe(true);
		});
	});

	// One text for each place titlecase() calls itself on a piece that is ASCII alone.
	for (const [text, cased] of [
		["é-end", "É-End"],
		["é/end", "É/End"],
		["é mcdonald", "É McDonald"],
	] as const) {
		test.serial(`the ASCII piece of ${text} keeps the Unicode patterns of the whole`, async () => {
			await withFreshModule((fresh, built) => {
				expect(fresh(text)).toBe(cased);
				expect(built.length).toBeGreaterThan(0);
				expect(built.filter((pattern) => !pattern.flags.includes("u"))).toEqual([]);
			});
		});
	}
});
