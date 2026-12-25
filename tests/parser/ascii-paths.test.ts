/**
 * The short ways a plain ASCII term takes — through the title-casing, the case mappings, the strip and
 * the serializer — against the long way each one stands in for.
 */

import { describe, expect, test } from "bun:test";
import type { FilterValue } from "../../src/parser/nodes";
import { parseQuery } from "../../src/parser/parser";
import { PyNumber, pyLower, pyStrip, pyUpper } from "../../src/parser/pystr";
import { canonicalStringify } from "../../src/parser/serialize";
import { titlecase, titlecaseTerm } from "../../src/parser/titlecase";
import { isAsciiAlnum, isScryfallWordCont, isWordCont } from "../../src/parser/tokenizer";

/** Every string of up to `length` characters of `alphabet`. */
function* strings(alphabet: string, length: number): Generator<string> {
	let level = [""];
	yield "";
	for (let i = 0; i < length; i++) {
		level = level.flatMap((head) => [...alphabet].map((c) => head + c));
		yield* level;
	}
}

describe("titlecaseTerm is titlecase", () => {
	const check = (text: string) => {
		if (titlecaseTerm(text) !== titlecase(text)) throw new Error(`differs on ${JSON.stringify(text)}`);
	};

	test("on every string of up to four letters, digits and marks its rules turn on", () => {
		for (const text of strings("abcmyMCAE1.'- ", 4)) check(text);
	});

	test("on every pair of letters behind a Mc, a Mac or nothing, in every case", () => {
		const letters = "abcdefghijklmnopqrstuvwxyz";
		for (const head of ["", "mc", "Mc", "MC", "mac", "Mac", "o'", "v", "vs", "é", "x\n"]) {
			for (const pair of strings(letters + letters.toUpperCase(), 2)) check(head + pair);
		}
	});

	test("on the small words, titles and acronyms it knows by name", () => {
		const words =
			"a an and as at but by en for if in of on or the to v v. via vs vs. mr mrs ms mr. dr ii iii iv xbox ipod x-men 1st 2nd u.s. a.b http://a.b/c a/b _x x_y ~";
		for (const word of words.split(" ")) {
			for (const text of [word, word.toUpperCase(), word.charAt(0).toUpperCase() + word.slice(1), `${word}s`])
				check(text);
		}
	});
});

test("case and strip read every ASCII character, and what surrounds ASCII, as code points do", () => {
	// A character outside ASCII sends the whole string the long way round.
	for (let code = 0; code < 0x80; code++) {
		const c = String.fromCharCode(code);
		for (const text of [c, `a${c}`, `${c}Z`, `aB${c}yZ`]) {
			expect(`${pyLower(text)}é`).toBe(pyLower(`${text}é`));
			expect(`${pyUpper(text)}É`).toBe(pyUpper(`${text}é`));
			expect(pyStrip(`x${text}x`)).toBe(`x${text}x`);
		}
		const strippable = pyStrip(c) === "";
		expect(strippable).toBe((code >= 0x09 && code <= 0x0d) || (code >= 0x1c && code <= 0x20));
		expect(pyStrip(`${c}ab`)).toBe(strippable ? "ab" : `${c}ab`);
		expect(pyStrip(`ab${c}`)).toBe(strippable ? "ab" : `ab${c}`);
	}
	expect(pyStrip("")).toBe("");
	expect(pyStrip("\u00a0\u3000a b\u2003")).toBe("a b");
	expect(pyStrip("\u{1f600} ")).toBe("\u{1f600}");
	expect(pyUpper("straße")).toBe("STRASSE");
	expect(pyLower("ΑΣ")).toBe("ας");
});

test("a letter or digit is a word character of either lexer", () => {
	for (let code = 0; code < 0x250; code++) {
		const c = String.fromCharCode(code);
		expect(isAsciiAlnum(c)).toBe(/^[A-Za-z0-9]$/.test(c));
		if (isAsciiAlnum(c)) expect(isWordCont(c) && isScryfallWordCont(c)).toBe(true);
	}
});

describe("canonicalStringify", () => {
	/** json.dumps(sort_keys=True, separators=(",", ":")), the plain way. */
	const reference = (value: FilterValue): string => {
		if (value instanceof PyNumber) return value.toString();
		if (Array.isArray(value)) return `[${value.map(reference).join(",")}]`;
		if (value === null || typeof value !== "object") return JSON.stringify(value);
		const record = value as unknown as Record<string, FilterValue>;
		const members = Object.keys(record).sort();
		return `{${members.map((key) => `${JSON.stringify(key)}:${reference(record[key] as FilterValue)}`).join(",")}}`;
	};

	test("sorts keys, escapes strings and spells numbers as Python does", () => {
		const value = {
			z: [],
			a: {},
			'é"': ["", 'q"\\\n\u0001', "\u2028", "é"],
			A: [PyNumber.int(12345678901234567890n), PyNumber.float(3), PyNumber.float(1e-7)],
			m: { b: "2", a: ["1"] },
		} as unknown as FilterValue;
		const text = canonicalStringify(value);
		expect(text).toBe(reference(value));
		expect(text.startsWith('{"A":[12345678901234567890,3.0,1e-07],"a":{},"m":{"a":["1"],"b":"2"},"z":[]')).toBe(true);
	});

	test("agrees on parsed trees, and reads a deep one without a copy per level", () => {
		for (const query of ["bolt", "(a or b) -(c t:elf) cmc+1>3.5", 'o:"x\\y" id<=wu {w}', "pow>=tou/2 -is:foil"]) {
			const tree = parseQuery(query).toJson();
			expect(canonicalStringify(tree)).toBe(reference(tree));
		}
		let deep = "leaf" as unknown as FilterValue;
		for (let i = 0; i < 1600; i++) deep = { rhs: "x".repeat(50), lhs: deep } as unknown as FilterValue;
		expect(canonicalStringify(deep)).toBe(reference(deep));
	});
});
