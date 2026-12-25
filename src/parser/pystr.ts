/**
 * Python string semantics for the parser port.
 *
 * The fixture ground truth is produced by CPython, so every case-mapping or
 * classification the parser applies must match CPython 3.13 (Unicode 15.1)
 * exactly — not the JS engine's own (newer) Unicode tables. The generated
 * exception tables in py-unicode-data.ts encode every code point where the two
 * disagree; everything else falls through to the JS built-ins.
 */

import {
	ALPHA_ADD,
	ALPHA_DEL,
	CASE_IGNORABLE_ADD,
	CASE_IGNORABLE_DEL,
	CASED_ADD,
	CASED_DEL,
	CCC_NONZERO,
	LOWER_EXCEPTIONS,
	PY_SPACE,
	TITLE_EXCEPTIONS,
	UPPER_EXCEPTIONS,
} from "./py-unicode-data";

const CAPITAL_SIGMA = 0x03a3;
const SMALL_SIGMA = "σ";
const FINAL_SIGMA = "ς";

function inRanges(ranges: ReadonlyArray<readonly [number, number]>, cp: number): boolean {
	let lo = 0;
	let hi = ranges.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		const r = ranges[mid] as readonly [number, number];
		if (cp < r[0]) hi = mid - 1;
		else if (cp > r[1]) lo = mid + 1;
		else return true;
	}
	return false;
}

/** Code points of a string (Python strings index by code point, JS by UTF-16 unit). */
export function codePoints(s: string): number[] {
	const out: number[] = [];
	for (const ch of s) out.push(ch.codePointAt(0) as number);
	return out;
}

export function fromCodePoints(cps: readonly number[]): string {
	let out = "";
	// Chunked to avoid call-stack limits on long strings.
	for (let i = 0; i < cps.length; i += 1024) {
		out += String.fromCodePoint(...cps.slice(i, i + 1024));
	}
	return out;
}

// Built on first use: a `u` property-class pattern costs V8 an ICU set construction when it is
// created, and module-level ones were paid by every isolate at evaluation (~0.4ms for this file's
// four, node 24, warm compile cache) — including the SearchEngine objects, which import this
// module for collateName/foldAccents and never test a code point's case at all.
let reCased: RegExp | null = null;
let reCaseIgnorable: RegExp | null = null;
let reLetter: RegExp | null = null;
let reNumber: RegExp | null = null;

function isLetter(ch: string): boolean {
	reLetter ??= /^\p{L}$/u;
	return reLetter.test(ch);
}

/** Mirrors CPython's _PyUnicode_IsCased. */
export function isCased(cp: number): boolean {
	if (inRanges(CASED_ADD, cp)) return true;
	if (inRanges(CASED_DEL, cp)) return false;
	reCased ??= /\p{Cased}/u;
	return reCased.test(String.fromCodePoint(cp));
}

/** Mirrors CPython's _PyUnicode_IsCaseIgnorable. */
export function isCaseIgnorable(cp: number): boolean {
	if (inRanges(CASE_IGNORABLE_ADD, cp)) return true;
	if (inRanges(CASE_IGNORABLE_DEL, cp)) return false;
	reCaseIgnorable ??= /\p{Case_Ignorable}/u;
	return reCaseIgnorable.test(String.fromCodePoint(cp));
}

/** Mirrors Python str.isalpha() for a single code point. */
export function isAlphaCp(cp: number): boolean {
	if (inRanges(ALPHA_ADD, cp)) return true;
	if (inRanges(ALPHA_DEL, cp)) return false;
	return isLetter(String.fromCodePoint(cp));
}

/** Mirrors Python str.isalpha() for a single-character string. */
export function isAlphaChar(c: string): boolean {
	return isAlphaCp(c.codePointAt(0) as number);
}

/**
 * The Final_Sigma context rule, as implemented by CPython's lower_ucs4:
 * capital sigma lowercases to ς when a cased character precedes it (skipping
 * case-ignorable characters) and no cased character follows it (likewise).
 */
function lowerSigma(cps: readonly number[], i: number): string {
	let j = i - 1;
	while (j >= 0 && isCaseIgnorable(cps[j] as number)) j--;
	let finalSigma = j >= 0 && isCased(cps[j] as number);
	if (finalSigma) {
		j = i + 1;
		while (j < cps.length && isCaseIgnorable(cps[j] as number)) j++;
		finalSigma = j === cps.length || !isCased(cps[j] as number);
	}
	return finalSigma ? FINAL_SIGMA : SMALL_SIGMA;
}

function lowerCp(cps: readonly number[], i: number): string {
	const cp = cps[i] as number;
	if (cp === CAPITAL_SIGMA) return lowerSigma(cps, i);
	const exc = LOWER_EXCEPTIONS.get(cp);
	if (exc !== undefined) return exc;
	return String.fromCodePoint(cp).toLowerCase();
}

function upperCp(cp: number): string {
	const exc = UPPER_EXCEPTIONS.get(cp);
	if (exc !== undefined) return exc;
	return String.fromCodePoint(cp).toUpperCase();
}

