/**
 * Port of the recursive-descent parser half of api/parsing/hand_parser.py.
 *
 * Structure and method names mirror the Python Parser class one-to-one so that
 * upstream diffs of hand_parser.py can be hand-applied here.
 */

import { CardAttributeNode, CardBinaryOperatorNode, ExactNameNode } from "./card-query-nodes";
import {
	ALIAS_TO_FIELD_INFOS,
	COLOR_ALIAS_TO_CODES,
	COLOR_COUNT_NAMES,
	COLUMN_SCOPED_COUNT_NAMES,
	type ParserClass,
	ParserClass as PC,
} from "./db-info";
import { InternalParseError, LexError, ParseError } from "./errors";
import { firstInvalidManaSymbol } from "./mana-symbols";
import {
	AndNode,
	BinaryOperatorNode,
	DIRECTIVE_NAMES,
	DirectiveNode,
	flattenNestedOperations,
	ManaValueNode,
	NotNode,
	NumericValueNode,
	OrNode,
	Query,
	type QueryNode,
	RegexValueNode,
	StringValueNode,
	TrueNode,
} from "./nodes";
import { PyNumber, pyLower, pyStr, pyStrip, pyUpper } from "./pystr";
import { MAX_ARITH_CHAIN, MAX_GROUP_DEPTH, QueryBudgetExceeded } from "./query-budget";
import { setReleaseDate } from "./set-dates.gen";
import { foldTypographicQuotes, type LexOptions, type Token, TT, tokenize } from "./tokenizer";

/** Python `repr()` of a plain string, for the one message that interpolates `{invalid!r}`. */
function pyRepr(s: string): string {
	const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
	let body = "";
	for (const ch of s) {
		if (ch === "\\") body += "\\\\";
		else if (ch === quote) body += `\\${quote}`;
		else if (ch === "\n") body += "\\n";
		else if (ch === "\r") body += "\\r";
		else if (ch === "\t") body += "\\t";
		else body += ch;
	}
	return `${quote}${body}${quote}`;
}

// ── Alias → parser-class lookup ──────────────────────────────────────────────

// Build once from db-info; prefer NUMERIC for dual-class aliases (cn, number)
// so bare integers route to the numeric branch, matching pyparsing behaviour.
const ALIAS_TO_PC: ReadonlyMap<string, ParserClass> = (() => {
	const map = new Map<string, ParserClass>();
	for (const [alias, fis] of ALIAS_TO_FIELD_INFOS) {
		const classes = new Set(fis.map((fi) => fi.parserClass));
		map.set(
			alias.toLowerCase(),
			classes.has(PC.NUMERIC) ? PC.NUMERIC : (fis[0] as { parserClass: ParserClass }).parserClass,
		);
	}
	return map;
})();

// On Scryfall '!' is an alias for '=' on these classes only (verified live, upstream #903 cause
// C) — on TEXT/LEGALITY it isn't an operator at all, and a trailing bang there falls through to
// the existing exact-name-prefix reading of the next factor instead. NUMERIC takes it too, in its
// own branch below. The alias also only holds when the bang is GLUED to both sides: measured
// live, `c!w` is 5,071 where `c !w` is 0 and `c! w` / `cmc! 3` are not the alias either — a
// spaced bang keeps the exact-name-prefix reading a space always had.
const BANG_ALIAS_CLASSES: ReadonlySet<ParserClass> = new Set([PC.COLOR, PC.MANA, PC.RARITY, PC.YEAR, PC.DATE]);

/** Whether a `!` glued between `keyword` and a value is the `=` alias above (`c!w`, `pow!2`). */
export function bangIsEqualsAfter(keyword: string): boolean {
	const pc = ALIAS_TO_PC.get(keyword.toLowerCase());
	return pc !== undefined && (pc === PC.NUMERIC || BANG_ALIAS_CLASSES.has(pc));
}

// Aliases that have BOTH a NUMERIC and a TEXT mapping (only cn / number today).
const DUAL_NUM_TEXT: ReadonlySet<string> = (() => {
	const set = new Set<string>();
	for (const [alias, fis] of ALIAS_TO_FIELD_INFOS) {
		if (fis.some((fi) => fi.parserClass === PC.NUMERIC) && fis.some((fi) => fi.parserClass === PC.TEXT)) {
			set.add(alias.toLowerCase());
		}
	}
	return set;
})();

const NUMERIC_ALIASES: ReadonlySet<string> = new Set(
	[...ALIAS_TO_PC].filter(([, pc]) => pc === PC.NUMERIC).map(([alias]) => alias),
);

// The set-valued names (`azorius`, `rainbow`) and the COUNT-valued ones (`m`, `gold`,
// `multicolored`) are one vocabulary as far as the value parser is concerned: both are words
// rather than letter strings. What separates them is what CardBinaryOperatorNode does with the
// result, not whether this parser will accept it.
const VALID_COLOR_NAMES: ReadonlySet<string> = new Set([...COLOR_ALIAS_TO_CODES.keys(), ...COLOR_COUNT_NAMES]);

// ...but ACCEPTANCE IS PER-COLUMN, because one name is. `any` is a produced_mana value and nothing
// else — Scryfall rejects `c:any` and `id:any` outright and ignores the term — so the vocabulary is
// precomputed per db column rather than being one global set. Every other name is in every column's
// set, which is why this reads as a widening of VALID_COLOR_NAMES and never as a restriction of it.
const VALID_COLOR_NAMES_BY_COLUMN: ReadonlyMap<string, ReadonlySet<string>> = new Map(
	[...COLUMN_SCOPED_COUNT_NAMES].map(([column, names]) => [column, new Set([...VALID_COLOR_NAMES, ...names])]),
);

/**
 * The colour names one COLOR alias accepts as a value.
 *
 * The alias is resolved to its db column the same way CardAttributeNode does — through
 * ALIAS_TO_FIELD_INFOS, filtered to the COLOR class — so every spelling of a column shares one
 * answer and no list of alias spellings has to be kept in step here.
 */
function validColorNamesFor(attr: string): ReadonlySet<string> {
	const fieldInfos = ALIAS_TO_FIELD_INFOS.get(pyLower(attr)) ?? [];
	const column = fieldInfos.find((fi) => fi.parserClass === PC.COLOR)?.dbColumnName;
	return (column === undefined ? undefined : VALID_COLOR_NAMES_BY_COLUMN.get(pyLower(column))) ?? VALID_COLOR_NAMES;
}

/**
 * The MANA-class aliases that take a REGEX, which is `mana`/`m` and NOT `devotion`.
 *
 * One parser class, two answers, measured on api.scryfall.com 2026-08-28: `mana:/p/ mv=1` is 9
 * and `devotion:/r/` is `400 All of your terms were ignored.` with `Invalid expression
 * “devotion:/r/” was ignored. Unknown regular expression keyword “devotion”.` — the same sentence
 * every non-whitelisted keyword gets. `devotion:{r}` still answers 5,290, so this is a statement
 * about the pattern form and not about the column.
 */
const MANA_REGEX_ALIASES: ReadonlySet<string> = new Set(["mana", "m"]);

const COLOR_LETTERS: ReadonlySet<string> = new Set("wubrgcWUBRGC");
const MIN_MTG_YEAR = 1992n;
const MAX_YEAR = 2040n;

function validateMtgYear(value: PyNumber, pos: number): bigint {
	if (value.isFloat) {
		throw new InternalParseError(`Expected integer year, got ${value.toString()} at position ${pos}`);
	}
	const year = value.toBigIntTruncated();
	if (!(MIN_MTG_YEAR <= year && year <= MAX_YEAR)) {
		throw new InternalParseError(
			`Year must be between ${MIN_MTG_YEAR} and ${MAX_YEAR}, got ${value.toString()} at position ${pos}`,
		);
	}
	return year;
}

