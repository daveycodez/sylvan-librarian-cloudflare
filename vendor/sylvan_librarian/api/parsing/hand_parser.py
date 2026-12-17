"""Hand-written recursive descent parser for Scryfall query syntax.

Single-pass tokenizer + parser; handles implicit AND natively without a
separate preprocessing step.  Intended as a drop-in replacement for the
pyparsing-based parse_search_query pipeline.
"""

from __future__ import annotations

import datetime
import string
from dataclasses import dataclass
from enum import Enum, auto

from api.parsing.card_query_nodes import CardAttributeNode, CardBinaryOperatorNode, ExactNameNode
from api.parsing.colors import COLOR_ALIAS_TO_CODES, COLOR_COUNT_NAMES
from api.parsing.db_info import ALIAS_TO_FIELD_INFOS, ParserClass
from api.parsing.mana_symbols import first_invalid_mana_symbol
from api.parsing.nodes import (
    DIRECTIVE_NAMES,
    AndNode,
    BinaryOperatorNode,
    DirectiveNode,
    ManaValueNode,
    NotNode,
    NumericValueNode,
    OrNode,
    Query,
    QueryNode,
    RegexValueNode,
    StringValueNode,
    TrueNode,
    flatten_nested_operations,
)
from api.parsing.query_budget import MAX_GROUP_DEPTH, QueryBudgetExceeded
from api.parsing.spans import QUOTE_CHARS, brace_close_index, find_close_index, unescape

# ── Alias → parser-class lookup ──────────────────────────────────────────────

# Build once from db_info; prefer NUMERIC for dual-class aliases (cn, number)
# so bare integers route to the numeric branch, matching pyparsing behaviour.
_ALIAS_TO_PC: dict[str, ParserClass] = {}
for _alias, _fis in ALIAS_TO_FIELD_INFOS.items():
    _classes = {fi.parser_class for fi in _fis}
    _ALIAS_TO_PC[_alias.lower()] = ParserClass.NUMERIC if ParserClass.NUMERIC in _classes else next(iter(_classes))

# Aliases that have BOTH a NUMERIC and a TEXT mapping (only cn / number today).
# For these the value determines which branch wins: bare number → NUMERIC, else TEXT.
_DUAL_NUM_TEXT: frozenset[str] = frozenset(
    alias.lower()
    for alias, fis in ALIAS_TO_FIELD_INFOS.items()
    if any(fi.parser_class == ParserClass.NUMERIC for fi in fis) and any(fi.parser_class == ParserClass.TEXT for fi in fis)
)

_NUMERIC_ALIASES: frozenset[str] = frozenset(alias for alias, pc in _ALIAS_TO_PC.items() if pc == ParserClass.NUMERIC)

# The spellings of mana value -- every alias db_info maps onto the `cmc` column, so a spelling
# added there takes `even`/`odd` on the same commit.
_MANA_VALUE_ALIASES: frozenset[str] = frozenset(
    alias.lower()
    for alias, fis in ALIAS_TO_FIELD_INFOS.items()
    if any(fi.parser_class == ParserClass.NUMERIC and fi.db_column_name.lower() == "cmc" for fi in fis)
)

# `mv:even` and `mv:odd` -- the two WORDS Scryfall takes where a mana value goes, and the
# remainder each one asks of `mana value mod 2`.
#
# Measured on api.scryfall.com 2026-10-03, corpus 33,649 (`mv>=0`):
#
#   mv:even  17,331   = cmc:even = manavalue=even = mv=even = mv:EVEN = mv:"even"
#   mv:odd   16,317   = manavalue:odd = mv=odd = cmc=odd
#   mv:even or mv:odd   33,648 -- one short, and `-(mv:even or mv:odd)` is the one: Little Girl,
#                       whose mana value is 0.5 and is NEITHER (`mv:even mv=0.5` and
#                       `mv:odd mv=0.5` are both 404)
#
# It is the CARD's mana value, the same one `mv=` compares: a land is even (`mv:even mv=0` is all
# 1,432 of `mv=0`), Fire // Ice is even on its joined 4, Delver of Secrets is odd on its front's
# 1, the meld result Brisela is odd on its own 11, and Fireball's X is 0 so it is odd on the 1.
#
# So it is lowered to arithmetic the engine already evaluates -- `(mv % 2) = 0` -- rather than
# given a node of its own: a half is neither remainder, a card with no mana value is neither, and
# negation, `or` and the planner's joint-tuple narrowing all compose as they do for `cmc+1<pow`.
# `%` is NOT lexed: nothing a user types reaches it but these two words.
#
# `:` and `=` only. Under `>` `>=` `<` `<=` `!=` Scryfall keeps the term and matches nothing
# (`mv>even` 404, `-mv>even` 33,649), which is not a parity at all, and here it stays the parse
# error it was.
_MANA_VALUE_PARITY: dict[str, int] = {"even": 0, "odd": 1}

# On Scryfall '!' is an alias for '=' on these classes only (verified live, #903 cause C) — on
# TEXT/LEGALITY it isn't an operator at all, and a trailing bang there falls through to the
# existing exact-name-prefix reading of the next factor instead. The alias also only holds when
# the bang is GLUED to both sides: measured live, `c!w` is 5,071 where `c !w` is 0 (name-and-
# exact-name reading) and `c! w` / `cmc! 3` are not the alias either — so a spaced bang keeps
# the exact-name-prefix reading a space always had.
_BANG_ALIAS_CLASSES: frozenset[ParserClass] = frozenset(
    {ParserClass.COLOR, ParserClass.MANA, ParserClass.RARITY, ParserClass.YEAR, ParserClass.DATE}
)

# The set-valued names (`azorius`, `rainbow`) and the COUNT-valued ones (`m`, `gold`,
# `multicolored`) are one vocabulary as far as the value parser is concerned: both are words
# rather than letter strings. What separates them is what CardBinaryOperatorNode does with the
# result, not whether this parser will accept it.
_VALID_COLOR_NAMES: frozenset[str] = frozenset(COLOR_ALIAS_TO_CODES) | COLOR_COUNT_NAMES
_COLOR_LETTERS: frozenset[str] = frozenset("wubrgcWUBRGC")

# The MANA-class aliases that take a REGEX, which is `mana`/`m` and NOT `devotion`. One parser
# class, two answers, measured on api.scryfall.com 2026-08-28: `mana:/p/ mv=1` is 9 and
# `devotion:/r/` is `Unknown regular expression keyword "devotion"`, while `devotion:{r}` still
# answers 5,290 -- a statement about the pattern form, not about the column.
_MANA_REGEX_ALIASES: frozenset[str] = frozenset({"mana", "m"})
_MIN_MTG_YEAR: int = 1992
_MAX_YEAR: int = 2040


def _color_value_from_text(text: str, pos: int) -> QueryNode:
    """One already-assembled colour value, validated exactly as the WORD and NUMBER arms do.

    Only the slash-delimited form reaches this: the arms in parse_color_value own their own token
    bookkeeping (the hyphen glue, the float check), and the point of this helper is that the
    delimited text is subject to the SAME two acceptances -- a name, or nothing but colour letters
    -- so `c:/xyz/` produces the very sentence `c:xyz` does.
    """
    # A bare integer is a colour COUNT here, exactly as it is for a NUMBER token: `c:/2/` is 3,811
    # on api.scryfall.com and so is `c:2`. Digits only, and non-empty, so `c://` stays the
    # empty-value case the letters test below accepts vacuously.
    if text and all("0" <= c <= "9" for c in text):
        return NumericValueNode(int(text))
    if text.lower() not in _VALID_COLOR_NAMES and not all(c in _COLOR_LETTERS for c in text):
        msg = f"Invalid color value {text!r} at position {pos}"
        raise ParseError(msg)
    return StringValueNode(text)