function titleCp(cp: number): string {
	const exc = TITLE_EXCEPTIONS.get(cp);
	if (exc !== undefined) return exc;
	return String.fromCodePoint(cp).toUpperCase();
}

/** Mirrors Python str.lower() (full case mappings + Final_Sigma). */
export function pyLower(s: string): string {
	const cps = codePoints(s);
	let out = "";
	for (let i = 0; i < cps.length; i++) out += lowerCp(cps, i);
	return out;
}

/** Mirrors Python str.upper() (full case mappings). */
export function pyUpper(s: string): string {
	let out = "";
	for (const ch of s) out += upperCp(ch.codePointAt(0) as number);
	return out;
}

/** Mirrors Python str.title() (CPython do_title). */
export function pyStrTitle(s: string): string {
	const cps = codePoints(s);
	let out = "";
	let previousIsCased = false;
	for (let i = 0; i < cps.length; i++) {
		const cp = cps[i] as number;
		out += previousIsCased ? lowerCp(cps, i) : titleCp(cp);
		previousIsCased = isCased(cp);
	}
	return out;
}

/** Mirrors Python str.capitalize() (title-case first char, lowercase the rest). */
export function pyCapitalize(s: string): string {
	const cps = codePoints(s);
	if (cps.length === 0) return "";
	let out = titleCp(cps[0] as number);
	for (let i = 1; i < cps.length; i++) out += lowerCp(cps, i);
	return out;
}

/** Mirrors Python str.strip() with no arguments (Python's whitespace set, not JS trim's). */
export function pyStrip(s: string): string {
	const cps = codePoints(s);
	let start = 0;
	let end = cps.length;
	while (start < end && PY_SPACE.has(cps[start] as number)) start++;
	while (end > start && PY_SPACE.has(cps[end - 1] as number)) end--;
	return fromCodePoints(cps.slice(start, end));
}

/**
 * The Latin letters NFKD leaves WHOLE, and the spellings a name comparison has to read them as.
 *
 * NFKD is a decomposition, and a decomposition can only ever separate a base letter from its
 * marks. "æ" is not "a" with a mark on it — it is its own letter with no decomposition at all — so
 * every one of these survived `foldAccents` untouched and `name:æther` found nothing where
 * Scryfall finds 90. MEASURED against api.scryfall.com on 2026-08-16, one probe per character,
 * each against its expanded spelling: æ/ae 90, œ/oe 167, ß/ss 2051, ø/o 22111, ł/l 18748, đ/d
 * 14591, þ/th 5689, ð/d 14591, ħ/h 14176, ŋ/ng 4834, ŧ/t 22261, ı/i 22954, ĸ/k 6616 — equal totals
 * on both sides of every pair. (ĳ folds too, at 22; NFKD already reaches that one.)
 *
 * The three characters DELIBERATELY ABSENT, each measured to 404 on Scryfall: "×" and "÷", which
 * are symbols rather than letters and which `collateName` would delete anyway; and "ſ", which
 * Scryfall does not fold and NFKD does. Known residual divergences, all on characters no card in
 * the corpus contains: "ſ", the presentation ligatures "ﬁ"/"ﬂ"/"ﬀ", "½", "№" and "ǽ" — NFKD folds
 * each of them and Scryfall folds none.
 *
 * Mirrors `_LIGATURE_FOLD` in api.parsing.card_query_nodes.
 */
const LIGATURE_FOLD: ReadonlyMap<string, string> = new Map([
	["Æ", "AE"],
	["æ", "ae"],
	["Œ", "OE"],
	["œ", "oe"],
	["ß", "ss"],
	["Ø", "O"],
	["ø", "o"],
	["Ł", "L"],
	["ł", "l"],
	["Đ", "D"],
	["đ", "d"],
	["Ð", "D"],
	["ð", "d"],
	["Þ", "Th"],
	["þ", "th"],
	["Ħ", "H"],
	["ħ", "h"],
	["Ŋ", "NG"],
	["ŋ", "ng"],
	["Ŧ", "T"],
	["ŧ", "t"],
	["ı", "i"],
	["ĸ", "k"],
]);

/**
 * Mirrors api.parsing.card_query_nodes.fold_accents: NFKD-decompose, drop every
 * character with a nonzero canonical combining class, then expand the
 * undecomposable Latin letters through LIGATURE_FOLD. The ccc table comes
 * from CPython's unicodedata (see py-unicode-data.ts), NOT from \p{M}, which
 * matches a different set.
 */
export function foldAccents(value: string): string {
	const decomposed = value.normalize("NFKD");
	let out = "";
	for (const ch of decomposed) {
		if (inRanges(CCC_NONZERO, ch.codePointAt(0) as number)) continue;
		out += LIGATURE_FOLD.get(ch) ?? ch;
	}
	return out;
}

/**
 * Python's `str.isalnum()` for one character: category L*, Nd, Nl or No.
 *
 * ASCII and accented Latin are answered without a property class: they are nearly every character of
 * a card or artist name, and U+00C0 to U+024F is letters but for × and ÷. Past them, the letters are
 * the class the lexer has already asked about the same text (isAlphaCp), because V8 builds each
 * class through ICU when it first runs: one of letters AND numbers was another ~0.6ms (node 26,
 * local) on an isolate's first name in Japanese or Cyrillic.
 */