const ARITH_OPS: ReadonlySet<TT> = new Set([TT.PLUS, TT.MINUS, TT.STAR, TT.SLASH]);

/**
 * The spellings of mana value — every alias db-info maps onto the `cmc` column, so a spelling
 * added there takes `even`/`odd` on the same commit.
 */
const MANA_VALUE_ALIASES: ReadonlySet<string> = new Set(
	[...ALIAS_TO_FIELD_INFOS]
		.filter(([, fis]) => fis.some((fi) => fi.parserClass === PC.NUMERIC && pyLower(fi.dbColumnName) === "cmc"))
		.map(([alias]) => alias.toLowerCase()),
);

/**
 * `mv:even` and `mv:odd` — the two WORDS Scryfall takes where a mana value goes, and the
 * remainder each one asks of `mana value mod 2`.
 *
 * Measured on api.scryfall.com 2026-10-03, corpus 33,649 (`mv>=0`):
 *
 *   mv:even  17,331   = cmc:even = manavalue=even = mv=even = mv:EVEN = mv:"even"
 *   mv:odd   16,317   = manavalue:odd = mv=odd = cmc=odd
 *   mv:even or mv:odd   33,648 — one short, and `-(mv:even or mv:odd)` is the one: Little Girl,
 *                       whose mana value is 0.5 and is NEITHER (`mv:even mv=0.5` and
 *                       `mv:odd mv=0.5` are both 404)
 *
 * It is the CARD's mana value, the same one `mv=` compares: a land is even (`mv:even mv=0` is all
 * 1,432 of `mv=0`), Fire // Ice is even on its joined 4, Delver of Secrets is odd on its front's
 * 1, the meld result Brisela is odd on its own 11, and Fireball's X is 0 so it is odd on the 1.
 *
 * So it is lowered to arithmetic the engine already evaluates — `(mv % 2) = 0` — rather than
 * given a node of its own: a half is neither remainder, a card with no mana value is neither,
 * and negation, `or` and the planner's joint-tuple narrowing all compose as they do for
 * `cmc+1<pow`. `%` is NOT lexed: nothing a user types reaches it but these two words.
 *
 * `:` and `=` only. Under `>` `>=` `<` `<=` `!=` Scryfall keeps the term and matches nothing
 * (`mv>even` 404, `-mv>even` 33,649), which is not a parity at all — the compat surface answers
 * that the way it answers `cmc>=notanumber`, and here it stays the parse error it was.
 */
const MANA_VALUE_PARITY: ReadonlyMap<string, bigint> = new Map([
	["even", 0n],
	["odd", 1n],
]);

/**
 * A token read as TEXT: a NUMBER as the query spelled it, anything else as its value.
 *
 * A text value is glued from the lexer's pieces, and a hyphen splits a UUID into WORD and NUMBER
 * tokens — `9afd8f12-0796-4500-aaa3-10b4a46ef6ec` lexes WORD MINUS NUMBER MINUS NUMBER MINUS WORD
 * MINUS WORD. Gluing the NUMBERs by value dropped `0796`'s leading zero, so `oracleid:` asked for
 * `9afd8f12-796-…`, which is no id: a 404 where api.scryfall.com answers Doubling Cube's four
 * printings, and one oracle id in every ~54 of the 2026-08-16 corpus (720 of 38,626) broken the
 * same way. Upstream's hand_parser.py had the same glue; upstream PR #1103 fixes it with
 * `Token.raw` / `Token.text`, and vendor/ carries that ahead of the pin.
 */
function textOf(tok: Token): string {
	return tok.raw ?? pyStr(tok.value);
}

function nameNode(value: string, literal = false): CardBinaryOperatorNode {
	return new CardBinaryOperatorNode(new CardAttributeNode("name", PC.TEXT), ":", new StringValueNode(value, literal));
}

/**
 * Implicit name filter for a BARE word, which sheds its natural-language commas.
 *
 * Scryfall filters "son," exactly as "son" (measured 2026-08-08: identical totals), so
 * "rograkh, son of rograkh" finds the card. Quoted names stay verbatim — only bare words
 * route here. Python's str.rstrip(",") strips every trailing comma, not just one.
 */
function bareNameNode(value: string): CardBinaryOperatorNode {
	return nameNode(value.replace(/,+$/, ""));
}

/** Mirrors datetime.date(...) constructor validation (year already range-checked). */
function isValidDate(year: number, month: number, day: number): boolean {
	if (month < 1 || month > 12) return false;
	const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
	const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] as number;
	return day >= 1 && day <= daysInMonth;
}

function pad2(v: bigint): string {
	const s = v.toString();
	return s.length < 2 ? `0${s}` : s;
}

/**
 * Whether `tok` is the word `and` / `or`, in any case. Asked up to three times of every word, so by
 * length first; no character outside ASCII upper-cases to one of these letters.
 */
function isConnector(tok: Token, connector: "AND" | "OR"): boolean {
	if (tok.type !== TT.WORD) return false;
	const word = tok.value as string;
	return word.length === connector.length && word.toUpperCase() === connector;
}

/**
 * What the grammar makes of a bare piece, where its tokens alone say so: true for a filter, false for
 * a value or a syntax error, null when it has to be parsed. Two shapes are answered:
 *
 *   `2`, `-1.5`, `1/1`, `2021-02-03`     numbers joined by single `/` and `-` are arithmetic
 *   `2rr`, `t-rex`, `will-o-the-wisp`    words joined by single hyphens are one name word
 *
 * parseWordPrimary refuses a connector and starts arithmetic at a NUMERIC alias; from any other word
 * it goes to parseHyphenatedName, which glues every hyphenated word and number behind it.
 */
export function bareReading(tokens: readonly Token[]): boolean | null {
	let i = tokens[0]?.type === TT.MINUS ? 1 : 0;
	const first = tokens[i] as Token;
	const isWord = first.type === TT.WORD;
	if (isWord) {
		if (isConnector(first, "AND") || isConnector(first, "OR")) return null;
		if (ALIAS_TO_PC.get(pyLower(first.value as string)) === PC.NUMERIC) return null;
	} else if (first.type !== TT.NUMBER) return null;
	for (;;) {
		const joint = tokens[++i] as Token;
		if (joint.type === TT.EOF) return isWord;
		if (joint.spaceBefore || !(joint.type === TT.MINUS || (joint.type === TT.SLASH && !isWord))) return null;
		const next = tokens[++i] as Token;
		if (next.spaceBefore || !(next.type === TT.NUMBER || (next.type === TT.WORD && isWord))) return null;
	}
}

/** Recursive descent parser for Scryfall query syntax. */
export class Parser {
	private pos = 0;

	/** Current `(` nesting depth, bounded by MAX_GROUP_DEPTH. Siblings do not accumulate. */
	private groupDepth = 0;

	constructor(private readonly tokens: Token[]) {}

	// ── token access ─────────────────────────────────────────────────────────

	peek(offset = 0): Token {
		const idx = this.pos + offset;
		return (idx < this.tokens.length ? this.tokens[idx] : this.tokens[this.tokens.length - 1]) as Token;
	}

	consume(): Token {
		const tok = this.tokens[this.pos] as Token;
		this.pos += 1;
		return tok;
	}

	expect(tt: TT): Token {
		const tok = this.consume();
		if (tok.type !== tt) {
			throw new InternalParseError(`Expected ${tt}, got ${pyStr(tok.value)} at position ${tok.pos}`);
		}
		return tok;
	}

	// ── top-level ─────────────────────────────────────────────────────────────