def _validate_mtg_year(value: int | float, pos: int) -> int:
    if isinstance(value, float):
        msg = f"Expected integer year, got {value!r} at position {pos}"
        raise ParseError(msg)
    if not (_MIN_MTG_YEAR <= value <= _MAX_YEAR):
        msg = f"Year must be between {_MIN_MTG_YEAR} and {_MAX_YEAR}, got {value!r} at position {pos}"
        raise ParseError(msg)
    return value


# ── Token types ───────────────────────────────────────────────────────────────


class TT(Enum):
    """Token type enum for the hand-written lexer."""

    WORD = auto()  # [a-zA-Z_][a-zA-Z0-9_.]*  (includes digits-then-letters like "2rr")
    NUMBER = auto()  # integer or float
    QUOTED = auto()  # "..." or '...'
    REGEX = auto()  # /pattern/
    MANA = auto()  # {W}, {2/R}, …
    OP = auto()  # : = != >= <= > <
    PLUS = auto()
    MINUS = auto()
    STAR = auto()
    SLASH = auto()
    LPAREN = auto()
    RPAREN = auto()
    BANG = auto()  # !  (exact-name prefix)
    EOF = auto()


@dataclass
class Token:
    """A single lexed token with its type, value, source position, and whitespace flag."""

    type: TT
    value: str | int | float
    pos: int
    space_before: bool
    # A NUMBER's spelling in the query, which `value` does not keep: `0796` lexes as the int 796 and
    # `1.50` as the float 1.5. Only NUMBER tokens set it; see `text`.
    raw: str | None = None

    @property
    def text(self) -> str:
        """The token read as TEXT: a NUMBER as the query spelled it, anything else as its value.

        A text value is glued back together from the lexer's pieces, and a hyphen splits a UUID into
        WORD and NUMBER tokens -- `9afd8f12-0796-4500-aaa3-10b4a46ef6ec` lexes WORD MINUS NUMBER MINUS
        NUMBER MINUS WORD MINUS WORD. Gluing `str(tok.value)` dropped `0796`'s leading zero and searched
        for `9afd8f12-796-...`, an id that does not exist. Numeric contexts keep reading `value`.
        """
        return self.raw if self.raw is not None else str(self.value)


_ARITH_OPS: frozenset[TT] = frozenset({TT.PLUS, TT.MINUS, TT.STAR, TT.SLASH})
# `~` is an ordinary value character, at the start of a word and inside one, so a bare value is the
# same search as its quoted spelling. pyparsing_based's _VALUE_PUNCT holds the same character. What
# `~` means in rules text (the card's own name) is not handled here.
#
# LOCAL PATCH (Cloudflare port, #895): upstream's sets also hold `,` (#1127), which makes a comma a
# literal everywhere -- `jace, re` is `"jace," re` there, 2 cards where api.scryfall.com answers 6.
# Here the comma keeps the measured rules below: skipped when it stands alone (_SKIPPED), carried by
# the word it is attached to (_scan_word_end), shed from a bare name (_bare_name_node). Putting it
# in _WORD_CONT as well would turn the NUMBER in `cmc=1, t:goblin` into the word `1,`.
_WORD_START = frozenset(string.ascii_letters + "_~")
_WORD_CONT = frozenset(string.ascii_letters + string.digits + "_.~")
_DIGIT = frozenset(string.digits)
_SPACE = frozenset(" \t\r\n")
# A comma standing on its own is a natural-language separator, skipped like whitespace
# (Scryfall: "rograkh , son" filters exactly as "rograkh son"). A comma ATTACHED to a word
# stays part of that word's token — see _scan_word_end — so a field value keeps it verbatim
# (Scryfall: "t:goblin," matches nothing) while a bare name sheds it in _name_node.
_SKIPPED = _SPACE | {","}


def _is_word_start(c: str) -> bool:
    """ASCII identifier start, or any Unicode letter — accented card names, e.g. Éowyn (#649)."""
    return c in _WORD_START or c.isalpha()


def _is_word_cont(c: str) -> bool:
    """ASCII identifier continuation, or any Unicode letter (#649)."""
    return c in _WORD_CONT or c.isalpha()


def _scan_word_end(src: str, n: int, j: int) -> int:
    """Advance j past word-continuation characters and return the word's end.

    Beyond `_is_word_cont`, a word carries commas ("rograkh," — Scryfall keeps them on the
    token, and bare names shed them later in `_name_node`) and apostrophes that follow a word
    character ("urza's", and "urza'" mid-type).

    The apostrophe rule is "a word character BEFORE it", not "on both sides". Requiring a word
    character after it too meant a TRAILING apostrophe ended the word and opened a quoted string,
    so "urza'" — every typeahead keystroke on the way to "urza's" — was a lex error, and the
    balancer's only way to rescue it was to append a second apostrophe. That parsed, but as
    `urza` AND an empty quoted string: the search silently widened to every card containing
    "urza" and the explanation rendered "the name contains Urza and " with nothing after the
    "and". A leading quote is still a quote, because there is no word character before it —
    name:'power' and 'hello' lex as QUOTED exactly as before.
    """
    while j < n:
        c = src[j]
        # End of input counts as "followed by more word", not as "followed by a quote": it is a
        # half-typed word, not a half-typed string. Deliberately NOT "preceded by a word char",
        # which would also swallow the first apostrophe of "urza''" and leave the second one
        # opening a string that never closes.
        apostrophe_in_word = c == "'" and (j + 1 >= n or _is_word_cont(src[j + 1]))
        if not (_is_word_cont(c) or c == "," or apostrophe_in_word):
            break
        j += 1
    return j


# The four typographic quotes Scryfall folds before lexing, and the only four.
#
# Every word processor and phone keyboard turns a typed apostrophe into U+2019 and typed double
# quotes into U+201C/U+201D, so a pasted query carries them constantly -- and this parser read them
# as ordinary letters, which made a query for Gaea<U+2019>s Blessing a search for a card whose name
# contains a curly apostrophe: no rows, no error, no clue.
#
# Measured against api.scryfall.com (2026-08-16) by putting each candidate around a phrase and
# asking whether the phrase searched as ONE term (`o:Xdraw a cardX` -> 2,544 rows means X delimits
# a string). U+2018/U+2019 fold to the ASCII apostrophe and U+201C/U+201D to the ASCII double
# quote; every other quotation-shaped character stays literal and matches nothing -- the guillemets
# (U+00AB/BB, U+2039/203A), the low-9 pair (U+201E, U+201A), the primes (U+2032, U+2033, U+2035),
# the fullwidth quotes (U+FF02, U+FF07), the CJK brackets (U+300C..U+300F), the ornate pairs
# (U+275B..U+275E), backtick, acute, U+02BC.
#
# It is a CHARACTER substitution over the whole query, not a rule about quoted regions: a curly
# apostrophe INSIDE double quotes folds too, which is the only reason `name:"Gaea<U+2019>s
# Blessing"` finds the card; and `name:<U+2018>Gaea"s Blessing<U+2019>` finds nothing, exactly as
# `name:'Gaea"s Blessing'` does. Both directions had to be measured, because folding all four to
# `"` fits the first observation and fails the second.
_TYPOGRAPHIC_QUOTES = str.maketrans({"\u2018": "'", "\u2019": "'", "\u201c": '"', "\u201d": '"'})


def fold_typographic_quotes(query: str) -> str:
    """Fold the four typographic quotes Scryfall folds; every other character is left alone."""
    return query.translate(_TYPOGRAPHIC_QUOTES)


