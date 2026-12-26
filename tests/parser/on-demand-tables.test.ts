// What the parser used to look up in tables every isolate built at start, and now works out for the
// one term in hand: against the tables themselves, built here from the same data.

import { describe, expect, test } from "bun:test";
import { isAscii, once } from "../../src/once";
import { ALIAS_TO_FIELD_INFOS, ParserClass as PC } from "../../src/parser/db-info";
import { parseScryfallQuery } from "../../src/parser/index";
import { isValidManaSymbol } from "../../src/parser/mana-symbols";
import { SUPPORTED_HAS_VALUES, SUPPORTED_IS_VALUES } from "../../src/parser/rewrite";
import { canonicalStringify } from "../../src/parser/serialize";

/** Snow is a "colour" to the shapes, as it is upstream (mana-symbols.ts). */
const COLORS = [..."WUBRGS"];
/** The tree, less the spelling it was written with. */
const read = (query: string) =>
	canonicalStringify(parseScryfallQuery(query)).replace(/,"original_attribute":"\w+"/g, "");

test("a mana symbol of two or three parts is valid exactly when it is one of the known shapes", () => {
	const pairs = (items: string[]) => items.flatMap((a) => items.filter((b) => b !== a).map((b) => `${a}/${b}`));
	const shapes = new Set([
		...pairs([...COLORS, "C"]),
		...COLORS.map((c) => `2/${c}`),
		...COLORS.map((c) => `${c}/P`),
		...pairs(COLORS).map((pair) => `${pair}/P`),
		"C/P",
	]);
	expect(shapes.size).toBe(42 + 6 + 6 + 30 + 1);
	const parts = [...COLORS, "C", "P", "X", "H", "0", "1", "2", "3", "22", "w", "p", "", " ", "W ", "∞"];
	for (const a of parts) {
		for (const b of parts) {
			expect([a, b, isValidManaSymbol(`${a}/${b}`)]).toEqual([a, b, shapes.has(`${a}/${b}`)]);
			for (const c of parts) {
				const symbol = `${a}/${b}/${c}`;
				if (isValidManaSymbol(symbol) !== shapes.has(symbol)) throw new Error(`differs on ${symbol}`);
				if (isValidManaSymbol(`${symbol}/P`)) throw new Error(`took ${symbol}/P`);
			}
		}
	}
});

test("every has: value that is only an is: value reads as that is: value, and as nothing else does", () => {
	let fellBack = 0;
	for (const value of SUPPORTED_IS_VALUES) {
		expect(SUPPORTED_HAS_VALUES.has(value)).toBe(true);
		if (read(`has:${value}`) === read(`is:${value}`)) fellBack++;
	}
	expect(fellBack).toBeGreaterThan(SUPPORTED_IS_VALUES.size / 2);
	// Presence keeps precedence over the fallback: has:watermark asks whether there is one.
	expect(read("has:watermark")).toBe(read("watermark:/./"));
	expect(read("has:indicator")).toBe(read("is:indicator"));
	expect(read("-has:foil")).toBe(read("-is:foil"));
});

describe("an alias's classes", () => {
	const has = (alias: string, pc: string) => ALIAS_TO_FIELD_INFOS.get(alias)?.some((fi) => fi.parserClass === pc);

	test("are read from a map keyed in lower case, with the mana value column spelled cmc", () => {
		for (const [alias, fis] of ALIAS_TO_FIELD_INFOS) {
			expect(alias).toBe(alias.toLowerCase());
			for (const fi of fis) if (/^cmc$/i.test(fi.dbColumnName)) expect(fi.dbColumnName).toBe("cmc");
		}
	});

	test("send a collector number to the reading its value has, in any case", () => {
		const dual = [...ALIAS_TO_FIELD_INFOS.keys()].filter((a) => has(a, PC.NUMERIC) && has(a, PC.TEXT));
		expect(dual.sort()).toEqual(["cn", "number"]);
		for (const alias of dual) {
			expect(read(`${alias}>100`)).toBe(read("cn>100"));
			expect(read(`${alias.toUpperCase()}:100a`)).toBe(read("cn:100a"));
		}
		// Without an operator the word is a name.
		expect(read("cn")).toBe(read("name:cn"));
	});

	test("give every spelling of mana value, and no other number, its parity words", () => {
		const manaValue = [...ALIAS_TO_FIELD_INFOS]
			.filter(([, fis]) => fis.some((fi) => fi.parserClass === PC.NUMERIC && fi.dbColumnName === "cmc"))
			.map(([alias]) => alias);
		expect(manaValue).toContain("mv");
		expect(manaValue).toContain("cmc");
		for (const alias of manaValue) {
			expect(read(`${alias}:even`)).toBe(read("mv:even"));
			expect(read(`${alias}=odd`)).toBe(read("mv:odd"));
		}
		expect(() => read("pow:even")).toThrow();
	});

	test("let one numeric alias be compared with another", () => {
		expect(read("pow>TOU")).toBe(read("power>toughness"));
		expect(() => read("pow>name")).toThrow();
	});
});

describe("once", () => {
	test("makes its value on the first call and hands the same one back", () => {
		let made = 0;
		const get = once(() => ({ n: ++made }));
		expect(made).toBe(0);
		expect(get()).toBe(get());
		expect(made).toBe(1);
	});

	test("a make that throws is asked again", () => {
		let tries = 0;
		const get = once(() => {
			if (++tries === 1) throw new Error("first");
			return [tries];
		});
		expect(get).toThrow("first");
		expect(get()).toEqual([2]);
	});
});

test("on ASCII text the Unicode letter and number classes are A-Za-z and 0-9", () => {
	for (let i = 0; i < 0x80; i++) {
		const c = String.fromCharCode(i);
		expect(isAscii(c)).toBe(true);
		expect(/[\p{L}\p{Nd}\p{Nl}\p{No}]/u.test(c)).toBe(/[A-Za-z0-9]/.test(c));
	}
	for (const c of ["\u0080", "é", "ﬁ", "²", "Ⅷ", "カ", "\ud83d\ude00", "\ud800", "\uffff"]) {
		expect(isAscii(c)).toBe(false);
		expect(isAscii(`a${c}b`)).toBe(false);
	}
});