	parse(): Query {
		this.skipStraySlashes();
		if (this.peek().type === TT.EOF) {
			return new Query(new TrueNode());
		}
		const node = this.parseExpr();
		if (this.peek().type !== TT.EOF) {
			throw new InternalParseError(`Unexpected ${pyStr(this.peek().value)} at position ${this.peek().pos}`);
		}
		return new Query(node);
	}

	// ── expr: OR-level ────────────────────────────────────────────────────────

	parseExpr(): QueryNode {
		const operands = [this.parseAndExpr()];
		while (isConnector(this.peek(), "OR")) {
			this.consume();
			operands.push(this.parseAndExpr());
		}
		return operands.length === 1 ? (operands[0] as QueryNode) : new OrNode(operands);
	}

	// ── and_expr: AND-level with implicit AND ─────────────────────────────────

	parseAndExpr(): QueryNode {
		this.skipStraySlashes();
		const operands = [this.parseFactor()];
		this.skipStraySlashes();
		while (this.canStartFactor()) {
			if (isConnector(this.peek(), "AND")) {
				this.consume();
				this.skipStraySlashes();
			}
			operands.push(this.parseFactor());
			this.skipStraySlashes();
		}
		return operands.length === 1 ? (operands[0] as QueryNode) : new AndNode(operands);
	}

	/**
	 * A `/` BETWEEN TERMS IS NOTHING, as a comma is. Measured on api.scryfall.com 2026-10-04: every
	 * query below answers what it does with the slashes taken out, and carries no `warnings` key.
	 *
	 *   fire // ice    fire /ice    fire / ice    fire or // ice    fire / or ice    -fire // ice
	 *   o:fire /       o:"fire" /   cmc>=3 /      e:khm /           (fire // ice)    ( fire /)
	 *   // fire        fire //      t:goblin // fire                !fire /          fire or /
	 *
	 * A query of nothing but slashes (`/`, `//`) is "All of your terms were ignored." (400), the
	 * sentence an empty term earns; the compat surface says it before the parser is reached. Every
	 * one of these was `Failed to parse query` here, and `fire // ice` is what a user gets by pasting
	 * the name of a double-faced card.
	 *
	 * Only a slash the term before it did not take is stray: one glued to a bare name word is consumed
	 * there (`fire/ice`, parseHyphenatedName), one glued to a text value or an exact name is part of
	 * it (`o:1/1`, `name:colossus//dark`, `!lightning/bolt`), and arithmetic is parsed inside its own
	 * term. So a slash that reaches a term boundary was an error before this, and nothing that
	 * parsed changes.
	 */
	private skipStraySlashes(): void {
		while (this.peek().type === TT.SLASH) this.consume();
	}

	private canStartFactor(): boolean {
		const tok = this.peek();
		if (tok.type === TT.EOF || tok.type === TT.RPAREN) {
			return false;
		}
		if (tok.type === TT.WORD) {
			return !isConnector(tok, "OR"); // AND is consumed inline; OR ends the and_expr
		}
		if (tok.type === TT.MINUS) {
			return tok.spaceBefore; // space before - = negation prefix; no-space = trailing arith
		}
		return (
			tok.type === TT.NUMBER ||
			tok.type === TT.QUOTED ||
			tok.type === TT.REGEX ||
			tok.type === TT.MANA ||
			tok.type === TT.LPAREN ||
			tok.type === TT.BANG
		);
	}

	// ── factor: optional negation ─────────────────────────────────────────────

	parseFactor(): QueryNode {
		if (this.peek().type === TT.MINUS) {
			this.consume();
			const operand = this.parsePrimary();
			if (operand instanceof BinaryOperatorNode && ["+", "-", "*", "/"].includes(operand.operator)) {
				throw new InternalParseError("Cannot negate an arithmetic expression");
			}
			return new NotNode(operand);
		}
		return this.parsePrimary();
	}

	// ── primary ───────────────────────────────────────────────────────────────

	parsePrimary(): QueryNode {
		const tok = this.peek();
		if (tok.type === TT.LPAREN) {
			let lhs = this.parseGroup();
			if (ARITH_OPS.has(this.peek().type) && !this.peek().spaceBefore) {
				lhs = this.arithTail(lhs);
			}
			lhs = this.spacedArithTail(lhs);
			if (this.peek().type === TT.OP) {
				const op = this.consume().value as string;
				return new CardBinaryOperatorNode(lhs, op, this.parseNumExprValue());
			}
			return lhs;
		}
		if (tok.type === TT.BANG) {
			return this.parseExactName();
		}
		if (tok.type === TT.QUOTED) {
			this.consume();
			// A bare QUOTED term is `name:"…"`, and quoting still means "match this literally":
			// measured on api.scryfall.com 2026-08-16, `q="ft"` answers 362 exactly as
			// `q=name:"ft"` does, against the bare word `q=ft`'s 1,628.
			return nameNode(pyStr(tok.value), true);
		}
		if (tok.type === TT.WORD) {
			this.consume();
			return this.parseWordPrimary(pyStr(tok.value));
		}
		if (tok.type === TT.NUMBER) {
			return this.parseNumberPrimary();
		}
		if (tok.type === TT.MANA) {
			// bare mana outside attribute context — treat as implicit name
			this.consume();
			return nameNode(pyStr(tok.value));
		}
		if (tok.type === TT.STAR) {
			// A term that STARTS with `*` is a name search whose first character collates away —
			// `q=*ft*` answers 1,628 on Scryfall, exactly as `q=ft` does. Only reachable at the
			// start of a primary, where a multiplication has no left operand and this was a
			// parse error.
			this.consume();
			return this.parseHyphenatedName("*");
		}
		throw new InternalParseError(`Unexpected ${pyStr(tok.value)} at position ${tok.pos}`);
	}

	/**
	 * Parse a parenthesised sub-expression, bounded by MAX_GROUP_DEPTH.
	 *
	 * The counter is incremented for the duration of the nested parse and restored in `finally`, so
	 * SIBLING groups do not accumulate: `(a) (b)` is depth 1 twice, not 2. It is the nesting that
	 * costs stack, and nesting is what the bound is about.
	 *
	 * QueryBudgetExceeded is NOT an InternalParseError, deliberately: `parseQuery`'s catch turns
	 * those into `Failed to parse query: "…"`, and a budget rejection must keep its own
	 * non-disclosing message rather than being reported as a syntax error.
	 */
	parseGroup(): QueryNode {
		if (this.groupDepth >= MAX_GROUP_DEPTH) {
			throw new QueryBudgetExceeded("depth");
		}
		this.groupDepth += 1;
		try {
			this.consume(); // LPAREN
			if (this.peek().type === TT.RPAREN) {
				throw new InternalParseError("Empty parentheses are not allowed");
			}
			const inner = this.parseExpr();
			this.expect(TT.RPAREN);
			return inner;
		} finally {
			this.groupDepth -= 1;
		}
	}

	parseExactName(): QueryNode {
		this.consume(); // BANG
		const tok = this.peek();
		if (tok.type === TT.QUOTED) {
			this.consume();
			return new ExactNameNode(pyStr(tok.value));
		}
		if (tok.type === TT.WORD || tok.type === TT.SLASH) {
			// A slash glued to the word is part of the name, which the exact-name collation then
			// deletes: `!lightning/bolt`, `!lightning//bolt` and `!"lightning/bolt"` are Lightning
			// Bolt's 2 on api.scryfall.com (2026-10-04), and `!/fire` is `!fire`'s 1.
			let name = "";
			if (tok.type === TT.WORD) {
				this.consume();
				name = pyStr(tok.value);
			}
			name += this.glueSlashes();
			return new ExactNameNode(name);
		}
		throw new InternalParseError(`Expected word or quoted string after '!' at position ${tok.pos}`);
	}