# ── Lexer ─────────────────────────────────────────────────────────────────────


def _closed_quote(query: str, start: int, quote: str) -> tuple[int, str] | None:
    """Find the *quote* closing a string opened before *start* and unescape its content.

    Delegates the boundary walk to `spans.find_close_index` — the same walk the balancer uses — so
    the lexer and balancer can't drift on where an escaped quote ends (#905). `saw_escape` comes free
    from that same walk, so the common case (no backslash anywhere in the string) skips `unescape`'s
    regex pass entirely instead of running it over content that's already exactly what it should be.

    Returns (close_index, unescaped_content), or None if the string is unterminated.
    """
    close_index, _, saw_escape = find_close_index(query, start, quote)
    if close_index is None:
        return None
    content = query[start:close_index]
    return close_index, unescape(content) if saw_escape else content


def _closed_regex(query: str, start: int) -> tuple[int, str] | None:
    r"""Find the '/' closing a regex opened before *start*, unescaping only '\\/' -> '/'.

    Delegates the boundary walk to `spans.find_close_index`, the same walk the balancer uses, so the
    two can't drift on where an escaped '/' ends (#905). `saw_escape` comes free from that same walk,
    so a pattern with no backslash at all — the common case — skips the `.replace()` pass entirely.
    Every other backslash sequence (e.g. `\\d`) is left untouched for the regex engine to interpret —
    this only ever collapses an escaped slash, never a full general unescape.

    Returns (close_index, unescaped_content), or None if the pattern is unterminated.
    """
    close_index, _, saw_escape = find_close_index(query, start, "/")
    if close_index is None:
        return None
    content = query[start:close_index]
    return close_index, content.replace("\\/", "/") if saw_escape else content


class LexError(ValueError):
    """Raised when the lexer encounters an unexpected character or unclosed delimiter."""


def tokenize(src: str) -> list[Token]:  # noqa: C901, PLR0912, PLR0915
    """Lex a query string into a flat list of Tokens, terminated by an EOF token."""
    tokens: list[Token] = []
    pos = 0
    n = len(src)
    space_before = False

    while pos < n:
        if src[pos] in _SKIPPED:
            while pos < n and src[pos] in _SKIPPED:
                pos += 1
            space_before = True
            continue

        start = pos
        sb = space_before
        space_before = False
        c = src[pos]

        # {mana symbol}. brace_close_index is shared with the balancer in api.parsing.spans: both have
        # to agree that a '{...}' is opaque whatever it holds, or the balancer reads the ')' in
        # '(mana:{)})' as query structure and rejects a query the lexer accepts — #905's bug class,
        # with braces in place of quotes.
        if c == "{":
            close_index = brace_close_index(src, pos + 1)
            if close_index is None:
                msg = f"Unclosed '{{' at position {pos}"
                raise LexError(msg)
            pos = close_index + 1
            tokens.append(Token(TT.MANA, src[start:pos], start, sb))
            continue

        # Quoted string. The escape-skipping walk here has to agree with the balancer's
        # `spans.find_close_index` that a backslash escapes the next character, or the balancer
        # reads the ' in 'don\'t' as the close and appends a quote the lexer never wanted (#905).
        if c in QUOTE_CHARS:
            closed = _closed_quote(src, pos + 1, c)
            if closed is None:
                msg = f"Unclosed quote at position {start}"
                raise LexError(msg)
            close_index, content = closed
            tokens.append(Token(TT.QUOTED, content, start, sb))
            pos = close_index + 1
            continue

        # Operators >= <= != : = > <  and  ! (bang)
        if c == ">":
            if pos + 1 < n and src[pos + 1] == "=":
                tokens.append(Token(TT.OP, ">=", start, sb))
                pos += 2
            else:
                tokens.append(Token(TT.OP, ">", start, sb))
                pos += 1
            continue
        if c == "<":
            if pos + 1 < n and src[pos + 1] == "=":
                tokens.append(Token(TT.OP, "<=", start, sb))
                pos += 2
            else:
                tokens.append(Token(TT.OP, "<", start, sb))
                pos += 1
            continue
        if c == "!":
            if pos + 1 < n and src[pos + 1] == "=":
                tokens.append(Token(TT.OP, "!=", start, sb))
                pos += 2
            else:
                tokens.append(Token(TT.BANG, "!", start, sb))
                pos += 1
            continue
        if c == ":":
            tokens.append(Token(TT.OP, ":", start, sb))
            pos += 1
            continue
        if c == "=":
            tokens.append(Token(TT.OP, "=", start, sb))
            pos += 1
            continue

        # Slash: a regex only opens in value position — directly after a comparison operator, which
        # is the only place the parser accepts one. Anywhere else '/' is arithmetic division.
        #
        # Without the guard the scan is greedy across the whole remaining query, so the division in
        # "power/2>1 name:/a/" swallows "2>1 name:" as a pattern and the query cannot parse at all
        # (#908). Value position is unambiguous: division needs a left operand, and the operator
        # just consumed that slot.
        if c == "/":
            prev = tokens[-1] if tokens else None
            in_value_position = prev is not None and prev.type == TT.OP
            # The escape-skipping walk here has to agree with the balancer's `spans.find_close_index`
            # on where the span ends, or one of them treats a quote as a delimiter that the other
            # treats as pattern content (#905).
            closed = _closed_regex(src, pos + 1) if in_value_position else None
            if closed is None:
                # Division, or an unterminated regex falling back to division.
                tokens.append(Token(TT.SLASH, "/", start, sb))
                pos += 1
            else:
                close_index, content = closed
                tokens.append(Token(TT.REGEX, content, start, sb))
                pos = close_index + 1
            continue

        # Single-char arithmetic / grouping
        if c == "+":
            tokens.append(Token(TT.PLUS, "+", start, sb))
            pos += 1
            continue
        if c == "-":
            tokens.append(Token(TT.MINUS, "-", start, sb))
            pos += 1
            continue
        if c == "*":
            tokens.append(Token(TT.STAR, "*", start, sb))
            pos += 1
            continue
        if c == "(":
            tokens.append(Token(TT.LPAREN, "(", start, sb))
            pos += 1
            continue
        if c == ")":
            tokens.append(Token(TT.RPAREN, ")", start, sb))
            pos += 1
            continue

        # Number — if immediately followed by word chars, treat as WORD ("2rr", "40k-model" prefix)
        if c in _DIGIT:
            j = pos + 1
            while j < n and src[j] in _DIGIT:
                j += 1
            if j < n and src[j] == "." and j + 1 < n and src[j + 1] in _DIGIT:
                j += 1
                while j < n and src[j] in _DIGIT:
                    j += 1
            if j < n and _is_word_cont(src[j]):
                j = _scan_word_end(src, n, j)
                tokens.append(Token(TT.WORD, src[pos:j], start, sb))
            elif "." in src[pos:j]:
                tokens.append(Token(TT.NUMBER, float(src[pos:j]), start, sb, raw=src[pos:j]))
            else:
                tokens.append(Token(TT.NUMBER, int(src[pos:j]), start, sb, raw=src[pos:j]))
            pos = j
            continue

        # Word
        if _is_word_start(c):
            j = _scan_word_end(src, n, pos + 1)
            tokens.append(Token(TT.WORD, src[pos:j], start, sb))
            pos = j
            continue

        msg = f"Unexpected character {c!r} at position {pos}"
        raise LexError(msg)

    tokens.append(Token(TT.EOF, "", n, space_before))
    return tokens


# ── Parser ────────────────────────────────────────────────────────────────────


class ParseError(ValueError):
    """Raised when the parser encounters unexpected token structure."""


