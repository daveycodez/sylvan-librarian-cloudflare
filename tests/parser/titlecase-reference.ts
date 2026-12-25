/**
 * What tests/parser/titlecase.test.ts compares src/parser/titlecase.ts against: the port as it was
 * before its patterns stopped spelling Unicode classes. Python's \w and \b are written into every
 * pattern here, so a character is read by the pattern itself rather than by a stand-in for it.
 */

import { codePoints, fromCodePoints, pyCapitalize, pyLower, pyUpper } from "../../src/parser/pystr";

const SMALL = "a|an|and|as|at|but|by|en|for|if|in|of|on|or|the|to|v\\.?|via|vs\\.?";
// Python PUNCT char-class body, re-escaped for a JS character class.
const PUNCT = "!\"“#$%&'‘()*+,\\-–‒—―./:;?@\\[\\\\\\]_`{|}~";

// Python re's \w for str patterns: Unicode alphanumerics + underscore.
const UNICODE_W = "[\\p{L}\\p{N}_]";
// Python re's \b, spelled as lookarounds over the Unicode \w class.
const UNICODE_B = `(?:(?<=${UNICODE_W})(?!${UNICODE_W})|(?<!${UNICODE_W})(?=${UNICODE_W}))`;

const P = {
	SMALL_WORDS: new RegExp(`^(${SMALL})$`, "iu"),
	SMALL_FIRST: new RegExp(`^([${PUNCT}]*)(${SMALL})${UNICODE_B}`, "iu"),
	SMALL_LAST: new RegExp(`${UNICODE_B}(${SMALL})[${PUNCT}]?$`, "iu"),
	// Note: case-sensitive in Python (compiled without re.I).
	SUBPHRASE: new RegExp(`([:.;?!\\-–‒—―][ ])(${SMALL})`, "gu"),
	// Python '.' matches everything except \n (not JS's wider line-terminator set).
	MAC_MC: new RegExp(`^([Mm]c|MC)(${UNICODE_W}[^\\n]+)`, "u"),
	MR_MRS_MS_DR: /^((m((rs?)|s))|Dr)$/iu,
	INLINE_PERIOD: new RegExp(`${UNICODE_W}[.]${UNICODE_W}`, "iu"),
	UC_ELSEWHERE: new RegExp(`^[${PUNCT}]*?[a-zA-Z]+[A-Z]+?`, "u"),
	CAPFIRST: new RegExp(`^[${PUNCT}]*?(${UNICODE_W})`, "u"),
	APOS_SECOND: new RegExp(`^[dol]['‘]${UNICODE_W}+(?:['s]{2})?$`, "iu"),
	UC_INITIALS: /^(?:[A-Z]\.|[A-Z]\.[A-Z])+$/u,
	CONSONANTS_RE: /^[bcdfghjklmnpqrstvwxz]+$/iu,
};

export function referenceTitlecase(text: string, smallFirstLast = true): string {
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

			if (P.APOS_SECOND.test(word)) {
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

			const macMatch = P.MAC_MC.exec(word);
			if (macMatch) {
				tcLine.push(`${pyCapitalize(macMatch[1] as string)}${referenceTitlecase(macMatch[2] as string, true)}`);
				continue;
			}

			if (P.MR_MRS_MS_DR.test(word)) {
				const cps = codePoints(word);
				word = pyUpper(fromCodePoints(cps.slice(0, 1))) + fromCodePoints(cps.slice(1));
				tcLine.push(word);
				continue;
			}

			if (P.INLINE_PERIOD.test(word) || (!allCaps && P.UC_ELSEWHERE.test(word))) {
				tcLine.push(word);
				continue;
			}
			if (P.SMALL_WORDS.test(word)) {
				tcLine.push(pyLower(word));
				continue;
			}

			if (word.includes("/") && !word.includes("//")) {
				tcLine.push(
					word
						.split("/")
						.map((t) => referenceTitlecase(t, false))
						.join("/"),
				);
				continue;
			}

			if (word.includes("-")) {
				tcLine.push(
					word
						.split("-")
						.map((t) => referenceTitlecase(t, false))
						.join("-"),
				);
				continue;
			}

			if (allCaps) {
				word = pyLower(word);
			}

			// A term with all consonants should be considered an acronym, unless too short.
			if (P.CONSONANTS_RE.test(word) && codePoints(word).length > 2) {
				tcLine.push(pyUpper(word));
				continue;
			}

			// Just a normal word that needs to be capitalized (CAPFIRST is ^-anchored,
			// so replace() touches at most one match, like Python's sub on it).
			tcLine.push(word.replace(P.CAPFIRST, (m) => pyUpper(m)));
		}

		if (smallFirstLast && tcLine.length > 0) {
			tcLine[0] = (tcLine[0] as string).replace(
				P.SMALL_FIRST,
				(_m, g1: string, g2: string) => `${g1}${pyCapitalize(g2)}`,
			);
			const last = tcLine.length - 1;
			tcLine[last] = (tcLine[last] as string).replace(P.SMALL_LAST, (m) => pyCapitalize(m));
		}

		let result = tcLine.join(" ");
		result = result.replace(P.SUBPHRASE, (_m, g1: string, g2: string) => `${g1}${pyCapitalize(g2)}`);
		processed.push(result);
	}
	return processed.join("\n");
}