	// ── word dispatch ─────────────────────────────────────────────────────────

	/**
	 * Consume a result-shape directive, or return null when this is not one.
	 *
	 * Scryfall accepts these inside the query string itself; they constrain
	 * presentation, not membership, so a directive parses to a DirectiveNode and
	 * `extractDirectives` strips it from the filter tree and hands it to the
	 * route layer. `dir` is Scryfall's short spelling of `direction` and sets the
	 * same parameter. Matching is on the WHOLE word, so `direct:` is unaffected.
	 */
	parseDirectivePrimary(word: string, wl: string, nextTok: Token): QueryNode | null {
		if (!DIRECTIVE_NAMES.includes(wl) || nextTok.type !== TT.OP || nextTok.value !== ":") {
			return null;
		}
		this.consume(); // ':'
		const valTok = this.peek();
		if (valTok.type === TT.WORD || valTok.type === TT.QUOTED || valTok.type === TT.NUMBER) {
			this.consume();
			let value = pyStr(valTok.value);
			// Glue hyphenated continuations, exactly as parseTextValue does. Without
			// this `prefer:usd-low` stops at `usd` and the dangling `-low` fails the
			// parse — which would make the hyphenated spellings Scryfall accepts, and
			// which _DIRECTIVE_PREFER enumerates, unreachable from inside a query.
			// A quoted value is already one token and needs no gluing.
			if (valTok.type !== TT.QUOTED) {
				while (
					this.peek().type === TT.MINUS &&
					!this.peek().spaceBefore &&
					(this.peek(1).type === TT.WORD || this.peek(1).type === TT.NUMBER) &&
					!this.peek(1).spaceBefore
				) {
					this.consume();
					value += `-${pyStr(this.consume().value)}`;
				}
			}
			return new DirectiveNode(wl, pyLower(value));
		}
		throw new InternalParseError(`Expected value after '${word}:' at position ${valTok.pos}`);
	}

	parseWordPrimary(word: string): QueryNode {
		const wl = pyLower(word);
		if (wl === "and" || wl === "or") {
			throw new InternalParseError(`Unexpected keyword ${word}`);
		}

		const pc = ALIAS_TO_PC.get(wl);
		const nextTok = this.peek();

		// ── result-shape directive (unique: / sort: / order: / direction: / dir: / prefer:) ──
		const directive = this.parseDirectivePrimary(word, wl, nextTok);
		if (directive !== null) {
			return directive;
		}

		// ── dual-class alias (cn / number): dispatch on value shape ──
		if (DUAL_NUM_TEXT.has(wl) && nextTok.type === TT.OP) {
			const op = this.consume().value as string;
			if (this.valueStartsNumber()) {
				return new CardBinaryOperatorNode(new CardAttributeNode(wl, PC.NUMERIC), op, this.parseNumExprValue());
			}
			return new CardBinaryOperatorNode(new CardAttributeNode(wl, PC.TEXT), op, this.parseTextValue(wl));
		}

		// ── NUMERIC attribute ──
		if (pc === PC.NUMERIC) {
			const numBangAlias = nextTok.type === TT.BANG && !nextTok.spaceBefore && !this.peek(1).spaceBefore;
			if (nextTok.type === TT.OP || numBangAlias) {
				const op = numBangAlias ? "=" : (nextTok.value as string);
				this.consume();
				const parity = this.parseManaValueParity(wl, op);
				if (parity !== null) {
					return parity;
				}
				return new CardBinaryOperatorNode(new CardAttributeNode(wl, PC.NUMERIC), op, this.parseNumExprValue());
			}
			if (ARITH_OPS.has(nextTok.type) && !nextTok.spaceBefore) {
				let lhs = this.arithTail(new CardAttributeNode(wl, PC.NUMERIC));
				if (lhs instanceof CardAttributeNode) {
					// The operator has no numeric term after it, so this is not arithmetic: `power-sink`
					// is the hyphenated name word `some-word` is, and `power*sink` the starred one.
					// Returning the bare attribute left the operator unconsumed and failed the parse.
					return this.parseHyphenatedName(word);
				}
				lhs = this.spacedArithTail(lhs);
				if (this.peek().type === TT.OP) {
					const op = this.consume().value as string;
					return new CardBinaryOperatorNode(lhs, op, this.parseNumExprValue());
				}
				return lhs; // standalone arith expression (e.g. cmc-power)
			}
			const lhs = this.spacedArithTail(new CardAttributeNode(wl, PC.NUMERIC));
			if (lhs instanceof CardAttributeNode) {
				// no arithmetic consumed → implicit name
				return bareNameNode(word);
			}
			if (this.peek().type === TT.OP) {
				const op = this.consume().value as string;
				return new CardBinaryOperatorNode(lhs, op, this.parseNumExprValue());
			}
			return lhs;
		}

		// ── known non-NUMERIC attribute ──
		const bangAlias =
			pc !== undefined &&
			nextTok.type === TT.BANG &&
			!nextTok.spaceBefore &&
			!this.peek(1).spaceBefore &&
			BANG_ALIAS_CLASSES.has(pc);
		if (pc !== undefined && (nextTok.type === TT.OP || bangAlias)) {
			const op = bangAlias ? "=" : (nextTok.value as string);
			this.consume();
			return new CardBinaryOperatorNode(new CardAttributeNode(wl, pc), op, this.parseValueForClass(pc, wl, op));
		}
		if (pc !== undefined) {
			// alias recognised but no operator → might still be a hyphenated bare word (e.g. "a-b-c")
			return this.parseHyphenatedName(word);
		}

		// ── unknown alias → implicit name, possibly hyphenated ──
		return this.parseHyphenatedName(word);
	}

	/**
	 * `mv:even` / `mv:odd`, lowered to `(mv % 2) = 0|1`; null when the value is anything else.
	 *
	 * Called with the operator already consumed, and consumes the word only when it IS one of the
	 * two — so every other value falls through to the numeric expression parser untouched. A
	 * quoted word is the same word (`mv:"even"` is 17,331 on api.scryfall.com, as `mv:even` is).
	 * See MANA_VALUE_PARITY for the measurements.
	 */
	private parseManaValueParity(alias: string, op: string): QueryNode | null {
		if ((op !== ":" && op !== "=") || !MANA_VALUE_ALIASES.has(alias)) {
			return null;
		}
		const tok = this.peek();
		if (tok.type !== TT.WORD && tok.type !== TT.QUOTED) {
			return null;
		}
		const remainder = MANA_VALUE_PARITY.get(pyLower(pyStr(tok.value)));
		if (remainder === undefined) {
			return null;
		}
		this.consume();
		return new CardBinaryOperatorNode(
			new CardBinaryOperatorNode(new CardAttributeNode(alias, PC.NUMERIC), "%", new NumericValueNode(PyNumber.int(2n))),
			"=",
			new NumericValueNode(PyNumber.int(remainder)),
		);
	}

	parseNumberPrimary(): QueryNode {
		const tok = this.consume(); // NUMBER
		let lhs: QueryNode = new NumericValueNode(tok.value as PyNumber);
		if (ARITH_OPS.has(this.peek().type) && !this.peek().spaceBefore && this.numTermStart(this.peek(1))) {
			lhs = this.arithTail(lhs);
		}
		lhs = this.spacedArithTail(lhs);
		if (this.peek().type === TT.OP) {
			const op = this.consume().value as string;
			return new CardBinaryOperatorNode(lhs, op, this.parseNumExprValue());
		}
		return lhs; // standalone numeric literal
	}

	// ── arithmetic helpers ────────────────────────────────────────────────────

