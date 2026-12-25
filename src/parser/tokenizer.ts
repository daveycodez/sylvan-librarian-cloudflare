/**
 * Port of the lexer half of api/parsing/hand_parser.py.
 *
 * Operates on code points (Python string indexing), so positions and word
 * boundaries match Python for astral-plane characters too.
 */

import { LexError } from "./errors";
import { isAlphaCp, PyNumber } from "./pystr";
import { braceCloseIndex, findCloseIndex, QUOTE_CHARS, unescapeSpan } from "./spans";

export enum TT {
	WORD = "WORD", // [a-zA-Z_][a-zA-Z0-9_.]* (includes digits-then-letters like "2rr")
	NUMBER = "NUMBER", // integer or float
	QUOTED = "QUOTED", // "..." or '...'
	REGEX = "REGEX", // /pattern/
	MANA = "MANA", // {W}, {2/R}, …
	OP = "OP", // : = != >= <= > <
	PLUS = "PLUS",
	MINUS = "MINUS",
	STAR = "STAR",
	SLASH = "SLASH",
	LPAREN = "LPAREN",
	RPAREN = "RPAREN",
	BANG = "BANG", // ! (exact-name prefix)
	EOF = "EOF",
}

export interface Token {
	readonly type: TT;
	readonly value: string | PyNumber;
	readonly pos: number;
	readonly spaceBefore: boolean;
	/**
	 * A NUMBER's spelling in the query, which its `value` does not keep: `0796` is the int 796 and
	 * `1.50` the float 1.5. Wherever a NUMBER is read as TEXT — a value glued from hyphenated
	 * pieces, like the UUID `9afd8f12-0796-4500-aaa3-10b4a46ef6ec` — it is this, never `value`.
	 */
	readonly raw?: string;
}

// `~` IS AN ORDINARY VALUE CHARACTER, and leaving it out of both sets made every BARE spelling a
// LEX ERROR instead of a search: `o:~` fell through to "Unexpected character" below, while
// api.scryfall.com answers 19,407 for it (2026-09-18). Measured there the same day, EVERY shape
// parses and only the alias matches — `o:~x` 0, `o:a~b` 0, `name:~` 0, `t:~` 0 and a bare `~` 0,
// not one of them a query error — so it is word-START and word-CONTINUATION both, and not a token
// of its own. `o:a~b` is what settles the continuation half: it is a valid empty search there, so
// the tilde joins the word rather than splitting it.
//
// The QUOTED spellings never had this problem, which is why the bug outlived the engine-side fix:
// `o:"~"` lexes as a QUOTED token and reaches the engine intact, so only the unquoted form threw.
const WORD_START = new Set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_~");
const WORD_CONT = new Set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789.~");
const DIGIT = new Set("0123456789");
const SPACE = new Set(" \t\r\n");
// A comma standing on its own is a natural-language separator, skipped like whitespace
// (Scryfall: "rograkh , son" filters exactly as "rograkh son"). A comma ATTACHED to a word
// stays part of that word's token — see scanWordEnd — so a field value keeps it verbatim
// (Scryfall: "t:goblin," matches nothing) while a bare name sheds it in bareNameNode.
const SKIPPED = new Set([...SPACE, ","]);

/**
 * The four typographic quotes Scryfall folds before lexing, and the only four.
 *
 * Every word processor and phone keyboard turns a typed apostrophe into U+2019 and typed double
 * quotes into U+201C/U+201D, so a pasted query carries them constantly — and this parser read them
 * as ordinary letters, which made `name:"Gaea’s Blessing"` a search for a card whose name contains
 * a curly apostrophe: no rows, no error, no clue.
 *
 * Measured against api.scryfall.com (2026-08-16) by putting each candidate around a phrase and
 * asking whether the phrase searched as ONE term (`o:Xdraw a cardX` → 2,544 rows means X delimits
 * a string). U+2018/U+2019 fold to the ASCII apostrophe and U+201C/U+201D to the ASCII double
 * quote; every other quotation-shaped character stays literal and matches nothing — guillemets
 * « » ‹ ›, low-9 „ ‚, primes ′ ″ ‵, fullwidth ＂ ＇, CJK brackets 「」『』, ornate ❛❜❝❞, backtick,
 * acute, U+02BC.
 *
 * It is a CHARACTER substitution over the whole query, not a rule about quoted regions:
 * `name:"Gaea’s Blessing"` finds Gaea's Blessing, which it could not if the curly apostrophe were
 * left alone INSIDE the double quotes, and `name:‘Gaea"s Blessing’` finds nothing, exactly as
 * `name:'Gaea"s Blessing'` does. Both directions had to be measured, because folding all four to
 * `"` fits the first observation and fails the second.
 *
 * It lived only on the compat surface until now, so `/search` and the web UI rejected the very
 * quotes their own search box produces.
 */
