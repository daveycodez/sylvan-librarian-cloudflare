/**
 * Port of the `titlecase` PyPI package, version 2.4.1 (the version upstream
 * installs), as used by card_query_nodes for card_name / card_artist values.
 *
 * Upstream does NOT install the optional `regex` package, so the `re`-fallback
 * pattern set is the production behavior; this port mirrors that branch only.
 * Python's `re` \w and \b are Unicode-aware ([\w] ~ letters+digits+underscore),
 * unlike JS \w/\b, so the patterns that use them read an ASCII stand-in for the text (shapeOf).
 * Case conversions go through the pystr helpers to match CPython.
 */

import { codePoints, fromCodePoints, isAlnumChar, pyCapitalize, pyLower, pyUpper } from "./pystr";

const SMALL = "a|an|and|as|at|but|by|en|for|if|in|of|on|or|the|to|v\\.?|via|vs\\.?";
// Python PUNCT char-class body, re-escaped for a JS character class.
const PUNCT = "!\"“#$%&'‘()*+,\\-–‒—―./:;?@\\[\\\\\\]_`{|}~";

function buildPatterns() {
	return {
		SMALL_WORDS: new RegExp(`^(${SMALL})$`, "i"),
		SMALL_FIRST: new RegExp(`^([${PUNCT}]*)(${SMALL})\\b`, "i"),
		SMALL_LAST: new RegExp(`\\b(${SMALL})[${PUNCT}]?$`, "i"),
		// Note: case-sensitive in Python (compiled without re.I).
		SUBPHRASE: new RegExp(`([:.;?!\\-–‒—―][ ])(${SMALL})`, "g"),
		// Python's is `^([Mm]c|MC)(\w.+)`, applied again to what follows the Mc. This is the whole run of
		// them (mcmcdonald), so that a run costs its length and not its square. Python '.' matches
		// everything except \n (not JS's wider line-terminator set).
		MAC_MC: /^(?:(?:[Mm]c|MC)(?=\w[^\n]))+/,
		MR_MRS_MS_DR: /^((m((rs?)|s))|Dr)$/i,
		INLINE_PERIOD: /\w[.]\w/i,
		UC_ELSEWHERE: new RegExp(`^[${PUNCT}]*?[a-zA-Z]+[A-Z]+?`),
		CAPFIRST: new RegExp(`^[${PUNCT}]*?(\\w)`),
		APOS_SECOND: /^[dol]['‘]\w+(?:['s]{2})?$/i,
		UC_INITIALS: /^(?:[A-Z]\.|[A-Z]\.[A-Z])+$/,
		CONSONANTS_RE: /^[bcdfghjklmnpqrstvwxz]+$/i,
	};
}

// BUILT ON FIRST USE, not at module evaluation: only a `name:`/`artist:` term ever reaches
// titlecase(), and every other isolate would pay for the patterns too. SUBPHRASE carries `g`, and
// String.prototype.replace resets its lastIndex, so sharing the objects between calls is safe.
let patterns: ReturnType<typeof buildPatterns> | null = null;

/** The only characters outside ASCII that Unicode case folding moves INTO what a pattern spells. */
const FOLDED: ReadonlyMap<string, string> = new Map([
	["\u017f", "s"], // ſ
	["\u212a", "k"], // the Kelvin sign
	["\u0345", "0"], // a combining iota, not a letter; it folds to ι, which is one
]);

/**
 * The text as the patterns read it: of the same length in UTF-16 units, so an offset in one is an
 * offset in the other, and with nothing outside ASCII but the dashes and quotes of PUNCT.
 *
 * WHY NOT \p{L} IN THE PATTERNS. V8 builds such a class through ICU for every pattern that spells
 * one, and case-closes it for the ones that ignore case: ~3.5ms of CPU (node 26, local) on the
 * first accented name of an isolate. The patterns ask only one thing of a character outside ASCII,
 * whether it is a word character, so it is answered here and they stay in ASCII, where JS's \w and
 * \b are Python's. A word character becomes `0` and any other \x01, neither of which a pattern
 * spells; an astral character becomes two of them.
 */
function shapeOf(text: string): string {
	if (!/[\u0080-\uffff]/.test(text)) return text;
	let shape = "";
	for (const ch of text) {
		if (ch < "\u0080" || PUNCT.includes(ch)) shape += ch;
		else if (isAlnumChar(ch)) shape += ch.length === 1 ? "0" : "00";
		else shape += ch.length === 1 ? "\x01" : "\x01\x01";
	}
	return shape;
}

/** The shape for a pattern that ignores case; `shape` is shapeOf(text), and nearly always the answer. */
function foldedShapeOf(text: string, shape = shapeOf(text)): string {
	if (shape === text || !/[\u0345\u017f\u212a]/.test(text)) return shape;
	return shapeOf(text.replace(/[\u0345\u017f\u212a]/g, (ch) => FOLDED.get(ch) as string));
}

/**
 * Port of titlecase.titlecase(text) with the upstream call shape:
 * no callback, preserve_blank_lines=False.
 */