	/**
	 * Consume spaced arithmetic operators (e.g. 'power - cmc', 'power + 1').
	 *
	 * For MINUS: requires space before the following operand too, distinguishing
	 * 'power - cmc' (arithmetic) from 'power -cmc' (negation of next factor).
	 * For +, *, /: no such requirement — they have no negation ambiguity.
	 */
	private spacedArithTail(lhsIn: QueryNode): QueryNode {
		let lhs = lhsIn;
		for (;;) {
			const tok = this.peek();
			if (!ARITH_OPS.has(tok.type) || !tok.spaceBefore) break;
			if (tok.type === TT.MINUS && !this.peek(1).spaceBefore) break;
			if (!this.numTermStart(this.peek(1))) break;
			this.checkArithChain(lhs);
			const op = this.consume().value as string;
			lhs = new CardBinaryOperatorNode(lhs, op, this.parseNumTerm());
		}
		return lhs;
	}

	/**
	 * Refuse to grow an arithmetic chain past MAX_ARITH_CHAIN (query-budget.ts). Chains are
	 * left-nested, so the length is the walk down `lhs`; bounded, so the walk is cheap. The same
	 * QueryBudgetExceeded as the parenthesis bound, which `parseQuery` lets through as a 400.
	 */
	private checkArithChain(lhs: QueryNode): void {
		let length = 0;
		let node: QueryNode = lhs;
		while (node instanceof BinaryOperatorNode) {
			length++;
			if (length >= MAX_ARITH_CHAIN) throw new QueryBudgetExceeded("depth");
			node = node.lhs;
		}
	}

	private numTermStart(tok: Token): boolean {
		return (
			tok.type === TT.NUMBER ||
			tok.type === TT.LPAREN ||
			(tok.type === TT.WORD && NUMERIC_ALIASES.has(pyLower(tok.value as string)))
		);
	}

	/** Consume arith ops (no preceding space) and terms to build arithmetic AST. */
	private arithTail(lhsIn: QueryNode): QueryNode {
		let lhs = lhsIn;
		for (;;) {
			const tok = this.peek();
			if (!ARITH_OPS.has(tok.type) || tok.spaceBefore) break;
			if (!this.numTermStart(this.peek(1))) break;
			this.checkArithChain(lhs);
			const op = this.consume().value as string;
			lhs = new CardBinaryOperatorNode(lhs, op, this.parseNumTerm());
		}
		return lhs;
	}

	parseNumTerm(): QueryNode {
		const tok = this.peek();
		if (tok.type === TT.NUMBER) {
			this.consume();
			return new NumericValueNode(tok.value as PyNumber);
		}
		if (tok.type === TT.WORD && NUMERIC_ALIASES.has(pyLower(tok.value as string))) {
			this.consume();
			return new CardAttributeNode(pyLower(tok.value as string), PC.NUMERIC);
		}
		if (tok.type === TT.LPAREN) {
			return this.parseGroup();
		}
		throw new InternalParseError(`Expected numeric term, got ${pyStr(tok.value)} at position ${tok.pos}`);
	}

	/** True if the value about to be parsed opens with a numeric literal, signed or not. */
	private valueStartsNumber(): boolean {
		if (this.peek().type === TT.NUMBER) return true;
		return this.peek().type === TT.MINUS && this.peek(1).type === TT.NUMBER;
	}

	/**
	 * Parse a numeric term that may carry a leading '-' sign (the -1 in 'power>-1').
	 *
	 * Only the leading term of a value expression may be signed. A '-' there has no competing
	 * reading — filter negation and binary subtraction both require a preceding operand, and a
	 * comparison operator has just consumed that position — so no spacing rule is needed to
	 * disambiguate it, unlike the '-' handling in spacedArithTail.
	 */
	parseSignedNumTerm(): QueryNode {
		if (this.peek().type === TT.MINUS && this.peek(1).type === TT.NUMBER) {
			this.consume(); // MINUS
			const tok = this.consume(); // NUMBER
			return new NumericValueNode((tok.value as PyNumber).negate());
		}
		return this.parseNumTerm();
	}

	/** Numeric expression in value context (spaces around arith ops are OK). */
	parseNumExprValue(): QueryNode {
		let lhs = this.parseSignedNumTerm();
		while (ARITH_OPS.has(this.peek().type) && this.numTermStart(this.peek(1))) {
			const tok = this.peek();
			if (tok.type === TT.MINUS && tok.spaceBefore && !this.peek(1).spaceBefore) break;
			this.checkArithChain(lhs);
			const op = this.consume().value as string;
			lhs = new CardBinaryOperatorNode(lhs, op, this.parseNumTerm());
		}
		return lhs;
	}

	// ── implicit name (possibly hyphenated) ───────────────────────────────────

	/**
	 * Build an implicit name node, greedily consuming no-space MINUS+WORD/NUMBER and STAR
	 * continuations.
	 *
	 * A bare term is a `name:` search, so `*` reaches it for the same reason it reaches
	 * `parseTextValue`: the collation deletes it. Measured 2026-08-16 — `q=ft*`, `q=*ft*` and
	 * `q=ft` all answer 1,628 on api.scryfall.com, and `q=godzilla*` answers `q=godzilla`'s 8.
	 *
	 * THE HYPHEN AND THE SLASH, AS A BARE WORD CARRIES THEM. Measured on api.scryfall.com
	 * 2026-10-04, one request per row:
	 *
	 *   fire-ice  fire--ice  fire-"ice"  fire-ice-     1, Fire // Ice — one word, however many
	 *                                                  hyphens join it and quoted or not
	 *   fire-  fire/  /fire                            324 = fire     a hyphen or slash with nothing
	 *   power-                                         77 = power     behind it is dropped
	 *   fire/ice  fire//ice  fire- ice                 4 = fire ice   a slash ENDS the word: two words
	 *   power/sink  power--sink  power-"sink"          1, Power Sink
	 *   fire/ice/x  fire+ice                           404
	 *
	 * So a run of hyphens glues what follows it — a word, a number or a quoted string — into the
	 * same name word (the collation deletes the hyphens either way), a run with nothing glued
	 * behind it is dropped, and a slash closes the word and is dropped, leaving what follows as
	 * the next term. Each of the six shapes was `Failed to parse query` here, for every word.
	 *
	 * Only where a NAME word is being read. In a value the two stay characters (`o:fire-` and
	 * `o:fire/ice` are 404 there), a leading `/` is not read (the lexer hands this a SLASH only
	 * after a word), and after a numeric alias this is reached only once `arithTail` has found no
	 * numeric term behind the operator — `power/2>1` and `cmc-1<3` are arithmetic as before.
	 */
	parseHyphenatedName(first: string): CardBinaryOperatorNode {
		let word = first;
		for (;;) {
			const next = this.peek();
			if (next.spaceBefore) break;
			if (next.type === TT.STAR) {
				this.consume();
				word += "*";
				continue;
			}
			if (next.type === TT.WORD || next.type === TT.NUMBER) {
				// Only reachable ACROSS a star (`*ft`): the lexer scans adjacent word characters
				// into one token, so two of them never touch on their own.
				this.consume();
				word += textOf(next);
				continue;
			}
			if (next.type === TT.MINUS) {
				let hyphens = 1;
				while (this.peek(hyphens).type === TT.MINUS && !this.peek(hyphens).spaceBefore) hyphens++;
				const after = this.peek(hyphens);
				const glued =
					!after.spaceBefore && (after.type === TT.WORD || after.type === TT.NUMBER || after.type === TT.QUOTED);
				const trailing = after.spaceBefore || after.type === TT.EOF || after.type === TT.RPAREN;
				if (!glued && !trailing) break;
				for (let i = 0; i < hyphens; i++) this.consume();
				if (!glued) break;
				this.consume();
				word += "-".repeat(hyphens) + (after.type === TT.QUOTED ? pyStr(after.value) : textOf(after));
				continue;
			}
			if (next.type === TT.SLASH) {
				// The word ends here; what follows the slashes, if anything, is the next term.
				while (this.peek().type === TT.SLASH && !this.peek().spaceBefore) this.consume();
				break;
			}
			break;
		}
		return bareNameNode(word);
	}