const TYPOGRAPHIC_QUOTES: ReadonlyMap<string, string> = new Map([
	["‘", "'"],
	["’", "'"],
	["“", '"'],
	["”", '"'],
]);

/** The keys of TYPOGRAPHIC_QUOTES. */
const TYPOGRAPHIC_QUOTE = /[‘’“”]/g;

/** Fold the four typographic quotes Scryfall folds; every other character is left alone. */
export function foldTypographicQuotes(query: string): string {
	return query.replace(TYPOGRAPHIC_QUOTE, (ch) => TYPOGRAPHIC_QUOTES.get(ch) as string);
}

/** A letter outside ASCII. The sets above hold the ASCII ones, so no space or parenthesis asks the Unicode tables. */
function isNonAsciiLetter(c: string): boolean {
	const cp = c.codePointAt(0) as number;
	return cp > 0x7f && isAlphaCp(cp);
}

/** ASCII identifier start, or any Unicode letter — accented card names, e.g. Éowyn (#649). */
function isWordStart(c: string): boolean {
	return WORD_START.has(c) || isNonAsciiLetter(c);
}

/** ASCII identifier continuation, or any Unicode letter (#649). Exported for the balancer and the
 * compat term policy, which must agree with the lexer on what an apostrophe inside a word is. */
export function isWordCont(c: string): boolean {
	return WORD_CONT.has(c) || isNonAsciiLetter(c);
}

/**
 * Advance j past word-continuation characters and return the word's end.
 *
 * Beyond `isWordCont`, a word carries commas ("rograkh," — Scryfall keeps them on the token,
 * and bare names shed them later in `bareNameNode`) and apostrophes that are not opening a
 * quoted string: "urza's", and "urza'" mid-type. The lookahead keeps a LEADING quote of an
 * actual quoted string, as in name:'power', lexing as a QUOTED token exactly as before.
 *
 * End of input counts as "followed by more word", not as "followed by a quote". Without that,
 * "urza'" — every typeahead keystroke on the way to "urza's" — was a lex error, and the only
 * way the balancer could rescue it was to append a second apostrophe. That parsed, but as
 * `urza` AND an empty quoted string, so the search silently widened to every card containing
 * "urza" and the explanation rendered "the name contains Urza and " with nothing after the
 * "and". Deliberately NOT "preceded by a word char", which would also swallow the first
 * apostrophe of "urza''" and leave the second one opening a string that never closes.
 */
function scanWordEnd(src: string[], n: number, j: number, cont: (c: string) => boolean = isWordCont): number {
	while (j < n) {
		const c = src[j] as string;
		const apostropheInWord = c === "'" && (j + 1 >= n || cont(src[j + 1] as string));
		if (!(cont(c) || c === "," || apostropheInWord)) break;
		j += 1;
	}
	return j;
}