export function titlecase(text: string, smallFirstLast = true): string {
	patterns ??= buildPatterns();
	const P = patterns;
	const lines = text.split(/[\r\n]+/);
	const processed: string[] = [];
	for (const line of lines) {
		const allCaps = pyUpper(line) === line;
		const words = line.split(/[\t ]/);
		const tcLine: string[] = [];
		for (let word of words) {
			if (allCaps && P.UC_INITIALS.test(word)) {
				tcLine.push(word);
				continue;
			}

			let shape = shapeOf(word);
			let foldedShape = foldedShapeOf(word, shape);

			if (P.APOS_SECOND.test(foldedShape)) {
				const cps = codePoints(word);
				const c0 = fromCodePoints(cps.slice(0, 1));
				const c1 = fromCodePoints(cps.slice(1, 2));
				const c2 = fromCodePoints(cps.slice(2, 3));
				const rest = fromCodePoints(cps.slice(3));
				if (!"aeiouAEIOU".includes(c0)) {
					word = pyLower(c0) + c1 + pyUpper(c2) + rest;
				} else {
					word = pyUpper(c0) + c1 + pyUpper(c2) + rest;
				}
				tcLine.push(word);
				continue;
			}

			// An Mc wants a word character and at least one more after it, and one astral character
			// alone is two units of the shape.
			let macs = P.MAC_MC.exec(shape)?.[0].length ?? 0;
			if (macs > 0 && word.length === macs + 2 && (word.codePointAt(macs) as number) > 0xffff) macs -= 2;
			if (macs > 0) {
				tcLine.push("Mc".repeat(macs / 2) + titlecase(word.slice(macs), true));
				continue;
			}

			if (P.MR_MRS_MS_DR.test(foldedShape)) {
				const cps = codePoints(word);
				word = pyUpper(fromCodePoints(cps.slice(0, 1))) + fromCodePoints(cps.slice(1));
				tcLine.push(word);
				continue;
			}

			if (P.INLINE_PERIOD.test(foldedShape) || (!allCaps && P.UC_ELSEWHERE.test(shape))) {
				tcLine.push(word);
				continue;
			}
			if (P.SMALL_WORDS.test(foldedShape)) {
				tcLine.push(pyLower(word));
				continue;
			}

			if (word.includes("/") && !word.includes("//")) {
				tcLine.push(
					word
						.split("/")
						.map((t) => titlecase(t, false))
						.join("/"),
				);
				continue;
			}

			if (word.includes("-")) {
				tcLine.push(
					word
						.split("-")
						.map((t) => titlecase(t, false))
						.join("-"),
				);
				continue;
			}

			if (allCaps) {
				word = pyLower(word);
				shape = shapeOf(word);
				foldedShape = foldedShapeOf(word, shape);
			}

			// A term with all consonants should be considered an acronym, unless too short.
			if (P.CONSONANTS_RE.test(foldedShape) && codePoints(word).length > 2) {
				tcLine.push(pyUpper(word));
				continue;
			}

			// Just a normal word that needs to be capitalized. The match ends with the first word
			// character, whose second half an astral one still has to come.
			let end = P.CAPFIRST.exec(shape)?.[0].length ?? 0;
			if (end > 0 && (word.codePointAt(end - 1) as number) > 0xffff) end++;
			tcLine.push(pyUpper(word.slice(0, end)) + word.slice(end));
		}

		if (smallFirstLast && tcLine.length > 0) {
			const head = tcLine[0] as string;
			const headShape = foldedShapeOf(head);
			const first = P.SMALL_FIRST.exec(headShape);
			if (first) {
				const start = (first[1] as string).length;
				const end = first[0].length;
				tcLine[0] = head.slice(0, start) + pyCapitalize(head.slice(start, end)) + head.slice(end);
			}
			const last = tcLine.length - 1;
			const tail = tcLine[last] as string;
			const final = P.SMALL_LAST.exec(tail === head ? headShape : foldedShapeOf(tail));
			if (final) tcLine[last] = tail.slice(0, final.index) + pyCapitalize(tail.slice(final.index));
		}

		let result = tcLine.join(" ");
		result = result.replace(P.SUBPHRASE, (_m, g1: string, g2: string) => `${g1}${pyCapitalize(g2)}`);
		processed.push(result);
	}
	return processed.join("\n");
}

/**
 * A lone word of ASCII letters and digits, no capital past the first character, that is neither a Mc
 * name nor all consonants (an acronym). Every other rule above needs a space, punctuation or a second
 * capital, or comes to a capital first letter: a small word standing alone is a first word.
 */
const PLAIN_TERM = /^(?![Mm]c)(?=.*[AEIOUYaeiouy\d])[A-Za-z\d][a-z\d]*$/;

/**
 * `titlecase` for the value of one search term, which is nearly always a plain word: one test instead
 * of a dozen, and an isolate asked only for such words never builds the patterns.
 */
export function titlecaseTerm(value: string): string {
	return PLAIN_TERM.test(value) ? value.charAt(0).toUpperCase() + value.slice(1) : titlecase(value);
}