	// ── value parsers ─────────────────────────────────────────────────────────

	parseValueForClass(pc: ParserClass, attr: string, op: string): QueryNode {
		if (pc === PC.TEXT) {
			return this.parseTextValue(attr);
		}
		if (pc === PC.NUMERIC) {
			return this.parseNumExprValue();
		}
		if (pc === PC.COLOR) {
			return this.parseColorValue(attr);
		}
		if (pc === PC.MANA) {
			return this.parseManaValue(attr, op);
		}
		if (pc === PC.RARITY || pc === PC.LEGALITY) {
			return this.parseStringValue();
		}
		if (pc === PC.DATE) {
			return this.parseDateValue();
		}
		if (pc === PC.YEAR) {
			return this.parseYearValue();
		}
		throw new InternalParseError(`Unknown parser class ${pc}`);
	}

	/**
	 * The slashes glued to what was just read, and the words glued behind them: `fire//ice` after
	 * `fire`, `/fire` from the start. A slash stays a CHARACTER of a value or an exact name — the
	 * collation of `name:` and of `!` deletes it, and `o:` and `t:` keep it — and a slash with a
	 * space before it is not glued (it is stray between terms; skipStraySlashes).
	 */
	private glueSlashes(): string {
		let glued = "";
		while (this.peek().type === TT.SLASH && !this.peek().spaceBefore) {
			this.consume();
			glued += "/";
			const next = this.peek();
			if (!next.spaceBefore && (next.type === TT.WORD || next.type === TT.NUMBER)) {
				this.consume();
				glued += textOf(next);
			}
		}
		return glued;
	}

	/** Parse a text value: quoted string, regex, or bare word (with hyphenated continuation). */
	parseTextValue(attr: string): QueryNode {
		const tok = this.peek();
		if (tok.type === TT.QUOTED) {
			this.consume();
			// QUOTED, and `name:` reads that as "match this literally" — see StringValueNode.
			return new StringValueNode(pyStr(tok.value), true);
		}
		if (tok.type === TT.REGEX) {
			this.consume();
			return new RegexValueNode(pyStr(tok.value));
		}
		if (tok.type === TT.WORD || tok.type === TT.NUMBER || tok.type === TT.STAR || tok.type === TT.SLASH) {
			let word = "";
			if (tok.type !== TT.SLASH) {
				this.consume();
				word = tok.type === TT.STAR ? "*" : textOf(tok);
			}
			word += this.glueSlashes();
			// Greedily consume hyphenated and STARRED continuation (no space on either side).
			//
			// `*` IS AN ORDINARY CHARACTER IN A VALUE, not a wildcard and not an error. Scryfall
			// answers `name:ft*`, `name:*ft*`, `name:*ft` and `name:f*t` with the same 1,628 as
			// `name:ft` — because a bare `name:` value is COLLATED and `*` is one more
			// non-alphanumeric character to delete, exactly like the `-` in `name:lightning-bolt`
			// (2) and the `,` in `name:lightning,bolt` (2). It is not a tokenizer rule: the same
			// `*` in a column that is NOT collated stays put and finds nothing, which is what
			// `o:ft*`, `t:crea*ture`, `ft:cro*ft` and the QUOTED `name:"ft*"` all answer (404),
			// and `a:gu*ay` matches `a:guay` because artist is collated too. All measured on
			// api.scryfall.com 2026-08-16. This port rejected the character outright, so every
			// one of those was a 400 instead.
			for (;;) {
				const next = this.peek();
				if (next.spaceBefore) break;
				if (next.type === TT.STAR) {
					this.consume();
					word += "*";
					continue;
				}
				if (next.type === TT.WORD || next.type === TT.NUMBER) {
					this.consume();
					word += textOf(next);
					continue;
				}
				if (next.type === TT.SLASH) {
					word += this.glueSlashes();
					continue;
				}
				if (
					next.type === TT.MINUS &&
					(this.peek(1).type === TT.WORD || this.peek(1).type === TT.NUMBER) &&
					!this.peek(1).spaceBefore
				) {
					this.consume();
					word += `-${textOf(this.consume())}`;
					continue;
				}
				break;
			}
			return new StringValueNode(word);
		}
		throw new InternalParseError(`Expected value for ${attr}, got ${pyStr(tok.value)} at position ${tok.pos}`);
	}

	/**
	 * Parse a mana cost value: a sequence of mana symbols, words, or numbers (no gaps).
	 *
	 * `mana:/…/` IS A REAL REGEX, run against the printed mana cost STRING — not, as the slash
	 * form's colour twin one method down, a value with the delimiters skipped. Both readings
	 * answer the two rows that first raised the question (`mana:/p/ mv=1` and `mana:/\smp/ mv=1`
	 * are both 9, every one Phyrexian), so the discriminating probes are the ones a value reading
	 * cannot produce at all. Measured on api.scryfall.com 2026-08-28:
	 *
	 *   mana:/^{2}/          400 "Invalid regular expression: quantifier operand invalid."
	 *   mana:/g|w/ mv=1      1,276      alternation, which is not a mana symbol
	 *   mana:/[wu]/ mv=1     1,193      a character class, likewise
	 *   mana:/^{r}$/           526      anchored, against mana:{r}'s 6,852
	 *   mana:/}{/           26,815      every multi-symbol cost, a pure string artefact
	 *   mana:/rr/              404      because "{R}{R}" has no "rr" in it
	 *   mana:/2/             8,315      against mana:2's 19,692 — the character, not the generic
	 *   mana:/^$/            1,350      the cards with no mana cost at all
	 *   mana:/ /               435      = mana:/\/\// — split costs join as "{1}{R} // {1}{U}"
	 *   mana:/\smh/            605      Scryfall's own \s… shorthands apply here too
	 *
	 * The error sentence is the conclusive one: Scryfall compiled it. `m:` behaves identically
	 * (`m:/p/ mv=1` is 9), and `mana:/~/` is 404 — the self-reference alias is not expanded on
	 * this column, so `~` stays the literal tilde no cost contains.
	 *
	 * `mana:` is NOT on Scryfall's documented regex-keyword list (which names only `type:`,
	 * `oracle:`, `flavor:` and `name:`); the docs page is simply incomplete here, and the
	 * measurement is what this follows.
	 *
	 * THE ARM IS SCOPED TO `:` AND `=`, AND TO `mana`/`m`, because Scryfall's is. On every other
	 * operator the slashes go back to being value characters and the symbol lexer rejects them,
	 * QUOTING THE SLASHES BACK — `mana!=/^tap/` is `Unknown mana symbols “/^TAP/”` and
	 * `mana>=/{r}/` is `Unknown mana symbols “//”` (the `{R}` accepted, the delimiters not), while
	 * `mana=/{r}/` is 6,853, exactly `mana:/{r}/`. Falling through to the symbol path below is
	 * what reproduces both sentences, so the condition is the whole fix and not a guard on it.
	 */
	parseManaValue(attr: string, op: string): QueryNode {
		const tok = this.peek();
		let value: string;
		if (tok.type === TT.REGEX && MANA_REGEX_ALIASES.has(pyLower(attr)) && (op === ":" || op === "=")) {
			this.consume();
			return new RegexValueNode(pyStr(tok.value));
		}
		if (tok.type === TT.QUOTED) {
			this.consume();
			value = pyUpper(pyStr(tok.value));
		} else {
			const parts: string[] = [];
			for (;;) {
				const t = this.peek();
				if (t.type === TT.MANA || t.type === TT.WORD || t.type === TT.NUMBER) {
					if (parts.length > 0 && t.spaceBefore) break;
					this.consume();
					parts.push(pyStr(t.value));
				} else {
					break;
				}
			}
			if (parts.length === 0) {
				throw new InternalParseError(`Expected mana value at position ${this.peek().pos}`);
			}
			value = pyUpper(parts.join(""));
		}
		// A mana cost can only hold certain symbols, so anything else is a query that cannot match.
		// '{Q}' is a real symbol (untap) but never appears in a cost, which is why this asks what a
		// cost may contain rather than what Magic prints. Quoting a value is just an alternate way to
		// type it (e.g. to protect spaces), not an opt-out of this check — a quoted `mana:"q"` used to
		// skip straight to StringValueNode, so it silently matched every card via an empty cost dict.
		const invalid = firstInvalidManaSymbol(value);
		if (invalid !== null) {
			throw new InternalParseError(`Invalid mana symbol ${pyRepr(invalid)} at position ${tok.pos}`);
		}
		return new ManaValueNode(value);
	}