export function isAlnumChar(ch: string): boolean {
	const cp = ch.codePointAt(0) as number;
	if (cp < 0x80) return (cp >= 0x30 && cp <= 0x39) || (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a);
	if (cp >= 0xc0 && cp <= 0x24f) return cp !== 0xd7 && cp !== 0xf7;
	if (isLetter(ch)) return true;
	reNumber ??= /^\p{N}$/u;
	return reNumber.test(ch);
}

/**
 * Mirrors api.parsing.card_query_nodes.collate_name: every non-alphanumeric character removed.
 *
 * The SEPARATOR half of the fold a bare `name:` word gets (`fold_accents` is the other half) —
 * Scryfall compares a bare name word with diacritics folded and separators gone, which is what
 * lets `ft` find "Sword **of the** Ages" and `limdul` find "Lim-Dûl's Vault". The engine's
 * `collate_name` (card_engine/src/lib.rs) is the twin that folds the STORED side, and
 * `assign_name_ranks` has ordered `order=name` by this same string since gen 20.
 *
 * Character class is Python's `str.isalnum()` rather than the JS default, for the same reason
 * every other predicate in this file mirrors CPython: the parity fixtures are generated from the
 * Python parser and compared byte-for-byte.
 */
export function collateName(value: string): string {
	let out = "";
	for (const ch of value) {
		if (isAlnumChar(ch)) out += ch;
	}
	return out;
}

// ── Python numbers ───────────────────────────────────────────────────────────

/**
 * A Python int-or-float, preserving the int/float distinction that Python's
 * json/repr output depends on (json.dumps(2) == "2" but json.dumps(2.0) == "2.0",
 * and Python ints are arbitrary-precision).
 */
export class PyNumber {
	private constructor(
		readonly kind: "int" | "float",
		private readonly intValue: bigint,
		private readonly floatValue: number,
	) {}

	static int(value: bigint): PyNumber {
		return new PyNumber("int", value, 0);
	}

	static float(value: number): PyNumber {
		return new PyNumber("float", 0n, value);
	}

	get isFloat(): boolean {
		return this.kind === "float";
	}

	/** Truncating conversion, mirroring Python's int(x) on int|float. */
	toBigIntTruncated(): bigint {
		return this.kind === "int" ? this.intValue : BigInt(Math.trunc(this.floatValue));
	}

	/** Numeric value (lossy for huge ints; only used where Python's value is small). */
	toNumber(): number {
		return this.kind === "int" ? Number(this.intValue) : this.floatValue;
	}

	/**
	 * Python's unary minus: preserves the int/float split, so -1 stays an int and
	 * -1.0 stays a float. Mirrors the `-tok.value` in hand_parser's
	 * parse_signed_num_term.
	 */
	negate(): PyNumber {
		return this.kind === "int" ? PyNumber.int(-this.intValue) : PyNumber.float(-this.floatValue);
	}

	/** Mirrors Python str()/repr() of the number (also what json.dumps emits). */
	toString(): string {
		return this.kind === "int" ? this.intValue.toString() : pyFloatRepr(this.floatValue);
	}

	/** Lossy convenience for consumers that JSON.stringify the wire tree directly. */
	toJSON(): number {
		return this.toNumber();
	}
}

/** Mirrors Python str(x) for the value types that appear in tokens. */
export function pyStr(value: string | PyNumber): string {
	return typeof value === "string" ? value : value.toString();
}

/**
 * Mirrors CPython float repr: shortest round-trip digits, fixed notation for
 * decimal exponents in [-4, 15], scientific (with >= 2 exponent digits) outside.
 */
export function pyFloatRepr(x: number): string {
	if (!Number.isFinite(x)) return x > 0 ? "inf" : Number.isNaN(x) ? "nan" : "-inf";
	if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
	const neg = x < 0;
	const ax = Math.abs(x);
	let digits = "";
	let exp10 = 0;
	for (let p = 1; p <= 17; p++) {
		const s = ax.toExponential(p - 1);
		if (Number(s) === ax) {
			const [mantissa, expPart] = s.split("e") as [string, string];
			digits = mantissa.replace(".", "");
			// Strip trailing zeros the precision padding may have introduced.
			digits = digits.replace(/0+$/, "") || "0";
			exp10 = Number(expPart);
			break;
		}
	}
	let body: string;
	if (exp10 >= -4 && exp10 < 16) {
		if (exp10 >= digits.length - 1) {
			body = `${digits}${"0".repeat(exp10 - (digits.length - 1))}.0`;
		} else if (exp10 >= 0) {
			body = `${digits.slice(0, exp10 + 1)}.${digits.slice(exp10 + 1)}`;
		} else {
			body = `0.${"0".repeat(-exp10 - 1)}${digits}`;
		}
	} else {
		const mant = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : (digits[0] as string);
		const sign = exp10 < 0 ? "-" : "+";
		const mag = Math.abs(exp10).toString().padStart(2, "0");
		body = `${mant}e${sign}${mag}`;
	}
	return neg ? `-${body}` : body;
}