def _name_node(value: str, literal: bool = False) -> CardBinaryOperatorNode:
    return CardBinaryOperatorNode(CardAttributeNode("name", ParserClass.TEXT), ":", StringValueNode(value, literal=literal))


def _bare_name_node(value: str) -> CardBinaryOperatorNode:
    """Implicit name filter for a BARE word, which sheds its natural-language commas.

    Scryfall filters "son," exactly as "son" (measured 2026-08-08: identical totals), so
    "rograkh, son of rograkh" finds the card. Quoted names stay verbatim — only bare words
    route here.
    """
    return _name_node(value.rstrip(","))


class Parser:
    """Recursive descent parser for Scryfall query syntax."""

    __slots__ = ("group_depth", "pos", "tokens")

    def __init__(self, tokens: list[Token]) -> None:
        """Initialise the parser with the token list produced by tokenize()."""
        self.tokens = tokens
        self.pos = 0
        self.group_depth = 0

    # ── token access ─────────────────────────────────────────────────────────

    def peek(self, offset: int = 0) -> Token:
        """Return the token at pos+offset without consuming it (clamps to EOF)."""
        idx = self.pos + offset
        return self.tokens[idx] if idx < len(self.tokens) else self.tokens[-1]

    def consume(self) -> Token:
        """Consume and return the current token."""
        tok = self.tokens[self.pos]
        self.pos += 1
        return tok

    def expect(self, tt: TT) -> Token:
        """Consume the current token, raising ParseError if it isn't the expected type."""
        tok = self.consume()
        if tok.type != tt:
            msg = f"Expected {tt.name}, got {tok.value!r} at position {tok.pos}"
            raise ParseError(msg)
        return tok

    # ── top-level ─────────────────────────────────────────────────────────────

    def parse(self) -> Query:
        """Parse the full token stream into a Query AST."""
        self._skip_stray_slashes()
        if self.peek().type == TT.EOF:
            return Query(TrueNode())
        node = self.parse_expr()
        if self.peek().type != TT.EOF:
            msg = f"Unexpected {self.peek().value!r} at position {self.peek().pos}"
            raise ParseError(msg)
        return Query(node)

    # ── expr: OR-level ────────────────────────────────────────────────────────

    def parse_expr(self) -> QueryNode:
        """Parse an OR-level expression."""
        operands = [self.parse_and_expr()]
        while self.peek().type == TT.WORD and self.peek().value.upper() == "OR":
            self.consume()
            operands.append(self.parse_and_expr())
        return operands[0] if len(operands) == 1 else OrNode(operands)

    # ── and_expr: AND-level with implicit AND ─────────────────────────────────

    def parse_and_expr(self) -> QueryNode:
        """Parse an AND-level expression, inserting implicit AND between adjacent factors."""
        self._skip_stray_slashes()
        operands = [self.parse_factor()]
        self._skip_stray_slashes()
        while self._can_start_factor():
            if self.peek().type == TT.WORD and self.peek().value.upper() == "AND":
                self.consume()
                self._skip_stray_slashes()
            operands.append(self.parse_factor())
            self._skip_stray_slashes()
        return operands[0] if len(operands) == 1 else AndNode(operands)

    def _skip_stray_slashes(self) -> None:
        """Skip a ``/`` between terms: it is nothing, as a comma is.

        Measured on api.scryfall.com 2026-10-04: every query below answers what it does with the
        slashes taken out, and carries no ``warnings`` key.

            fire // ice    fire /ice    fire / ice    fire or // ice    fire / or ice    -fire // ice
            o:fire /       o:"fire" /   cmc>=3 /      e:khm /           (fire // ice)    ( fire /)
            // fire        fire //      t:goblin // fire                !fire /          fire or /

        A query of nothing but slashes (``/``, ``//``) is "All of your terms were ignored." (400),
        the sentence an empty term earns; the compat surface says it before the parser is reached.
        Every one of these was a parse error here, and ``fire // ice`` is what a user gets by pasting
        the name of a double-faced card.

        Only a slash the term before it did not take is stray: one glued to a bare name word is
        consumed there (``fire/ice``, parse_hyphenated_name), one glued to a text value or an exact
        name is part of it (``o:1/1``, ``name:colossus//dark``, ``!lightning/bolt``), and arithmetic
        is parsed inside its own term. So a slash that reaches a term boundary was an error before
        this, and nothing that parsed changes.

        LOCAL PATCH (Cloudflare port): upstream's pyparsing grammar rejects an unmatched ``/``
        (``Unmatched / in regex pattern``, pinned in test_pyparsing_preprocess.py) and is unchanged.
        """
        while self.peek().type == TT.SLASH:
            self.consume()

    def _glue_slashes(self) -> str:
        """The slashes glued to what was just read, and the words glued behind them.

        ``fire//ice`` after ``fire``, ``/fire`` from the start. A slash stays a CHARACTER of a value
        or an exact name -- the collation of ``name:`` and of ``!`` deletes it, ``o:`` and ``t:`` keep
        it -- and a slash with a space before it is not glued (it is stray between terms).
        """
        glued = ""
        while self.peek().type == TT.SLASH and not self.peek().space_before:
            self.consume()
            glued += "/"
            nxt = self.peek()
            if not nxt.space_before and nxt.type in (TT.WORD, TT.NUMBER):
                self.consume()
                glued += nxt.text
        return glued

    def _can_start_factor(self) -> bool:
        tok = self.peek()
        if tok.type in (TT.EOF, TT.RPAREN):
            return False
        if tok.type == TT.WORD:
            return tok.value.upper() != "OR"  # AND is consumed inline; OR ends the and_expr
        if tok.type == TT.MINUS:
            return tok.space_before  # space before - = negation prefix; no-space = trailing arith
        return tok.type in (TT.NUMBER, TT.QUOTED, TT.REGEX, TT.MANA, TT.LPAREN, TT.BANG)

    # ── factor: optional negation ─────────────────────────────────────────────

    def parse_factor(self) -> QueryNode:
        """Parse an optionally-negated primary expression."""
        if self.peek().type == TT.MINUS:
            self.consume()
            operand = self.parse_primary()
            if isinstance(operand, BinaryOperatorNode) and operand.operator in ("+", "-", "*", "/"):
                msg = "Cannot negate an arithmetic expression"
                raise ParseError(msg)
            return NotNode(operand)
        return self.parse_primary()

    # ── primary ───────────────────────────────────────────────────────────────

    def parse_primary(self) -> QueryNode:
        """Parse a primary expression: group, exact-name, quoted string, word, number, or mana."""
        tok = self.peek()
        if tok.type == TT.LPAREN:
            lhs = self.parse_group()
            if self.peek().type in _ARITH_OPS and not self.peek().space_before:
                lhs = self._arith_tail(lhs)
            lhs = self._spaced_arith_tail(lhs)
            if self.peek().type == TT.OP:
                op = self.consume().value
                return CardBinaryOperatorNode(lhs, op, self.parse_num_expr_value())
            return lhs
        if tok.type == TT.BANG:
            return self.parse_exact_name()
        if tok.type == TT.QUOTED:
            self.consume()
            # A bare QUOTED term is `name:"..."`, and quoting still means "match this literally":
            # measured on api.scryfall.com 2026-08-16, `q="ft"` answers 362 exactly as
            # `q=name:"ft"` does, against the bare word `q=ft`'s 1,628.
            return _name_node(str(tok.value), literal=True)
        if tok.type == TT.WORD:
            self.consume()
            return self.parse_word_primary(str(tok.value))
        if tok.type == TT.NUMBER:
            return self.parse_number_primary()
        if tok.type == TT.MANA:
            # bare mana outside attribute context — treat as implicit name
            self.consume()
            return _name_node(str(tok.value))
        if tok.type == TT.STAR:
            # A term that STARTS with ``*`` is a name search whose first character collates away --
            # ``q=*ft*`` answers 1,628 on Scryfall, exactly as ``q=ft`` does. Only reachable at the
            # start of a primary, where a multiplication has no left operand and this was a
            # parse error.
            self.consume()
            return self.parse_hyphenated_name("*")
        msg = f"Unexpected {tok.value!r} at position {tok.pos}"
        raise ParseError(msg)

    def parse_group(self) -> QueryNode:
        """Parse a parenthesised sub-expression."""
        if self.group_depth >= MAX_GROUP_DEPTH:
            raise QueryBudgetExceeded(kind="depth")
        self.group_depth += 1
        try:
            self.consume()  # LPAREN
            if self.peek().type == TT.RPAREN:
                msg = "Empty parentheses are not allowed"
                raise ParseError(msg)
            inner = self.parse_expr()
            self.expect(TT.RPAREN)
            return inner
        finally:
            self.group_depth -= 1

    def parse_exact_name(self) -> QueryNode:
        """Parse an exact-name expression: !word or !"quoted string"."""
        self.consume()  # BANG
        tok = self.peek()
        if tok.type == TT.QUOTED:
            self.consume()
            return ExactNameNode(str(tok.value))
        if tok.type in (TT.WORD, TT.SLASH):
            # A slash glued to the word is part of the name, which the exact-name collation then
            # deletes: ``!lightning/bolt``, ``!lightning//bolt`` and ``!"lightning/bolt"`` are
            # Lightning Bolt's 2 on api.scryfall.com (2026-10-04), and ``!/fire`` is ``!fire``'s 1.
            name = ""
            if tok.type == TT.WORD:
                self.consume()
                name = str(tok.value)
            name += self._glue_slashes()
            return ExactNameNode(name)
        msg = f"Expected word or quoted string after '!' at position {tok.pos}"
        raise ParseError(msg)

    # ── word dispatch ─────────────────────────────────────────────────────────

    def parse_directive_primary(self, word: str, wl: str, next_tok: Token) -> QueryNode | None:
        """Consume a result-shape directive (unique:/sort:/order:/direction:/dir:/prefer:), or return None.

        Scryfall accepts these inside the query string itself; they constrain presentation,
        not membership, so a directive parses to a DirectiveNode carrying its value, and the
        extraction pass in rewrite.py strips it from the filter tree and records it on the
        Query for the API layer to apply.

        `dir` is Scryfall's short spelling of `direction` and sets the same parameter (measured
        2026-08-09: `dir:desc` and `direction:desc` return the same page, as do `dir:auto` and
        `direction:auto`). Matching is on the whole word, so `direct:` is unaffected.
        """
        if wl not in DIRECTIVE_NAMES or next_tok.type != TT.OP or next_tok.value != ":":
            return None
        self.consume()  # ':'
        val_tok = self.peek()
        if val_tok.type in (TT.WORD, TT.QUOTED, TT.NUMBER):
            self.consume()
            value = str(val_tok.value)
            # Glue hyphenated continuations, exactly as parse_text_value does. `-` is not a word
            # character, so `usd-low` lexes as WORD MINUS WORD; consuming a single token stopped
            # at `usd` and left `-low` to fail the parse. That made the hyphenated spellings
            # Scryfall accepts -- and that _DIRECTIVE_PREFER in api_resource enumerates --
            # unreachable from inside a query by any input. A QUOTED value is already one token.
            if val_tok.type is not TT.QUOTED:
                while (
                    self.peek().type == TT.MINUS
                    and not self.peek().space_before
                    and self.peek(1).type in (TT.WORD, TT.NUMBER)
                    and not self.peek(1).space_before
                ):
                    self.consume()
                    value += f"-{self.consume().value}"
            return DirectiveNode(wl, value.lower())
        msg = f"Expected value after '{word}:' at position {val_tok.pos}"
        raise ParseError(msg)

    def parse_word_primary(self, word: str) -> QueryNode:
        """Dispatch on whether word is a known attribute alias, keyword, or implicit name."""
        wl = word.lower()
        if wl in ("and", "or"):
            msg = f"Unexpected keyword {word!r}"
            raise ParseError(msg)

        pc = _ALIAS_TO_PC.get(wl)
        next_tok = self.peek()

        directive = self.parse_directive_primary(word, wl, next_tok)
        if directive is not None:
            return directive

        # ── dual-class alias (cn / number): dispatch on value shape ──
        if wl in _DUAL_NUM_TEXT and next_tok.type == TT.OP:
            op = self.consume().value
            if self._value_starts_number():
                return CardBinaryOperatorNode(CardAttributeNode(wl, ParserClass.NUMERIC), op, self.parse_num_expr_value())
            return CardBinaryOperatorNode(CardAttributeNode(wl, ParserClass.TEXT), op, self.parse_text_value(wl))

        # ── NUMERIC attribute ──
        if pc == ParserClass.NUMERIC:
            bang_alias = next_tok.type == TT.BANG and not next_tok.space_before and not self.peek(1).space_before
            if next_tok.type == TT.OP or bang_alias:
                op = "=" if bang_alias else next_tok.value
                self.consume()
                parity = self._parse_mana_value_parity(wl, op)
                if parity is not None:
                    return parity
                return CardBinaryOperatorNode(CardAttributeNode(wl, ParserClass.NUMERIC), op, self.parse_num_expr_value())
            if next_tok.type in _ARITH_OPS and not next_tok.space_before:
                start = self.pos
                lhs = self._arith_tail(CardAttributeNode(wl, ParserClass.NUMERIC))
                if self.pos == start:
                    # The operator has no numeric term after it, so nothing was consumed and this is not
                    # arithmetic: `power-sink` is the hyphenated name word `some-word` is, and `power*sink`
                    # the starred one. Returning the bare attribute left the operator unconsumed and failed
                    # the parse.
                    return self.parse_hyphenated_name(word)
                lhs = self._spaced_arith_tail(lhs)
                if self.peek().type == TT.OP:
                    op = self.consume().value
                    return CardBinaryOperatorNode(lhs, op, self.parse_num_expr_value())
                return lhs  # standalone arith expression (e.g. cmc-power)
            lhs = self._spaced_arith_tail(CardAttributeNode(wl, ParserClass.NUMERIC))
            if isinstance(lhs, CardAttributeNode):
                # no arithmetic consumed → implicit name
                return _bare_name_node(word)
            if self.peek().type == TT.OP:
                op = self.consume().value
                return CardBinaryOperatorNode(lhs, op, self.parse_num_expr_value())
            return lhs

        # ── known non-NUMERIC attribute ──
        bang_alias = (
            pc is not None
            and next_tok.type == TT.BANG
            and not next_tok.space_before
            and not self.peek(1).space_before
            and pc in _BANG_ALIAS_CLASSES
        )
        if pc is not None and (next_tok.type == TT.OP or bang_alias):
            op = "=" if bang_alias else next_tok.value
            self.consume()
            return CardBinaryOperatorNode(CardAttributeNode(wl, pc), op, self.parse_value_for_class(pc, wl, op))
        if pc is not None:
            # alias recognised but no operator → might still be a hyphenated bare word (e.g. "a-b-c")
            return self.parse_hyphenated_name(word)

        # ── unknown alias → implicit name, possibly hyphenated ──
        return self.parse_hyphenated_name(word)

    def _parse_mana_value_parity(self, alias: str, op: str) -> QueryNode | None:
        """`mv:even` / `mv:odd`, lowered to `(mv % 2) = 0|1`; None when the value is anything else.

        Called with the operator already consumed, and consumes the word only when it IS one of
        the two -- so every other value falls through to the numeric expression parser untouched.
        A quoted word is the same word (`mv:"even"` is 17,331 on api.scryfall.com, as `mv:even`
        is). See _MANA_VALUE_PARITY for the measurements.
        """
        if op not in (":", "=") or alias not in _MANA_VALUE_ALIASES:
            return None
        tok = self.peek()
        if tok.type not in (TT.WORD, TT.QUOTED):
            return None
        remainder = _MANA_VALUE_PARITY.get(str(tok.value).lower())
        if remainder is None:
            return None
        self.consume()
        return CardBinaryOperatorNode(
            CardBinaryOperatorNode(CardAttributeNode(alias, ParserClass.NUMERIC), "%", NumericValueNode(2)),
            "=",
            NumericValueNode(remainder),
        )

    def parse_number_primary(self) -> QueryNode:
        """Parse a bare numeric literal, optionally followed by an arithmetic tail and comparison."""
        tok = self.consume()  # NUMBER
        lhs: QueryNode = NumericValueNode(tok.value)
        if self.peek().type in _ARITH_OPS and not self.peek().space_before and self._num_term_start(self.peek(1)):
            lhs = self._arith_tail(lhs)
        lhs = self._spaced_arith_tail(lhs)
        if self.peek().type == TT.OP:
            op = self.consume().value
            return CardBinaryOperatorNode(lhs, op, self.parse_num_expr_value())
        return lhs  # standalone numeric literal

    # ── arithmetic helpers ────────────────────────────────────────────────────

    def _spaced_arith_tail(self, lhs: QueryNode) -> QueryNode:
        """Consume spaced arithmetic operators (e.g. 'power - cmc', 'power + 1').

        For MINUS: requires space before the following operand too, distinguishing
        'power - cmc' (arithmetic) from 'power -cmc' (negation of next factor).
        For +, *, /: no such requirement — they have no negation ambiguity.
        """
        while True:
            tok = self.peek()
            if tok.type not in _ARITH_OPS or not tok.space_before:
                break
            if tok.type == TT.MINUS and not self.peek(1).space_before:
                break
            if not self._num_term_start(self.peek(1)):
                break
            op = self.consume().value
            lhs = CardBinaryOperatorNode(lhs, op, self.parse_num_term())
        return lhs

    def _num_term_start(self, tok: Token) -> bool:
        return tok.type in (TT.NUMBER, TT.LPAREN) or (tok.type == TT.WORD and tok.value.lower() in _NUMERIC_ALIASES)

    def _arith_tail(self, lhs: QueryNode) -> QueryNode:
        """Consume arith ops (no preceding space) and terms to build arithmetic AST."""
        while True:
            tok = self.peek()
            if tok.type not in _ARITH_OPS or tok.space_before:
                break
            if not self._num_term_start(self.peek(1)):
                break
            op = self.consume().value
            lhs = CardBinaryOperatorNode(lhs, op, self.parse_num_term())
        return lhs

    def parse_num_term(self) -> QueryNode:
        """Parse a single numeric term: a literal, a numeric attribute name, or a grouped expr."""
        tok = self.peek()
        if tok.type == TT.NUMBER:
            self.consume()
            return NumericValueNode(tok.value)
        if tok.type == TT.WORD and tok.value.lower() in _NUMERIC_ALIASES:
            self.consume()
            return CardAttributeNode(tok.value.lower(), ParserClass.NUMERIC)
        if tok.type == TT.LPAREN:
            return self.parse_group()
        msg = f"Expected numeric term, got {tok.value!r} at position {tok.pos}"
        raise ParseError(msg)

    def _value_starts_number(self) -> bool:
        """Return True if the value about to be parsed opens with a numeric literal, signed or not."""
        if self.peek().type == TT.NUMBER:
            return True
        return self.peek().type == TT.MINUS and self.peek(1).type == TT.NUMBER

    def parse_signed_num_term(self) -> QueryNode:
        """Parse a numeric term that may carry a leading '-' sign (the -1 in 'power>-1').

        Only the leading term of a value expression may be signed. A '-' there has no competing
        reading — filter negation and binary subtraction both require a preceding operand, and a
        comparison operator has just consumed that position — so no spacing rule is needed to
        disambiguate it, unlike the '-' handling in _spaced_arith_tail.
        """
        if self.peek().type == TT.MINUS and self.peek(1).type == TT.NUMBER:
            self.consume()  # MINUS
            tok = self.consume()  # NUMBER
            return NumericValueNode(-tok.value)
        return self.parse_num_term()

    def parse_num_expr_value(self) -> QueryNode:
        """Numeric expression in value context (spaces around arith ops are OK)."""
        lhs = self.parse_signed_num_term()
        while self.peek().type in _ARITH_OPS and self._num_term_start(self.peek(1)):
            tok = self.peek()
            if tok.type == TT.MINUS and tok.space_before and not self.peek(1).space_before:
                break
            op = self.consume().value
            lhs = CardBinaryOperatorNode(lhs, op, self.parse_num_term())
        return lhs

    # ── implicit name (possibly hyphenated) ───────────────────────────────────

    def parse_hyphenated_name(self, first: str) -> CardBinaryOperatorNode:
        """Build an implicit name node, greedily consuming no-space MINUS+WORD/NUMBER and STAR continuations.

        A bare term is a ``name:`` search, so ``*`` reaches it for the same reason it reaches
        parse_text_value(): the collation deletes it. Measured 2026-08-16 -- ``q=ft*``, ``q=*ft*`` and
        ``q=ft`` all answer 1,628 on api.scryfall.com, and ``q=godzilla*`` answers ``q=godzilla``'s 8.

        The hyphen and the slash, as a bare word carries them. Measured on api.scryfall.com
        2026-10-04: ``fire-ice``, ``fire--ice``, ``fire-"ice"`` and ``fire-ice-`` are all Fire // Ice
        (1); ``fire-``, ``fire/`` and ``/fire`` are ``fire``'s 324 and ``power-`` is ``power``'s 77;
        ``fire/ice``, ``fire//ice`` and ``fire- ice`` are ``fire ice``'s 4; ``power/sink``,
        ``power--sink`` and ``power-"sink"`` are Power Sink. So a run of hyphens glues what follows
        it -- a word, a number or a quoted string -- into the same name word (the collation deletes
        the hyphens either way), a run with nothing glued behind it is dropped, and a slash closes
        the word and is dropped, leaving what follows as the next term. Each was a parse error.

        Only where a name word is being read: in a value the two stay characters (``o:fire-`` and
        ``o:fire/ice`` are 404 there), and after a numeric alias this is reached only once
        _arith_tail has found no numeric term behind the operator.
        """
        word = first
        while True:
            nxt = self.peek()
            if nxt.space_before:
                break
            if nxt.type == TT.STAR:
                self.consume()
                word += "*"
                continue
            if nxt.type in (TT.WORD, TT.NUMBER):
                # Only reachable ACROSS a star (``*ft``): the lexer scans adjacent word characters
                # into one token, so two of them never touch on their own.
                self.consume()
                word += nxt.text
                continue
            if nxt.type == TT.MINUS:
                hyphens = 1
                while self.peek(hyphens).type == TT.MINUS and not self.peek(hyphens).space_before:
                    hyphens += 1
                after = self.peek(hyphens)
                glued = not after.space_before and after.type in (TT.WORD, TT.NUMBER, TT.QUOTED)
                trailing = after.space_before or after.type in (TT.EOF, TT.RPAREN)
                if not glued and not trailing:
                    break
                for _ in range(hyphens):
                    self.consume()
                if not glued:
                    break
                self.consume()
                word += "-" * hyphens + (str(after.value) if after.type == TT.QUOTED else after.text)
                continue
            if nxt.type == TT.SLASH:
                # The word ends here; what follows the slashes, if anything, is the next term.
                while self.peek().type == TT.SLASH and not self.peek().space_before:
                    self.consume()
                break
            break
        return _bare_name_node(word)

    # ── value parsers ─────────────────────────────────────────────────────────

    def parse_value_for_class(self, pc: ParserClass, attr: str, op: str) -> QueryNode:
        """Route to the correct value parser based on the attribute's parser class."""
        if pc == ParserClass.TEXT:
            return self.parse_text_value(attr)
        if pc == ParserClass.NUMERIC:
            return self.parse_num_expr_value()
        if pc == ParserClass.COLOR:
            return self.parse_color_value()
        if pc == ParserClass.MANA:
            return self.parse_mana_value(attr, op)
        if pc in (ParserClass.RARITY, ParserClass.LEGALITY):
            return self.parse_string_value()
        if pc == ParserClass.DATE:
            return self.parse_date_value()
        if pc == ParserClass.YEAR:
            return self.parse_year_value()
        msg = f"Unknown parser class {pc!r}"
        raise ParseError(msg)

    def parse_text_value(self, attr: str) -> QueryNode:
        """Parse a text value: quoted string, regex, or bare word (with hyphenated continuation)."""
        tok = self.peek()
        if tok.type == TT.QUOTED:
            self.consume()
            # QUOTED, and `name:` reads that as "match this literally" -- see StringValueNode.
            return StringValueNode(str(tok.value), literal=True)
        if tok.type == TT.REGEX:
            self.consume()
            return RegexValueNode(str(tok.value))
        if tok.type in (TT.WORD, TT.NUMBER, TT.STAR, TT.SLASH):
            word = ""
            if tok.type != TT.SLASH:
                self.consume()
                word = "*" if tok.type == TT.STAR else tok.text
            word += self._glue_slashes()
            # Greedily consume hyphenated and STARRED continuation (no space on either side).
            #
            # ``*`` IS AN ORDINARY CHARACTER IN A VALUE, not a wildcard and not an error. Scryfall
            # answers ``name:ft*``, ``name:*ft*``, ``name:*ft`` and ``name:f*t`` with the same 1,628
            # as ``name:ft`` -- because a bare ``name:`` value is COLLATED and ``*`` is one more
            # non-alphanumeric character to delete, exactly like the ``-`` in
            # ``name:lightning-bolt`` (2) and the ``,`` in ``name:lightning,bolt`` (2). It is not a
            # tokenizer rule: the same ``*`` in a column that is NOT collated stays put and finds
            # nothing, which is what ``o:ft*``, ``t:crea*ture``, ``ft:cro*ft`` and the QUOTED
            # ``name:"ft*"`` all answer (404), and ``a:gu*ay`` matches ``a:guay`` because artist is
            # collated too. All measured on api.scryfall.com 2026-08-16. This parser rejected the
            # character outright, so every one of those raised instead.
            while True:
                nxt = self.peek()
                if nxt.space_before:
                    break
                if nxt.type == TT.STAR:
                    self.consume()
                    word += "*"
                    continue
                if nxt.type in (TT.WORD, TT.NUMBER):
                    self.consume()
                    word += nxt.text
                    continue
                if nxt.type == TT.SLASH:
                    word += self._glue_slashes()
                    continue
                if nxt.type == TT.MINUS and self.peek(1).type in (TT.WORD, TT.NUMBER) and not self.peek(1).space_before:
                    self.consume()
                    word += "-" + self.consume().text
                    continue
                break
            return StringValueNode(word)
        msg = f"Expected value for {attr!r}, got {tok.value!r} at position {tok.pos}"
        raise ParseError(msg)

    def parse_mana_value(self, attr: str, op: str) -> QueryNode:
        r"""Parse a mana cost value: a sequence of mana symbols, words, or numbers (no gaps).

        `mana:/.../` IS A REAL REGEX, run against the printed mana cost STRING -- not, as the
        slash form's colour twin below, a value with the delimiters skipped. Both readings answer
        the two rows that first raised the question (`mana:/p/ mv=1` and `mana:/\smp/ mv=1` are
        both 9, every one Phyrexian), so the discriminating probes are the ones a value reading
        cannot produce at all. Measured on api.scryfall.com 2026-08-28:

            mana:/^{2}/          400 "Invalid regular expression: quantifier operand invalid."
            mana:/g|w/ mv=1      1,276      alternation, which is not a mana symbol
            mana:/[wu]/ mv=1     1,193      a character class, likewise
            mana:/^{r}$/           526      anchored, against mana:{r}'s 6,852
            mana:/}{/           26,815      every multi-symbol cost, a pure string artefact
            mana:/rr/              404      because "{R}{R}" has no "rr" in it
            mana:/2/             8,315      against mana:2's 19,692 -- the character, not generic
            mana:/^$/            1,350      the cards with no mana cost at all
            mana:/ /               435      = mana:/\/\// -- split costs join "{1}{R} // {1}{U}"
            mana:/\smh/            605      Scryfall's own \s... shorthands apply here too

        The error sentence is the conclusive one: Scryfall compiled it.

        SCOPED TO `:` AND `=`, AND TO `mana`/`m`, because Scryfall's is. On every other operator
        the slashes go back to being value characters and the symbol lexer rejects them, quoting
        the slashes back -- `mana!=/^tap/` is `Unknown mana symbols "/^TAP/"` and `mana>=/{r}/` is
        `Unknown mana symbols "//"` -- while `mana=/{r}/` is 6,853, exactly `mana:/{r}/`.
        `devotion:/r/` shares this parser class and is `Unknown regular expression keyword
        "devotion"`, so the alias set is part of the rule rather than a guard on it.
        """
        tok = self.peek()
        if tok.type == TT.REGEX and attr.lower() in _MANA_REGEX_ALIASES and op in (":", "="):
            self.consume()
            return RegexValueNode(str(tok.value))
        if tok.type == TT.QUOTED:
            self.consume()
            value = str(tok.value).upper()
        else:
            parts: list[str] = []
            while True:
                t = self.peek()
                if t.type == TT.MANA or t.type in (TT.WORD, TT.NUMBER):
                    if parts and t.space_before:
                        break
                    self.consume()
                    parts.append(str(t.value))
                else:
                    break
            if not parts:
                msg = f"Expected mana value at position {self.peek().pos}"
                raise ParseError(msg)
            value = "".join(parts).upper()
        # A mana cost can only hold certain symbols, so anything else is a query that cannot match.
        # '{Q}' is a real symbol (untap) but never appears in a cost, which is why this asks what a
        # cost may contain rather than what Magic prints. Quoting a value is just an alternate way to
        # type it (e.g. to protect spaces), not an opt-out of this check — a quoted 'mana:"q"' used to
        # skip straight to StringValueNode, so it silently matched every card via an empty cost dict.
        invalid = first_invalid_mana_symbol(value)
        if invalid is not None:
            msg = f"Invalid mana symbol {invalid!r} at position {tok.pos}"
            raise ParseError(msg)
        return ManaValueNode(value)

    def parse_string_value(self) -> QueryNode:
        """Parse a simple string value: quoted string or bare word."""
        tok = self.peek()
        if tok.type == TT.QUOTED:
            self.consume()
            return StringValueNode(str(tok.value))
        if tok.type == TT.WORD:
            self.consume()
            return StringValueNode(str(tok.value))
        msg = f"Expected string value, got {tok.value!r} at position {tok.pos}"
        raise ParseError(msg)

    def parse_color_value(self) -> QueryNode:
        """Parse a color value: a color name, a combination of color letters, or a bare integer color count.

        A SLASH-DELIMITED VALUE IS NOT A REGEX HERE. Scryfall reads `/.../` on a colour column as
        ordinary value text; every measured pair on api.scryfall.com 2026-08-28 is an exact
        equality with the undelimited spelling:

            c:/w/            7,105 = c:w              id:/w/           7,993 = id:w
            c:/wu/             718 = c:wu             ci:/w/           7,993 = commander:/w/
            c:/white/        7,105 = c:white          produces:/g/     1,274 = produces:g
            c:/yore-tiller/     62 = c:yore-tiller    colour:/w/       7,105
            c:/2/            3,811 = c:2              c>=/2/           4,607 = c>=2

        The two NUMERIC rows are why the arm re-reads the delimited text as a value rather than
        just handing back a string: `c:2` is a colour COUNT, and `c:/2/` is the same count.

        THE FAILURE MODE IS THE UNDELIMITED ONE TOO, byte for byte: `c:/xyz/`, `id:/xyz/` and
        `produces:/xyz/` all come back `400 All of your terms were ignored.` with `Invalid
        expression "c:/xyz/" was ignored. Unknown color "x"` -- the same sentence `c:xyz` gets,
        quoting the term AS TYPED. Validating the delimited text through exactly the WORD path
        below is what reproduces that rather than approximating it.

        NOT DONE, measured and left alone: Scryfall skips non-colour characters ANYWHERE in a
        colour value, not only at the delimiters (`c:w|u` and `c:w-u` are both 718, `c:/{w}/` is
        7,105, `c://` and `c:""` are both the whole corpus). Those spellings do not survive the
        tokenizer as one token, so widening the rule would be a grammar change rather than a
        value change.
        """
        tok = self.peek()
        if tok.type == TT.REGEX:
            self.consume()
            return _color_value_from_text(str(tok.value), tok.pos)
        if tok.type == TT.QUOTED:
            self.consume()
            return StringValueNode(str(tok.value))
        if tok.type == TT.NUMBER:
            # Scryfall numeric color syntax: id>=3 / c=2 compare the NUMBER of
            # colors in the field, so a bare integer is a valid color value.
            if isinstance(tok.value, float):
                msg = f"Expected integer color count, got {tok.value!r} at position {tok.pos}"
                raise ParseError(msg)
            self.consume()
            return NumericValueNode(tok.value)
        if tok.type == TT.WORD:
            self.consume()
            val = str(tok.value)
            # The four-colour names are HYPHENATED (`yore-tiller`, `witch-maw`), and `-` is not a
            # word-continuation character, so the lexer hands this WORD MINUS WORD. Same greedy
            # hyphen-continuation rule parse_text_value uses (no space on either side) -- glue
            # first, validate once at the end, rather than checking membership before consuming.
            # WORD-only (not NUMBER, unlike parse_text_value's continuation): a color value is
            # never numeric, so `c:w-1` still stops at `w` and leaves `-1` for whatever comes next.
            while (
                self.peek().type == TT.MINUS
                and not self.peek().space_before
                and self.peek(1).type == TT.WORD
                and not self.peek(1).space_before
            ):
                self.consume()
                val += "-" + str(self.consume().value)
            if val.lower() not in _VALID_COLOR_NAMES and not all(c in _COLOR_LETTERS for c in val):
                msg = f"Invalid color value {val!r} at position {tok.pos}"
                raise ParseError(msg)
            return StringValueNode(val)
        msg = f"Expected color value, got {tok.value!r} at position {tok.pos}"
        raise ParseError(msg)

    def parse_date_value(self) -> QueryNode:
        """Parse a date value: YYYY, YYYY-MM or YYYY-MM-DD (hyphens must have no surrounding spaces)."""
        tok = self.peek()
        if tok.type != TT.NUMBER:
            msg = f"Expected date, got {tok.value!r} at position {tok.pos}"
            raise ParseError(msg)
        self.consume()
        year = _validate_mtg_year(tok.value, tok.pos)
        # Consume YYYY-MM-DD: two MINUS+NUMBER pairs without spaces
        if (
            self.peek().type == TT.MINUS
            and not self.peek().space_before
            and self.peek(1).type == TT.NUMBER
            and not self.peek(1).space_before
        ):
            self.consume()
            month_tok = self.consume()
            month = int(month_tok.value)
            if (
                self.peek().type == TT.MINUS
                and not self.peek().space_before
                and self.peek(1).type == TT.NUMBER
                and not self.peek(1).space_before
            ):
                self.consume()
                day_tok = self.consume()
                day = int(day_tok.value)
                try:
                    datetime.date(year=year, month=month, day=day)
                except ValueError as exc:
                    msg = f"Invalid date {year}-{month:02d}-{day:02d} at position {tok.pos}: {exc}"
                    raise ParseError(msg) from exc
                return StringValueNode(f"{year}-{month:02d}-{day:02d}")
            # YEAR-MONTH, with NO day: the month tokens are already consumed, and returning the
            # bare year below dropped them on the floor -- silently, so `date:2021-02` answered
            # the whole of `date:2021`.
            #
            # A partial date names a WINDOW, and the engine's released_at arm already reads six
            # digits as [yyyymm01, yyyymm31] and picks each operator's end of it; this only has to
            # hand it the six digits. The oracle is the one the bare-year fix used, a precision
            # down: a year-month must equal the range its own ends describe. Measured on
            # api.scryfall.com 2026-08-16, `date:2021-02` is 504 and `date>=2021-02 date<2021-03`
            # is 504, against `date:2021`'s 3,834 -- the answer this used to give.
            #
            # A month outside 1..12 raises, exactly as an impossible DAY already does above.
            # Scryfall 400s on `date:2021-13`, where this answered all of 2021.
            #
            # NOT zero-padding-strict: Scryfall 400s on `date:2021-2` and this reads it as
            # 2021-02. That gap is pre-existing and shared with the day path (`date:2021-2-5` is a
            # 400 there and answers here), and is left alone rather than widened.
            if not 1 <= month <= 12:
                msg = f"Invalid date {year}-{month:02d} at position {tok.pos}: month must be in 1..12"
                raise ParseError(msg)
            return StringValueNode(f"{year}-{month:02d}")
        return StringValueNode(str(year))

    def parse_year_value(self) -> QueryNode:
        """Parse a year value: 4-digit integer >= 1992."""
        tok = self.peek()
        if tok.type != TT.NUMBER:
            msg = f"Expected year, got {tok.value!r} at position {tok.pos}"
            raise ParseError(msg)
        self.consume()
        year = _validate_mtg_year(tok.value, tok.pos)
        return StringValueNode(str(year))


# ── entry point ───────────────────────────────────────────────────────────────


def parse_str_to_query(src: str | None) -> Query:
    """Parse a query string into a Query AST (lex + parse + flatten only)."""
    if not src or not src.strip():
        return Query(TrueNode())
    # Before the lexer, because a curly quote has to BE a quote by the time a term boundary is
    # decided; and rebinding `src` so the "Failed to lex/parse" messages echo the query the parser
    # actually read rather than the one the user pasted.
    src = fold_typographic_quotes(src)
    try:
        tokens = tokenize(src)
    except LexError as exc:
        msg = f'Failed to lex query: "{src}"'
        raise ValueError(msg) from exc
    except QueryBudgetExceeded:
        raise
    try:
        result = Parser(tokens).parse()
    except QueryBudgetExceeded:
        raise
    except ParseError as exc:
        msg = f'Failed to parse query: "{src}"'
        raise ValueError(msg) from exc
    return flatten_nested_operations(result)