	/** Parse a simple string value: quoted string or bare word. */
	parseStringValue(): QueryNode {
		const tok = this.peek();
		if (tok.type === TT.QUOTED) {
			this.consume();
			return new StringValueNode(pyStr(tok.value));
		}
		if (tok.type === TT.WORD) {
			this.consume();
			return new StringValueNode(pyStr(tok.value));
		}
		throw new InternalParseError(`Expected string value, got ${pyStr(tok.value)} at position ${tok.pos}`);
	}

	/**
	 * Parse a color value: a color name, a combination of color letters, or a bare integer count.
	 *
	 * `attr` is the alias as the user typed it (`produces`, `c`, `id`), and it is load-bearing:
	 * `any` is a name on produced_mana only — see validColorNamesFor.
	 *
	 * A SLASH-DELIMITED VALUE IS NOT A REGEX HERE, and that is the whole of the REGEX arm below.
	 * Scryfall reads `/…/` on a colour column as ordinary value text; every measured pair on
	 * api.scryfall.com 2026-08-28 is an exact equality with the undelimited spelling:
	 *
	 *   c:/w/            7,105 = c:w              id:/w/           7,993 = id:w
	 *   c:/wu/             718 = c:wu             ci:/w/           7,993 = commander:/w/
	 *   c:/white/        7,105 = c:white          produces:/g/     1,274 = produces:g
	 *   c:/yore-tiller/     62 = c:yore-tiller    colour:/w/       7,105
	 *   c:/2/            3,811 = c:2              c>=/2/           4,607 = c>=2
	 *
	 * The two NUMERIC rows are why the arm re-reads the delimited text as a value rather than
	 * just handing back a string: `c:2` is a colour COUNT, and `c:/2/` is the same count. A regex
	 * reading cannot produce any of these — `/2/` against a colour set has nothing to match, and
	 * `/white/` even less.
	 *
	 * THE FAILURE MODE IS THE UNDELIMITED ONE TOO, byte for byte, which is what keeps the
	 * ignored-term warnings intact: `c:/xyz/`, `id:/xyz/` and `produces:/xyz/` all come back
	 * `400 All of your terms were ignored.` with `Invalid expression “c:/xyz/” was ignored.
	 * Unknown color “x”` — the same sentence `c:xyz` gets, quoting the term AS TYPED (slashes
	 * included) and naming the first offending letter. Validating the delimited text through
	 * exactly the WORD path below is what reproduces that rather than approximating it.
	 *
	 * WHAT THIS ARM DOES NOT DO, measured and left alone: Scryfall skips characters that are
	 * neither colour letters nor part of a name ANYWHERE in a colour value, not only at the
	 * delimiters — `c:w|u` and `c:w-u` are both 718, `c:/{w}/` is 7,105, and the empty `c://` and
	 * `c:""` are both 33,599, the whole corpus. Those spellings do not survive this port's
	 * tokenizer as one token at all (`|` is no token and `-` is MINUS), so widening the rule
	 * would be a grammar change rather than a value change. `c:/{w}/` and `c:/w-u/` therefore
	 * still raise here; both are pinned in the test table as the measured remainder.
	 */
	parseColorValue(attr: string): QueryNode {
		const validNames = validColorNamesFor(attr);
		const tok = this.peek();
		if (tok.type === TT.REGEX) {
			this.consume();
			return this.colorValueFromText(pyStr(tok.value), tok.pos, validNames);
		}
		if (tok.type === TT.NUMBER) {
			// Scryfall numeric color syntax: id>=3 / c=2 compare the NUMBER of colors in the
			// field, so a bare integer is a valid color value.
			const num = tok.value as PyNumber;
			if (num.isFloat) {
				// InternalParseError, not ParseError: upstream raises hand_parser's own ParseError
				// here, which parse_query catches and re-raises as 'Failed to parse query: "…"'.
				// The port's wrapper catches InternalParseError, so that is the equivalent type.
				throw new InternalParseError(`Expected integer color count, got ${num.toString()} at position ${tok.pos}`);
			}
			this.consume();
			return new NumericValueNode(num);
		}
		if (tok.type === TT.QUOTED) {
			this.consume();
			return new StringValueNode(pyStr(tok.value));
		}
		if (tok.type === TT.WORD) {
			const val = pyStr(tok.value);
			// The four-colour names are HYPHENATED (`yore-tiller`, `witch-maw`), and `-` is not a
			// word-continuation character, so the lexer hands this WORD MINUS WORD. Glue the three
			// back together — but only when the result is a name, so an ordinary `c:w-1` still
			// ends the value at the `w` and lets arithmetic have the rest. Same adjacency rule
			// parseDateValue uses for YYYY-MM-DD: no space on either side of the hyphen.
			if (
				this.peek(1).type === TT.MINUS &&
				!this.peek(1).spaceBefore &&
				this.peek(2).type === TT.WORD &&
				!this.peek(2).spaceBefore &&
				validNames.has(pyLower(`${val}-${pyStr(this.peek(2).value)}`))
			) {
				this.consume();
				this.consume();
				const tail = this.consume();
				return new StringValueNode(`${val}-${pyStr(tail.value)}`);
			}
			if (!validNames.has(pyLower(val)) && ![...val].every((c) => COLOR_LETTERS.has(c))) {
				throw new InternalParseError(`Invalid color value ${val} at position ${tok.pos}`);
			}
			this.consume();
			return new StringValueNode(val);
		}
		throw new InternalParseError(`Expected color value, got ${pyStr(tok.value)} at position ${tok.pos}`);
	}

	/**
	 * One already-assembled colour value, validated exactly as the WORD and NUMBER arms above do.
	 *
	 * Only the slash-delimited form reaches this: the two arms above own their own token
	 * bookkeeping (the hyphen glue, the float check), and the point of this helper is that the
	 * delimited text is subject to the SAME two acceptances — a name, or nothing but colour
	 * letters — so `c:/xyz/` produces the very sentence `c:xyz` does.
	 */
	colorValueFromText(text: string, pos: number, validNames: ReadonlySet<string>): QueryNode {
		// A bare integer is a colour COUNT here, exactly as it is for a NUMBER token: `c:/2/` is
		// 3,811 on api.scryfall.com and so is `c:2`. Digits only, and non-empty, so `c://` stays
		// the empty-value case the letters test below accepts vacuously.
		if (text.length > 0 && [...text].every((c) => c >= "0" && c <= "9")) {
			return new NumericValueNode(PyNumber.int(BigInt(text)));
		}
		if (!validNames.has(pyLower(text)) && ![...text].every((c) => COLOR_LETTERS.has(c))) {
			throw new InternalParseError(`Invalid color value ${text} at position ${pos}`);
		}
		return new StringValueNode(text);
	}