/**
 * How a caller wants the lexer to read characters upstream's grammar has no use for.
 *
 * `scryfallWords`: read every character as api.scryfall.com reads it, which ONLY the
 * Scryfall-compatible surface asks for. Upstream's hand_parser.py refuses each of the characters
 * below ("Unexpected character", "Unclosed quote", "Unclosed '{'") or gives it a reading Scryfall
 * does not, so `/search`, which keeps upstream's contract, lexes without this and still answers
 * `a]b` with its 400.
 *
 * `[` and `]` came first (2026-10-25), as ordinary word characters, start and continuation both.
 *
 * Measured on api.scryfall.com 2026-10-25 (anchor `t:goblin` = 561): a bracket is one more
 * character of whatever word it touches, at the start, middle or end of it, and the column decides
 * what that means. The collated name drops it — `t:goblin a]b`, `a[b`, `a[]b`, `[ab]`, `a]-b`,
 * `(a]b)` and `name:a]b` are all `t:goblin ab`'s 14, `lightning]`, `[lightning`, `light[]ning` and
 * `[[lightning]]` are `lightning`'s 67, `!ponder]` and `![ponder]` are `!ponder`'s 1, and `]` or `[`
 * alone collates to nothing and matches every goblin (561; `-]` 404). A literal column keeps it:
 * `t:goblin o:a]b`, `t:gob]lin`, `t:goblin]` and the QUOTED `"a]b"` / `name:"a]b"` are 404, and
 * `o:[` is the 31 cards whose text holds one. Not one of them is a query error there; every one of
 * them was `400 Failed to parse query` on /cards/search.
 *
 * The rest followed the same day. Measured on api.scryfall.com, each printable punctuation
 * character alone, at the start, middle and end of a bare word, after `-`, inside a `name:`, `t:`
 * and `o:` value and quoted (anchor `t:goblin` = 561, `t:goblin ab` = 14, `t:goblin b` = 330):
 *
 *   ? ; & | @ $ % { } * and the backtick
 *                    ONE MORE CHARACTER OF THE WORD it touches, wherever it stands —
 *                    the bracket's rule exactly: `t:goblin a?b` 14, `?b` and `b?` 330, `?` alone 561,
 *                    `-?` 404, `name:a?b` 14, and a literal column keeps it: `t:go?blin` 404, `o:?` 7,
 *                    `o:&` 18, `o:|` 87, `o:{` and `o:}` 12,515 (the cards whose text holds one),
 *                    `o:*` 404. A `{` a `}` closes is still a mana symbol.
 *   `# ^ +`          the same — `o:#` 1, `o:+` 7,615, `t:go#blin` 404 — except that Scryfall's name
 *                    collation KEEPS them where this port's deletes them, so `t:goblin a#b`, `#b`,
 *                    `#` and `^` are 404 and `-#` 561, and `+` alone is +2 Mace's 1. The compat term
 *                    policy spells those names for the parser (query-terms.ts KEPT_IN_NAMES_RE).
 *   `\`              a character to the lexer; what it means is the term's business (query-terms.ts
 *                    BACKSLASH_ESCAPE_RE): an escape inside a value, a separator in a bare word.
 *   `.`              starts a word as well as continuing one: `t:goblin .b` 330, `.` 561, `o:.` 32,079.
 *   `!`              with no word glued behind it is a character of the word before it, or a word
 *                    of its own: `t:goblin b!` 330, `!` 561, `-!` 404, `o:!` 124. Glued to a word
 *                    behind it, it is the exact-name prefix it always was (`t:goblin !b` 404).
 *   `"` and `'`      that nothing closes are characters: `t:goblin "b` 330, `a"b` 14, `"` 561,
 *                    `o:"` 1,352, `o:'` 8,009. A quote that closes still opens a string.
 *
 * Each was `400 Failed to lex query` or `Failed to parse query` on /cards/search.
 */
export interface LexOptions {
	readonly scryfallWords?: boolean;
}

/** The characters `scryfallWords` makes ordinary word characters, at a word's start or inside it. */
const SCRYFALL_WORD_PUNCTUATION = new Set("[]?;&|@$%`#^+*\\}.");
const QUOTE_OR_BRACE = new Set(["'", '"', "{"]);

/**
 * Find the `quote` closing a string opened before `start` and unescape its content, or null if the
 * string is unterminated. The walk is spans.findCloseIndex — the balancer's — so the lexer and
 * balancer can't drift on where an escaped quote ends; `sawEscape` comes free from it, so the common
 * no-backslash case skips the unescape pass entirely.
 */
function closedQuote(
	src: readonly string[],
	start: number,
	quote: string,
): { closeIndex: number; content: string } | null {
	const { closeIndex, sawEscape } = findCloseIndex(src, start, quote);
	if (closeIndex === null) return null;
	const content = src.slice(start, closeIndex).join("");
	return { closeIndex, content: sawEscape ? unescapeSpan(content) : content };
}

/**
 * Find the '/' closing a regex opened before `start`, unescaping ONLY `\/` → `/`; null if
 * unterminated. Every other backslash sequence (`\d`) is left for the regex engine to interpret.
 */
function closedRegex(src: readonly string[], start: number): { closeIndex: number; content: string } | null {
	const { closeIndex, sawEscape } = findCloseIndex(src, start, "/");
	if (closeIndex === null) return null;
	const content = src.slice(start, closeIndex).join("");
	return { closeIndex, content: sawEscape ? content.replaceAll("\\/", "/") : content };
}

/** A letter or digit of ASCII: a word character on every surface. */
export function isAsciiAlnum(c: string): boolean {
	return (c >= "a" && c <= "z") || (c >= "0" && c <= "9") || (c >= "A" && c <= "Z");
}

/** A word character on the Scryfall-compatible surface (`LexOptions.scryfallWords`), quotes and braces aside. */
export function isScryfallWordCont(c: string): boolean {
	return WORD_CONT.has(c) || SCRYFALL_WORD_PUNCTUATION.has(c) || isNonAsciiLetter(c);
}