	/**
	 * Parse a date value: YYYY, YYYY-MM, YYYY-MM-DD (hyphens must have no surrounding spaces), or a
	 * SET CODE, which names that set's release date.
	 *
	 * ─── THE SET-CODE ANCHOR ─────────────────────────────────────────────────────────────────
	 *
	 * `date>=hob` is `date>=2026-08-14`, The Hobbit's `released_at`. Measured against
	 * api.scryfall.com 2026-09-03, one request per row, each code against the explicit date
	 * `/sets/<code>` reports:
	 *
	 *   date>=hob  1,200 = date>=2026-08-14      date>=3ed  33,581 = date>=1994-04-11
	 *   date:hob     311 = date:2026-08-14       date>=10e  28,976 = date>=2007-07-13
	 *   date<hob  33,203 = date<2026-08-14       date>=40k  16,724 = date>=2022-10-07
	 *   date<=hob 33,409                         date>=2x2  17,295 = date>=2022-07-08
	 *   date>hob     901                         date>="hob" 1,200 — quoted too
	 *
	 * A FULL DATE, not a window: `date:hob` is the 311 released on that single day, where the bare
	 * year `date:2021` is the whole of 2021. So this returns the same yyyy-mm-dd string the
	 * three-token path does and the engine's `date_range_bounds` treats it identically.
	 *
	 * The four codes with a leading digit are why the lexer's `2rr` rule matters here: `40k`,
	 * `2x2`, `3ed` and `10e` arrive as ONE `WORD` token, not a NUMBER followed by a word.
	 *
	 * `year:` does NOT take one — `year>=hob` is 404 there, the honored-and-matches-nothing answer
	 * — which is why `parseYearValue` below still demands a NUMBER.
	 *
	 * ONLY THE PRIMARY `code` RESOLVES. `date>=dar` (Dominaria's mtgo/arena code) and `date>=ms4`
	 * (Mythic Edition's) are both `Invalid date or unknown set code` on api.scryfall.com, where
	 * `e:dar` is 265 — so `set-dates.gen.ts` carries `code` alone and `e:`'s wider alias set is a
	 * different question.
	 */
	parseDateValue(): QueryNode {
		const tok = this.peek();
		// A set code, in the two shapes Scryfall takes it in. `parseYearValue` deliberately has no
		// such branch; see above.
		if (tok.type === TT.WORD || tok.type === TT.QUOTED) {
			const code = String(tok.value);
			const released = setReleaseDate(code);
			if (released === null) {
				// Scryfall's own sentence for this, which `/cards/search` reproduces verbatim as an
				// ignored-term warning (see the compat surface's `dateReason`).
				throw new InternalParseError(`Invalid date or unknown set code ${pyStr(code)} at position ${tok.pos}`);
			}
			this.consume();
			return new StringValueNode(released);
		}
		if (tok.type !== TT.NUMBER) {
			throw new InternalParseError(`Expected date, got ${pyStr(tok.value)} at position ${tok.pos}`);
		}
		this.consume();
		const year = validateMtgYear(tok.value as PyNumber, tok.pos);
		// Consume YYYY-MM-DD: two MINUS+NUMBER pairs without spaces
		if (
			this.peek().type === TT.MINUS &&
			!this.peek().spaceBefore &&
			this.peek(1).type === TT.NUMBER &&
			!this.peek(1).spaceBefore
		) {
			this.consume();
			const monthTok = this.consume();
			const month = (monthTok.value as PyNumber).toBigIntTruncated();
			if (
				this.peek().type === TT.MINUS &&
				!this.peek().spaceBefore &&
				this.peek(1).type === TT.NUMBER &&
				!this.peek(1).spaceBefore
			) {
				this.consume();
				const dayTok = this.consume();
				const day = (dayTok.value as PyNumber).toBigIntTruncated();
				if (!isValidDate(Number(year), Number(month), Number(day))) {
					throw new InternalParseError(`Invalid date ${year}-${pad2(month)}-${pad2(day)} at position ${tok.pos}`);
				}
				return new StringValueNode(`${year}-${pad2(month)}-${pad2(day)}`);
			}
			// YEAR-MONTH, with NO day: the month tokens are already consumed, and returning the
			// bare year here dropped them on the floor — silently, so `date:2021-02` answered
			// `date:2021`'s whole year. A partial date names a WINDOW (see `build_binary`'s
			// released_at arm, which already reads yyyymm as [yyyymm01, yyyymm31] and is where
			// the six operators pick their end of it); this only has to hand it the six digits.
			//
			// The oracle is the same shape the bare-year fix used, one precision down: a
			// year-month must equal the half-open range its own ends describe. Measured on
			// api.scryfall.com 2026-08-16, `date:2021-02` is 504 and `date>=2021-02 date<2021-03`
			// is 504, while `date:2021` is 3,834 — the answer this returned. Every operator,
			// against ours after the change: `date>=2021-02` 20,085, `date<2021-03` 21,269,
			// `date<=2021-02` 21,269, `date>2021-02` 19,871, `date!=2021-02` 33,422.
			//
			// A month outside 1..12 throws, exactly as an impossible DAY already does one branch
			// up. Scryfall 400s on `date:2021-13` ("All of your terms were ignored") where this
			// answered the whole of 2021.
			//
			// NOT zero-padding-strict: Scryfall 400s on `date:2021-2` and this accepts it as
			// 2021-02. That gap is pre-existing and shared with the day path (`date:2021-2-5` is
			// a 400 there and 482 here), and is deliberately left alone rather than widened here.
			if (month < 1n || month > 12n) {
				throw new InternalParseError(`Invalid date ${year}-${pad2(month)} at position ${tok.pos}`);
			}
			return new StringValueNode(`${year}-${pad2(month)}`);
		}
		return new StringValueNode(year.toString());
	}

	/** Parse a year value: 4-digit integer >= 1992. */
	parseYearValue(): QueryNode {
		const tok = this.peek();
		if (tok.type !== TT.NUMBER) {
			throw new InternalParseError(`Expected year, got ${pyStr(tok.value)} at position ${tok.pos}`);
		}
		this.consume();
		const year = validateMtgYear(tok.value as PyNumber, tok.pos);
		return new StringValueNode(year.toString());
	}
}

// ── entry point ───────────────────────────────────────────────────────────────

/**
 * Parse a Scryfall query string into a Query AST (hand_parser.parse_query).
 *
 * Lex/parse failures are wrapped exactly like Python's ValueError re-raise;
 * they surface as ParseError with the identical message.
 *
 * `options` is how the lexer reads characters upstream's grammar refuses (tokenizer.ts LexOptions);
 * omitted, it is upstream's lexer exactly.
 */
export function parseQuery(src: string | null | undefined, options?: LexOptions): Query {
	if (!src || !pyStrip(src)) {
		return new Query(new TrueNode());
	}
	// Before the lexer, because a curly quote has to BE a quote by the time a term boundary is
	// decided; and rebinding `src` so the "Failed to lex/parse" messages echo the query the parser
	// actually read rather than the one the user pasted.
	src = foldTypographicQuotes(src);
	let tokens: Token[];
	try {
		tokens = tokenize(src, options);
	} catch (exc) {
		if (exc instanceof LexError) {
			throw new ParseError(`Failed to lex query: "${src}"`);
		}
		throw exc;
	}
	let result: Query;
	try {
		result = new Parser(tokens).parse();
	} catch (exc) {
		if (exc instanceof InternalParseError) {
			throw new ParseError(`Failed to parse query: "${src}"`);
		}
		throw exc;
	}
	return flattenNestedOperations(result);
}