/**
 * Whether the `"`, `'` or `{` at `pos` is a CHARACTER under `scryfallWords` rather than the start of
 * a string or a mana symbol: nothing closes it. Exported for the compat term policy's scanners,
 * which must agree with the lexer on where a term ends.
 */
export function isUnclosedOpener(src: readonly string[], pos: number): boolean {
	const c = src[pos] as string;
	if (c === "{") return braceCloseIndex(src, pos + 1) === null;
	return findCloseIndex(src, pos + 1, c).closeIndex === null;
}

/**
 * A word under `scryfallWords`, from `j` to its end. Beyond `scanWordEnd`, a quote glued to the end
 * of a word is one more character of it, closed or not (`t:goblin a"b"` is `t:goblin ab`'s 14 on
 * api.scryfall.com), as is a `{` nothing closes and a `!` with no word glued behind it (`b!` 330).
 */
function scanScryfallWordEnd(src: string[], n: number, j: number): number {
	while (j < n) {
		const c = src[j] as string;
		if (isScryfallWordCont(c) || c === "," || c === "'" || c === '"') {
			j += 1;
			continue;
		}
		if (c === "{" && isUnclosedOpener(src, j)) {
			j += 1;
			continue;
		}
		if (c === "!" && bangStandsAlone(src, n, j)) {
			j += 1;
			continue;
		}
		break;
	}
	return j;
}

/** A `!` with nothing glued behind it — the end of input, a space, a comma or a closing parenthesis. */
function bangStandsAlone(src: readonly string[], n: number, j: number): boolean {
	if (j + 1 >= n) return true;
	const next = src[j + 1] as string;
	return SKIPPED.has(next) || next === ")";
}

/** Lex a query string into a flat list of Tokens, terminated by an EOF token. */
export function tokenize(source: string, options: LexOptions = {}): Token[] {
	const src = [...source]; // code points
	const scryfall = options.scryfallWords === true;
	const wordCont = scryfall ? isScryfallWordCont : isWordCont;
	const n = src.length;
	const wordEnd = scryfall
		? (j: number) => scanScryfallWordEnd(src, n, j)
		: (j: number) => scanWordEnd(src, n, j, wordCont);
	const tokens: Token[] = [];
	let pos = 0;
	let spaceBefore = false;

	const push = (type: TT, value: string | PyNumber, start: number, sb: boolean, raw?: string) => {
		tokens.push(
			raw === undefined
				? { type, value, pos: start, spaceBefore: sb }
				: { type, value, pos: start, spaceBefore: sb, raw },
		);
	};
	const slice = (a: number, b: number) => src.slice(a, b).join("");

	while (pos < n) {
		const cur = src[pos] as string;
		if (SKIPPED.has(cur)) {
			while (pos < n && SKIPPED.has(src[pos] as string)) pos++;
			spaceBefore = true;
			continue;
		}

		const start = pos;
		const sb = spaceBefore;
		spaceBefore = false;
		const c = cur;

		// The compat surface's word characters — see LexOptions.scryfallWords. First, because `+`, `*`
		// and an unclosed quote or brace each have another reading below that Scryfall never gives
		// them; a lone `!` is a word of its own there.
		if (
			scryfall &&
			(SCRYFALL_WORD_PUNCTUATION.has(c) ||
				(QUOTE_OR_BRACE.has(c) && isUnclosedOpener(src, pos)) ||
				(c === "!" && bangStandsAlone(src, n, pos)))
		) {
			pos = wordEnd(pos + 1);
			push(TT.WORD, slice(start, pos), start, sb);
			continue;
		}

		// {mana symbol}. braceCloseIndex is shared with the balancer (spans.ts): both have to agree
		// that a '{...}' is opaque whatever it holds, or the balancer reads the ')' in '(mana:{)})'
		// as query structure and rejects a query the lexer accepts — upstream #905's bug class,
		// with braces in place of quotes.
		if (c === "{") {
			const end = braceCloseIndex(src, pos + 1);
			if (end === null) {
				throw new LexError(`Unclosed '{' at position ${pos}`);
			}
			pos = end + 1;
			push(TT.MANA, slice(start, pos), start, sb);
			continue;
		}

		// Quoted string. The escape-skipping walk is the balancer's `findCloseIndex`, so the two
		// cannot disagree that a backslash escapes the next character (upstream #905: the balancer
		// read the ' in 'don\'t' as the close and appended a quote the lexer never wanted).
		if (QUOTE_CHARS.has(c)) {
			const closed = closedQuote(src, pos + 1, c);
			if (closed === null) {
				throw new LexError(`Unclosed quote at position ${start}`);
			}
			pos = closed.closeIndex + 1;
			push(TT.QUOTED, closed.content, start, sb);
			continue;
		}

		// Operators >= <= != : = > <  and  ! (bang)
		if (c === ">") {
			if (pos + 1 < n && src[pos + 1] === "=") {
				push(TT.OP, ">=", start, sb);
				pos += 2;
			} else {
				push(TT.OP, ">", start, sb);
				pos += 1;
			}
			continue;
		}
		if (c === "<") {
			if (pos + 1 < n && src[pos + 1] === "=") {
				push(TT.OP, "<=", start, sb);
				pos += 2;
			} else {
				push(TT.OP, "<", start, sb);
				pos += 1;
			}
			continue;
		}
		if (c === "!") {
			if (pos + 1 < n && src[pos + 1] === "=") {
				push(TT.OP, "!=", start, sb);
				pos += 2;
			} else {
				push(TT.BANG, "!", start, sb);
				pos += 1;
			}
			continue;
		}
		if (c === ":") {
			push(TT.OP, ":", start, sb);
			pos += 1;
			continue;
		}
		if (c === "=") {
			push(TT.OP, "=", start, sb);
			pos += 1;
			continue;
		}

		// Slash: a regex only opens in value position — directly after a comparison operator, which
		// is the only place the parser accepts one. Anywhere else '/' is arithmetic division.
		//
		// Without the guard the scan is greedy across the whole remaining query, so the division in
		// "power/2>1 name:/a/" swallows "2>1 name:" as a pattern and the query cannot parse at all
		// (upstream #908). Value position is unambiguous: division needs a left operand, and the
		// operator just consumed that slot.
		if (c === "/") {
			const prev = tokens.length > 0 ? tokens[tokens.length - 1] : undefined;
			const inValuePosition = prev !== undefined && prev.type === TT.OP;
			const closed = inValuePosition ? closedRegex(src, pos + 1) : null;
			if (closed === null) {
				// Division, or an unterminated regex falling back to division.
				push(TT.SLASH, "/", start, sb);
				pos += 1;
			} else {
				push(TT.REGEX, closed.content, start, sb);
				pos = closed.closeIndex + 1;
			}
			continue;
		}

		// Single-char arithmetic / grouping
		if (c === "+") {
			push(TT.PLUS, "+", start, sb);
			pos += 1;
			continue;
		}
		if (c === "-") {
			push(TT.MINUS, "-", start, sb);
			pos += 1;
			continue;
		}
		if (c === "*") {
			push(TT.STAR, "*", start, sb);
			pos += 1;
			continue;
		}
		if (c === "(") {
			push(TT.LPAREN, "(", start, sb);
			pos += 1;
			continue;
		}
		if (c === ")") {
			push(TT.RPAREN, ")", start, sb);
			pos += 1;
			continue;
		}

		// Number — if immediately followed by word chars, treat as WORD ("2rr", "40k-model" prefix)
		if (DIGIT.has(c)) {
			let j = pos + 1;
			while (j < n && DIGIT.has(src[j] as string)) j++;
			if (j < n && src[j] === "." && j + 1 < n && DIGIT.has(src[j + 1] as string)) {
				j++;
				while (j < n && DIGIT.has(src[j] as string)) j++;
			}
			const text = slice(pos, j);
			if (j < n && wordCont(src[j] as string)) {
				j = wordEnd(j);
				push(TT.WORD, slice(pos, j), start, sb);
			} else if (text.includes(".")) {
				const value = Number(text);
				// A literal past the double range would serialize as `inf`, which is not JSON,
				// and the engine refuses it either way; refusing it here is the ordinary 400.
				if (!Number.isFinite(value)) throw new LexError(`Number out of range at position ${start}`);
				push(TT.NUMBER, PyNumber.float(value), start, sb, text);
			} else {
				push(TT.NUMBER, PyNumber.int(BigInt(text)), start, sb, text);
			}
			pos = j;
			continue;
		}

		// Word
		if (isWordStart(c)) {
			const j = wordEnd(pos + 1);
			push(TT.WORD, slice(pos, j), start, sb);
			pos = j;
			continue;
		}

		throw new LexError(`Unexpected character ${JSON.stringify(c)} at position ${pos}`);
	}

	tokens.push({ type: TT.EOF, value: "", pos: n, spaceBefore });
	return tokens;
}
