"""Database field information and mappings for Scryfall queries."""

from __future__ import annotations

from enum import StrEnum


class FieldType(StrEnum):
    """Enumeration of supported database field types."""

    JSONB_ARRAY = "jsonb_array"
    JSONB_OBJECT = "jsonb_object"
    NUMERIC = "numeric"
    TEXT = "text"
    DATE = "date"


class ParserClass(StrEnum):
    """Enumeration of parser classes for different field types."""

    NUMERIC = "numeric"  # Supports arithmetic operations (cmc, power, etc.)
    MANA = "mana"  # Mana cost fields with special mana value parsing
    RARITY = "rarity"  # Rarity fields with string-to-numeric conversion
    LEGALITY = "legality"  # Format/legal fields with JSON handling
    COLOR = "color"  # Color fields (card colors and color identity)
    TEXT = "text"  # Simple text fields (name, artist, oracle text)
    DATE = "date"  # Date fields with full date values
    YEAR = "year"  # Year fields with 4-digit year values


class FieldInfo:
    """Information about a database field and its search aliases."""

    def __init__(self, *, db_column_name: str, field_type: FieldType, search_aliases: list[str], parser_class: ParserClass) -> None:
        """Initialize field information.

        Args:
            db_column_name: The actual database column name.
            field_type: The type of the field.
            search_aliases: List of search aliases for this field.
            parser_class: The parser class to use for this field. If None, defaults based on field_type.
        """
        self.db_column_name = db_column_name
        self.field_type = field_type
        self.search_aliases = search_aliases
        # Default parser class based on field type if not specified
        if parser_class is None:
            parser_class = ParserClass.NUMERIC if field_type == FieldType.NUMERIC else ParserClass.TEXT
        self.parser_class = parser_class

    def __repr__(self: FieldInfo) -> str:
        """Return a string representation of the field info."""
        return (
            "FieldInfo("
            f"db_column_name={self.db_column_name}, "
            f"field_type={self.field_type}, "
            f"search_aliases={self.search_aliases}, "
            f"parser_class={self.parser_class}"
            ")"
        )


DB_COLUMNS = [
    FieldInfo(
        db_column_name="card_artist",
        field_type=FieldType.TEXT,
        search_aliases=["artist", "a"],
        parser_class=ParserClass.TEXT,
    ),
    FieldInfo(
        db_column_name="card_colors",
        field_type=FieldType.JSONB_OBJECT,
        # `colour`/`colours` are Scryfall's British spellings and answer identically (`colour:wu e:khm`
        # = `c:wu e:khm` = 6, measured 2026-08-16). `color_identity`/`coloridentity` below are the
        # reverse case -- spellings THIS parser accepts and Scryfall does not -- and are left alone:
        # answering where Scryfall warns costs a searcher nothing, while removing them would break
        # queries that already work.
        search_aliases=["color", "colors", "colour", "colours", "c"],
        parser_class=ParserClass.COLOR,
    ),
    FieldInfo(
        db_column_name="card_color_identity",
        field_type=FieldType.JSONB_OBJECT,
        # `commander` is how a player actually searches a commander's colours, and it is plain colour
        # IDENTITY: `commander:wu e:khm` = `id:wu e:khm` = 117, and it takes the counts too
        # (`commander:m e:khm` = `commander>=2 e:khm` = 74). Scryfall's identity vocabulary is a
        # BOUNDARY -- `cid`, `commanderidentity`, `colouridentity` and `colour_identity` all come
        # back "Unknown keyword" -- so nothing else joins it.
        search_aliases=["color_identity", "coloridentity", "id", "identity", "ci", "commander"],
        parser_class=ParserClass.COLOR,
    ),
    FieldInfo(
        db_column_name="card_frame_data",
        field_type=FieldType.JSONB_OBJECT,
        search_aliases=["frame"],
        parser_class=ParserClass.TEXT,
    ),
    FieldInfo(
        db_column_name="card_keywords",
        field_type=FieldType.JSONB_OBJECT,
        search_aliases=["keyword", "kw"],
        parser_class=ParserClass.TEXT,
    ),
    FieldInfo(
        db_column_name="card_name",
        field_type=FieldType.TEXT,
        search_aliases=["name"],
        parser_class=ParserClass.TEXT,
    ),
    FieldInfo(
        db_column_name="card_subtypes",
        field_type=FieldType.JSONB_ARRAY,
        search_aliases=["subtype", "subtypes"],
        parser_class=ParserClass.TEXT,
    ),
    FieldInfo(
        db_column_name="card_types",
        field_type=FieldType.JSONB_ARRAY,
        search_aliases=["type", "types", "t"],
        parser_class=ParserClass.TEXT,
    ),
    FieldInfo(
        db_column_name="cmc",
        field_type=FieldType.NUMERIC,
        search_aliases=["cmc", "mv", "manavalue"],
        parser_class=ParserClass.NUMERIC,
    ),
    FieldInfo(
        db_column_name="creature_power",
        field_type=FieldType.NUMERIC,
        search_aliases=["power", "pow"],
        parser_class=ParserClass.NUMERIC,
    ),
    FieldInfo(
        db_column_name="creature_toughness",
        field_type=FieldType.NUMERIC,
        search_aliases=["toughness", "tou"],
        parser_class=ParserClass.NUMERIC,
    ),
    # Scryfall's COMBINED power-and-toughness keyword, under both of its spellings. Not a stored
    # column: the engine adds the FRONT face's two stats per candidate card (card_engine's
    # `front_power_plus_toughness`, which carries the measurements), and the SQL path spells it as
    # the sum of the row's two columns (CardAttributeNode.to_sql). A numeric alias like any other,
    # so every comparator, a column on either side (`pt>pow`, `mv>pt`) and arithmetic all reach it
    # through the code that already serves `pow` and `tou`.
    #
    # Measured on api.scryfall.com 2026-10-03: `pt=2` and `powtou=2` 2,129, `pt:6` and `powtou:6`
    # 2,724, `pt<6` 10,818, `pt<=6` 13,542, `pt>6` 5,357, `pt>=6` 8,081, `pt!=6` 16,175 -- all
    # seven operators, on both spellings.
    FieldInfo(
        db_column_name="power_plus_toughness",
        field_type=FieldType.NUMERIC,
        search_aliases=["powtou", "pt"],
        parser_class=ParserClass.NUMERIC,
    ),
    FieldInfo(
        db_column_name="planeswalker_loyalty",
        field_type=FieldType.NUMERIC,
        search_aliases=["loyalty", "loy"],
        parser_class=ParserClass.NUMERIC,
    ),
    # Scryfall's three spellings of the EDHREC-rank keyword (measured on api.scryfall.com
    # 2026-10-03: `edhrec:1`, `edhrecrank:1` and `edhrec_rank:1` are each Sol Ring). The column was
    # sorted on and had no alias, so it could not be searched.
    FieldInfo(
        db_column_name="edhrec_rank",
        field_type=FieldType.NUMERIC,
        search_aliases=["edhrec", "edhrecrank", "edhrec_rank"],
        parser_class=ParserClass.NUMERIC,
    ),
    FieldInfo(
        db_column_name="mana_cost_jsonb",
        field_type=FieldType.JSONB_OBJECT,
        search_aliases=["mana", "m"],
        parser_class=ParserClass.MANA,
    ),
    FieldInfo(
        db_column_name="devotion",
        field_type=FieldType.JSONB_OBJECT,
        search_aliases=["devotion"],
        parser_class=ParserClass.MANA,
    ),
    FieldInfo(
        db_column_name="price_usd",
        field_type=FieldType.NUMERIC,
        search_aliases=["usd"],
        parser_class=ParserClass.NUMERIC,
    ),
    FieldInfo(
        db_column_name="price_eur",
        field_type=FieldType.NUMERIC,
        search_aliases=["eur"],
        parser_class=ParserClass.NUMERIC,
    ),
    FieldInfo(
        db_column_name="price_tix",
        field_type=FieldType.NUMERIC,
        search_aliases=["tix"],
        parser_class=ParserClass.NUMERIC,
    ),
    # LOCAL PATCH (Cloudflare port): Scryfall's `usdfoil`, the printing's own foil price (measured
    # on api.scryfall.com 2026-10-03; see src/parser/db-info.ts).
    FieldInfo(
        db_column_name="price_usd_foil",
        field_type=FieldType.NUMERIC,
        search_aliases=["usdfoil"],
        parser_class=ParserClass.NUMERIC,
    ),
    # LOCAL PATCH (Cloudflare port): Scryfall's five per-card counts and its per-printing artist
    # count, stored by card_engine's `assign_print_counts` / `assign_artist_counts` (measured on
    # api.scryfall.com 2026-10-03; see src/parser/db-info.ts).
    FieldInfo(
        db_column_name="print_count",
        field_type=FieldType.NUMERIC,
        search_aliases=["prints"],
        parser_class=ParserClass.NUMERIC,
    ),
    FieldInfo(
        db_column_name="set_count",
        field_type=FieldType.NUMERIC,
        search_aliases=["sets"],
        parser_class=ParserClass.NUMERIC,
    ),
    FieldInfo(
        db_column_name="paper_print_count",
        field_type=FieldType.NUMERIC,
        search_aliases=["paperprints"],
        parser_class=ParserClass.NUMERIC,
    ),
    FieldInfo(
        db_column_name="paper_set_count",
        field_type=FieldType.NUMERIC,
        search_aliases=["papersets"],
        parser_class=ParserClass.NUMERIC,
    ),
    FieldInfo(
        db_column_name="illustration_count",
        field_type=FieldType.NUMERIC,
        search_aliases=["illustrations"],
        parser_class=ParserClass.NUMERIC,
    ),
    FieldInfo(
        db_column_name="artist_count",
        field_type=FieldType.NUMERIC,
        search_aliases=["artists"],
        parser_class=ParserClass.NUMERIC,
    ),
    FieldInfo(
        db_column_name="produced_mana",
        field_type=FieldType.JSONB_OBJECT,
        search_aliases=["produces"],
        parser_class=ParserClass.COLOR,
    ),
    FieldInfo(
        db_column_name="raw_card_blob",
        field_type=FieldType.JSONB_OBJECT,
        search_aliases=[],
        parser_class=ParserClass.TEXT,
    ),
    FieldInfo(
        db_column_name="oracle_id",
        field_type=FieldType.TEXT,
        search_aliases=["oracleid", "oracle_id"],
        parser_class=ParserClass.TEXT,
    ),
    # LOCAL PATCH (Cloudflare port): Scryfall's two PRINTING-id keywords, each under both of its
    # spellings (measured on api.scryfall.com 2026-10-03). See src/parser/db-info.ts, which
    # carries the measurements; the engine answers them from the printing's own ids.
    FieldInfo(
        db_column_name="scryfall_id",
        field_type=FieldType.TEXT,
        search_aliases=["scryfallid", "scryfall_id"],
        parser_class=ParserClass.TEXT,
    ),
    FieldInfo(
        db_column_name="illustration_id",
        field_type=FieldType.TEXT,
        search_aliases=["illustrationid", "illustration_id"],
        parser_class=ParserClass.TEXT,
    ),
    # LOCAL PATCH (Cloudflare port): Scryfall's four EXTERNAL-id keywords, three spellings each
    # (measured on api.scryfall.com 2026-10-03; see src/parser/db-info.ts). The engine answers
    # them from the ids the compat residue already holds.
    FieldInfo(
        db_column_name="mtgo_id",
        field_type=FieldType.TEXT,
        search_aliases=["mtgoid", "mtgo_id", "mtgo"],
        parser_class=ParserClass.TEXT,
    ),
    FieldInfo(
        db_column_name="arena_id",
        field_type=FieldType.TEXT,
        search_aliases=["arenaid", "arena_id", "arena"],
        parser_class=ParserClass.TEXT,
    ),
    FieldInfo(
        db_column_name="tcgplayer_id",
        field_type=FieldType.TEXT,
        search_aliases=["tcgplayerid", "tcgplayer_id", "tcgplayer"],
        parser_class=ParserClass.TEXT,
    ),
    FieldInfo(
        db_column_name="multiverse_id",
        field_type=FieldType.TEXT,
        search_aliases=["multiverseid", "multiverse_id", "multiverse"],
        parser_class=ParserClass.TEXT,
    ),
    FieldInfo(
        db_column_name="oracle_text",
        field_type=FieldType.TEXT,
        # `fo:`/`fulloracle:` are Scryfall's FULL-oracle spellings and share this column: the
        # stored `oracle_text` IS the full text, reminder text included, so the SQL path answers
        # both from it and needs no second column. They are told apart downstream by
        # `original_attribute` -- which matters only to the card engine, whose searchable oracle
        # column has reminder text stripped out of it the way Scryfall's `o:` does.
        # Measured on api.scryfall.com 2026-08-16: `fo:lifelink` 713 / `o:lifelink` stripped,
        # `fo:draw e:khm` 57 / `o:draw e:khm` 39, `fo:/\(this creature/` 1,098 / `o:/\(/` 0.
        search_aliases=["oracle", "o", "fo", "fulloracle"],
        parser_class=ParserClass.TEXT,
    ),
    FieldInfo(
        db_column_name="flavor_text",
        field_type=FieldType.TEXT,
        search_aliases=["flavor", "ft"],
        parser_class=ParserClass.TEXT,
    ),
    # LOCAL PATCH (Cloudflare port): Scryfall's `lore:` -- a literal substring of the name, the
    # flavor name, the flavor text, the oracle text or the type line (measured on api.scryfall.com
    # 2026-10-04; see src/parser/db-info.ts). The engine composes it; there is no SQL column.
    FieldInfo(
        db_column_name="lore",
        field_type=FieldType.TEXT,
        search_aliases=["lore"],
        parser_class=ParserClass.TEXT,
    ),
    # LOCAL PATCH (Cloudflare port): Scryfall's `cheapest:` -- the printings carrying their card's
    # cheapest price in usd, eur or tix (measured on api.scryfall.com 2026-10-04; see
    # src/parser/db-info.ts). The engine answers from codes its build stores; there is no SQL column.
    FieldInfo(
        db_column_name="cheapest",
        field_type=FieldType.TEXT,
        search_aliases=["cheapest"],
        parser_class=ParserClass.TEXT,
    ),
    FieldInfo(
        db_column_name="card_oracle_tags",
        field_type=FieldType.JSONB_OBJECT,
        search_aliases=["oracle_tags", "otag", "oracletag", "function"],
        parser_class=ParserClass.TEXT,
    ),
    FieldInfo(
        db_column_name="card_art_tags",
        field_type=FieldType.JSONB_OBJECT,
        search_aliases=["art_tags", "art", "atag", "arttag"],
        parser_class=ParserClass.TEXT,
    ),
    FieldInfo(
        db_column_name="card_is_tags",
        field_type=FieldType.JSONB_OBJECT,
        search_aliases=["is", "has"],
        parser_class=ParserClass.TEXT,
    ),
    # A distinct FieldInfo from "is" above, sharing its db_column_name, so a `not:` leaf
    # generates the identical SQL/explanation as `is:` on its own -- rewrite.py's
    # negate_not_prefix distinguishes the two via original_attribute and supplies the
    # negation Scryfall's docs describe ("not: is the same as -is:").
    FieldInfo(
        db_column_name="card_is_tags",
        field_type=FieldType.JSONB_OBJECT,
        search_aliases=["not"],
        parser_class=ParserClass.TEXT,
    ),
    FieldInfo(
        db_column_name="card_rarity_int",
        field_type=FieldType.NUMERIC,
        search_aliases=["rarity", "r"],
        parser_class=ParserClass.RARITY,
    ),
    FieldInfo(
        db_column_name="card_set_code",
        field_type=FieldType.TEXT,
        # `edition` is Scryfall's fourth spelling of `set` (`edition:khm t:god` = `e:khm t:god`).
        search_aliases=["set", "s", "e", "edition"],
        parser_class=ParserClass.TEXT,
    ),
    FieldInfo(
        db_column_name="collector_number",
        field_type=FieldType.TEXT,
        search_aliases=["number", "cn"],
        parser_class=ParserClass.TEXT,
    ),
    # `collector` / `collectornumber` are Scryfall's spellings of the NUMERIC collector number only.
    # They are deliberately absent from the TEXT row above: on api.scryfall.com (2026-10-03)
    # `collector>=390` = `cn>=390`, but `collector:abc` is an unknown keyword where `cn:abc` is a
    # string comparison that matches nothing.
    FieldInfo(
        db_column_name="collector_number_int",
        field_type=FieldType.NUMERIC,
        search_aliases=["number", "cn", "collector", "collectornumber"],
        parser_class=ParserClass.NUMERIC,
    ),  # No direct aliases - will be routed
    FieldInfo(
        db_column_name="card_legalities",
        field_type=FieldType.JSONB_OBJECT,
        search_aliases=["format", "f", "legal", "banned", "restricted"],
        parser_class=ParserClass.LEGALITY,
    ),
    FieldInfo(
        db_column_name="card_lang",
        field_type=FieldType.TEXT,
        search_aliases=["lang", "language"],
        parser_class=ParserClass.TEXT,
    ),
    FieldInfo(
        db_column_name="card_set_type",
        field_type=FieldType.TEXT,
        search_aliases=["set_type", "settype", "st"],
        parser_class=ParserClass.TEXT,
    ),
    FieldInfo(
        db_column_name="card_layout",
        field_type=FieldType.TEXT,
        search_aliases=["layout"],
        parser_class=ParserClass.TEXT,
    ),
    FieldInfo(
        db_column_name="card_border",
        field_type=FieldType.TEXT,
        search_aliases=["border"],
        parser_class=ParserClass.TEXT,
    ),
    FieldInfo(
        db_column_name="card_watermark",
        field_type=FieldType.TEXT,
        search_aliases=["watermark", "wm"],
        parser_class=ParserClass.TEXT,
    ),
    # LOCAL PATCH (Cloudflare port): Scryfall's `stamp:`, the printing's security stamp (measured
    # on api.scryfall.com 2026-10-03; see src/parser/db-info.ts).
    FieldInfo(
        db_column_name="security_stamp",
        field_type=FieldType.TEXT,
        search_aliases=["stamp"],
        parser_class=ParserClass.TEXT,
    ),
    FieldInfo(
        db_column_name="released_at",
        field_type=FieldType.DATE,
        search_aliases=["date"],
        parser_class=ParserClass.DATE,
    ),
    FieldInfo(
        db_column_name="released_at",
        field_type=FieldType.DATE,
        search_aliases=["year"],
        parser_class=ParserClass.YEAR,
    ),
]

KNOWN_CARD_ATTRIBUTES = set()
NUMERIC_CARD_ATTRIBUTES: set[str] = set()
SEARCH_NAME_TO_DB_NAME = {}

ALIAS_TO_FIELD_INFOS: dict[str, list[FieldInfo]] = {}
COLNAME_TO_FIELD_INFOS: dict[str, list[FieldInfo]] = {}
PARSER_CLASS_TO_FIELD_INFOS: dict[ParserClass, list[FieldInfo]] = {}

for col in DB_COLUMNS:
    for ialias in col.search_aliases:
        ALIAS_TO_FIELD_INFOS.setdefault(ialias.lower(), []).append(col)

    COLNAME_TO_FIELD_INFOS.setdefault(col.db_column_name, []).append(col)
    PARSER_CLASS_TO_FIELD_INFOS.setdefault(col.parser_class, []).append(col)

    KNOWN_CARD_ATTRIBUTES.add(col.db_column_name.lower())
    KNOWN_CARD_ATTRIBUTES.update(alias.lower() for alias in col.search_aliases)
    if col.parser_class == ParserClass.NUMERIC:
        NUMERIC_CARD_ATTRIBUTES.add(col.db_column_name.lower())
        NUMERIC_CARD_ATTRIBUTES.update(alias.lower() for alias in col.search_aliases)
    SEARCH_NAME_TO_DB_NAME[col.db_column_name.lower()] = col.db_column_name

    for ialias in col.search_aliases:
        SEARCH_NAME_TO_DB_NAME[ialias.lower()] = col.db_column_name


CARD_SUPERTYPES = {
    "Basic",
    "Legendary",
    "Snow",
    "World",
}

CARD_TYPES = {
    "Artifact",
    "Battle",  # reaches the corpus once faces merge (#400): every battle is a transform front
    "Conspiracy",
    "Creature",
    "Enchantment",
    "Instant",
    "Kindred",  # new name for tribal
    "Land",
    "Planeswalker",
    "Sorcery",
    "Tribal",
}

# The legality aliases share one column but do not ask the same question of it: the alias picks the
# status the value is checked against. Everything that reads an alias's meaning goes through this
# table, so "same field" and "same predicate" cannot drift apart (CardAttributeNode equality, and the
# SQL / engine rhs builders in card_query_nodes).
LEGALITY_ALIAS_TO_STATUS = {
    "format": "legal",
    "f": "legal",
    "legal": "legal",
    "banned": "banned",
    "restricted": "restricted",
}

FORMAT_CODE_TO_NAME = {
    "m": "modern",
    "s": "standard",
    "l": "legacy",
    "p": "pauper",
    "c": "commander",
    "v": "vintage",
    "h": "historic",
}


# LOCAL PATCH (Cloudflare port): the `is:` classes that are Scryfall's own record, read from the
# port's measured table (engine/builder/src/is_lists.tsv, written by `bun run is-lists`; the
# format and the measurements are at engine/builder/src/is_lists.rs). One table, so this tree and
# the port's builder cannot name different printings. Outside the port's checkout the file is
# absent and each value is the empty class.
def _measured_is_list(tag: str) -> str:
    """Build the SQL membership test for one measured `is:` list.

    Args:
        tag: The `is:` value, as the table's first column spells it.

    Returns:
        A boolean SQL expression over the row alias `cards`.
    """
    from pathlib import Path  # noqa: PLC0415 -- only this port-local table needs it

    table = Path(__file__).resolve().parents[4] / "engine" / "builder" / "src" / "is_lists.tsv"
    if not table.is_file():
        return "FALSE"

    def quote(value: str) -> str:
        return "'" + value.replace("'", "''") + "'"

    sets: list[str] = []
    oracles: list[str] = []
    included: list[str] = []
    excluded: list[str] = []
    for line in table.read_text(encoding="utf-8").split("\n"):
        fields = line.split("\t")
        if line.startswith("#") or fields[0] != tag:
            continue
        kind, key = fields[1], fields[2]
        if kind == "set":
            sets.append(quote(key))
        elif kind == "oracle":
            oracles.append(quote(key))
        else:
            numbers = ", ".join(quote(number) for number in fields[-1].split(" "))
            test = f"(cards.card_set_code = {quote(key)} AND cards.collector_number IN ({numbers})"
            if kind.endswith("row"):
                test += f" AND cards.raw_card_blob->>'lang' = {quote(fields[3])}"
            (excluded if kind.startswith("not") else included).append(test + ")")
    if sets:
        included.append(f"cards.card_set_code IN ({', '.join(sets)})")
    if oracles:
        included.append(f"cards.oracle_id::text IN ({', '.join(oracles)})")
    sql = "(" + " OR ".join(included or ["FALSE"]) + ")"
    return sql + (" AND NOT (" + " OR ".join(excluded) + ")" if excluded else "")


# The `is:` values derivable from a card's own row, as {card_is_tags key: boolean SQL expression}.
# `_sync_boolean_is_tags` rebuilds the column from these after each import -- no per-tag API sweep,
# unlike admin_resource.CUSTOM_IS_TAGS, and no accumulation in the import loop -- and
# `rewrite.SUPPORTED_IS_VALUES` reads the keys so the parser knows which `is:` values have data
# behind them. Adding a tag here is the whole change on both sides; it lives in db_info rather than
# admin_resource because the parser cannot import that module.
#
# Each expression must reference the row alias `cards` (it runs inside a correlated subquery, not a
# plain WHERE). Upstream #1000 generalized this from {tag: blob key} to an arbitrary expression,
# which is what lets one mechanism cover plain top-level booleans, promo_types/keywords/finishes
# array membership, single-field lookups (set_type, preview.source) and, per #1001,
# `mana_cost_text` regexes -- the last of which replaces a brittle ~15-term OR rewrite for
# `is:hybrid`/`is:phyrexian` over an open, growing symbol set.
#
# `promo`/`reprint`/`foil` were held back once over their cardinality -- they cover 6,125 / 17,150 /
# 29,829 cards against `reserved`'s 571 -- so the memory question was asked before landing them and
# then answered: the same corpus (2026-08-16 all_cards, 31,724 cards / 517,746 rows) built twice,
# archives totalling 363.02 MiB before and 364.17 MiB after. +1.16 MiB, +0.32%, for three of the
# densest tags in the vocabulary, because a value carried by that share of the corpus stores as a
# bitmap plane rather than a posting list. `foil` is Scryfall's deprecated top-level boolean, which
# says the same thing as `finishes` containing "foil".
#
# Spelling: the KEY is the word a player types, so it follows Scryfall's own syntax page --
# `is:judge_gift`, not `is:judgegift` (the concatenated form is the promo_types MEMBER, on the
# right-hand side). `rewrite.py` carries `is:judge` as an alias onto it, because Scryfall accepts
# that spelling too.
BOOLEAN_IS_TAGS: dict[str, str] = {
    # -- plain top-level booleans on the bulk card object --------------------------------
    "booster": "cards.raw_card_blob->'booster' = 'true'::jsonb",
    # LOCAL PATCH (Cloudflare port): Scryfall's `is:contentwarning`, 7 cards / 28 printings
    # (2026-10-04), every one carrying the flag.
    "contentwarning": "cards.raw_card_blob->'content_warning' = 'true'::jsonb",
    "digital": "cards.raw_card_blob->'digital' = 'true'::jsonb",
    "foil": "cards.raw_card_blob->'foil' = 'true'::jsonb",
    "fullart": "cards.raw_card_blob->'full_art' = 'true'::jsonb",
    "gamechanger": "cards.raw_card_blob->'game_changer' = 'true'::jsonb",
    "hires": "cards.raw_card_blob->'highres_image' = 'true'::jsonb",
    "nonfoil": "cards.raw_card_blob->'nonfoil' = 'true'::jsonb",
    "oversized": "cards.raw_card_blob->'oversized' = 'true'::jsonb",
    "promo": "cards.raw_card_blob->'promo' = 'true'::jsonb",
    "reprint": "cards.raw_card_blob->'reprint' = 'true'::jsonb",
    "reserved": "cards.raw_card_blob->'reserved' = 'true'::jsonb",
    "spotlight": "cards.raw_card_blob->'story_spotlight' = 'true'::jsonb",
    "textless": "cards.raw_card_blob->'textless' = 'true'::jsonb",
    "variation": "cards.raw_card_blob->'variation' = 'true'::jsonb",
    # -- array membership (promo_types, finishes, keywords) ------------------------------
    #
    # Every promo_types mapping was established by READING the cards Scryfall returns rather than
    # by guessing the spelling: `is:X` was fetched from api.scryfall.com on 2026-08-16 and the
    # `promo_types` arrays of the results intersected, which is what turns `is:judge_gift` into
    # `judgegift` and `is:stamped` into `stamped` (its results also all carry `promopack`, which is
    # the broader tag and not the one asked for). `is:prerelease` and `is:rebalanced` are the same
    # shape -- both intersections carry a second, broader member (`datestamped`, `alchemy`) that
    # has its own `is:` value, so the narrower one is the mapping.
    "arena_league": "cards.raw_card_blob->'promo_types' @> '\"arenaleague\"'",
    "boosterfun": "cards.raw_card_blob->'promo_types' @> '\"boosterfun\"'",
    "buyabox": "cards.raw_card_blob->'promo_types' @> '\"buyabox\"'",
    "convention": "cards.raw_card_blob->'promo_types' @> '\"convention\"'",
    "datestamped": "cards.raw_card_blob->'promo_types' @> '\"datestamped\"'",
    "etched": "cards.raw_card_blob->'finishes' @> '\"etched\"'",
    "fnm": "cards.raw_card_blob->'promo_types' @> '\"fnm\"'",
    "gameday": "cards.raw_card_blob->'promo_types' @> '\"gameday\"'",
    "giftbox": "cards.raw_card_blob->'promo_types' @> '\"giftbox\"'",
    "glossy": "cards.raw_card_blob->'promo_types' @> '\"glossy\"'",
    "instore": "cards.raw_card_blob->'promo_types' @> '\"instore\"'",
    "intro_pack": "cards.raw_card_blob->'promo_types' @> '\"intropack\"'",
    "judge_gift": "cards.raw_card_blob->'promo_types' @> '\"judgegift\"'",
    "league": "cards.raw_card_blob->'promo_types' @> '\"league\"'",
    "media_insert": "cards.raw_card_blob->'promo_types' @> '\"mediainsert\"'",
    # "Partner with <name>" cards carry a plain "Partner" keyword alongside it (verified
    # against the corpus), so checking for "Partner" alone already covers both.
    "partner": "cards.raw_card_blob->'keywords' @> '\"Partner\"'",
    "planeswalker_deck": "cards.raw_card_blob->'promo_types' @> '\"planeswalkerdeck\"'",
    "player_rewards": "cards.raw_card_blob->'promo_types' @> '\"playerrewards\"'",
    "prerelease": "cards.raw_card_blob->'promo_types' @> '\"prerelease\"'",
    "rebalanced": "cards.raw_card_blob->'promo_types' @> '\"rebalanced\"'",
    "release": "cards.raw_card_blob->'promo_types' @> '\"release\"'",
    "set_promo": "cards.raw_card_blob->'promo_types' @> '\"setpromo\"'",
    "stamped": "cards.raw_card_blob->'promo_types' @> '\"stamped\"'",
    "universesbeyond": "cards.raw_card_blob->'promo_types' @> '\"universesbeyond\"'",
    # LOCAL PATCH (Cloudflare port): five promo_types members Scryfall answers `is:` for,
    # each read off the printings it returns (2026-10-04; see the port's db-info.ts).
    "premiereshop": "cards.raw_card_blob->'promo_types' @> '\"premiereshop\"'",
    "schinesealtart": "cards.raw_card_blob->'promo_types' @> '\"schinesealtart\"'",
    "setextension": "cards.raw_card_blob->'promo_types' @> '\"setextension\"'",
    "singularityfoil": "cards.raw_card_blob->'promo_types' @> '\"singularityfoil\"'",
    "themepack": "cards.raw_card_blob->'promo_types' @> '\"themepack\"'",
    # LOCAL PATCH (Cloudflare port): `is:` values Scryfall answers that are a field, a list of
    # sets or a list of names -- each read off every printing it returns, 2026-10-04 (see the
    # port's db-info.ts and the builder's `class_tags`). `fwb` is not here: its rows are Revised's
    # non-English ones, which this corpus (default_cards) does not hold.
    "moonlitland": "cards.raw_card_blob->'promo_types' @> '\"moonlitland\"'",
    "back": (
        "cards.raw_card_blob ? 'card_back_id' "
        "AND cards.raw_card_blob->>'card_back_id' <> '0aeebaf5-8c7d-4636-9e82-8c27447861f7'"
    ),
    "indicator": (
        "jsonb_array_length(COALESCE(cards.raw_card_blob->'color_indicator', '[]'::jsonb)) > 0 "
        "OR jsonb_path_exists(cards.raw_card_blob, '$.card_faces[*].color_indicator[*]')"
    ),
    "attractionlights": "cards.raw_card_blob ? 'attraction_lights'",
    "fbb": (
        "cards.card_set_code IN ('fbb', 'bchr', 'ren', 'rin') "
        "OR (cards.card_set_code = '4bb' AND cards.raw_card_blob->>'lang' NOT IN ('ko', 'zht'))"
    ),
    "unset": (
        "cards.card_set_code IN "
        "('ugl', 'unh', 'ust', 'und', 'unf', 'sunf', 'tunf', 'tund', 'tust', 'punh', 'pust', 'ulst')"
    ),
    "tron": "cards.card_name IN ('Urza''s Mine', 'Urza''s Power Plant', 'Urza''s Tower')",
    "vergeland": (
        "cards.card_name IN ('Blazemire Verge', 'Bleachbone Verge', 'Floodfarm Verge', 'Gloomlake Verge', "
        "'Hushwood Verge', 'Riverpyre Verge', 'Sunbillow Verge', 'Thornspire Verge', 'Wastewood Verge', "
        "'Willowrush Verge')"
    ),
    "timeshifted": (
        "cards.raw_card_blob->>'frame' = '1997' AND (cards.card_set_code IN ('tsb', 'tsr') "
        "OR (cards.card_set_code = 'plst' AND cards.raw_card_blob->>'rarity' = 'special'))"
    ),
    # LOCAL PATCH (Cloudflare port): the last values Scryfall answers that this vocabulary lacked
    # (2026-10-09; see the port's db-info.ts GATEWAY_IS_TAG). `gateway` and `lair` are accepted
    # there and answer nothing. Six are Scryfall's own list, copied (`_measured_is_list`).
    # `related` is a card some printing of which carries `all_parts`, and the listed cards that
    # carry none. `covered` -- a printing outside the default tier of its card's own order -- is
    # not here: its rule is the port builder's `print_tier`, which no expression over one row is.
    "gateway": "FALSE",
    "lair": "FALSE",
    "intro": _measured_is_list("intro"),
    "invitational": _measured_is_list("invitational"),
    "jumpstart": _measured_is_list("jumpstart"),
    "misprint": _measured_is_list("misprint"),
    "spellbook": _measured_is_list("spellbook"),
    "spikey": _measured_is_list("spikey"),
    "related": (
        "(EXISTS (SELECT 1 FROM magic.cards AS sibling WHERE sibling.oracle_id = cards.oracle_id "
        "AND jsonb_array_length(COALESCE(sibling.raw_card_blob->'all_parts', '[]'::jsonb)) > 0) OR "
        + _measured_is_list("related")
        + ")"
    ),
    # -- single-field lookups: shapes the old {tag: blob key} table could not express -----
    # LOCAL PATCH (Cloudflare port): the SOURCE alone is not Scryfall's `is:scryfallpreview`. On
    # 2026-10-04 that answered 7 printings there; 325 carry `preview.source = 'Scryfall'`, 321 of
    # them the 2026 `slz` set, whose `source_uri` is the set page or NULL and none of which is in
    # Scryfall's answer. The four that are carry the card's OWN page as the source, and the other
    # three (uma/50, grn/103 and the List reprint of it) carry no `preview` object at all.
    "scryfallpreview": (
        "(cards.raw_card_blob->'preview'->>'source' = 'Scryfall' "
        "AND cards.raw_card_blob->'preview'->>'source_uri' LIKE 'https://scryfall.com/card/%') "
        "OR (cards.card_set_code, cards.collector_number) IN (('uma', '50'), ('grn', '103'), ('plst', 'GRN-103'))"
    ),
    # -- mana-symbol classes (#1001, corrected by #1011) ---------------------------------
    #
    # FOUR hybrid families, not one: the ten `{W/U}` symbols, the twobrid `{2/W}` cycle, the
    # colourless-hybrid `{C/W}` cycle and Phyrexian-hybrid `{W/U/P}`. `{C/P}` is excluded because
    # colourless Phyrexian is not hybrid and Scryfall agrees (`is:hybrid o:"{c/p}"` is empty).
    "hybrid": r"cards.mana_cost_text ~ '\{([0-9]+|[WUBRGC])/[WUBRGC](/P)?\}'",
    # Phyrexian is ANYWHERE on the card: 36 of the 73 carry the symbol in rules text and nowhere
    # else, so the cost alone answers 37. `{C/P}` IS in this class -- it exists on cards even
    # though #909's validator rejects it as a query term, which is the case a stored tag answers
    # and an `m:` rewrite cannot.
    "phyrexian": (
        r"cards.mana_cost_text ~ '\{([WUBRGC]/)?[WUBRGC]/P\}' "
        r"OR cards.oracle_text ~* '\{([wubrgc]/)?[wubrgc]/p\}'"
    ),
}

# NOT STORED, deliberately: `masterpiece`. `st:masterpiece` is the same predicate as upstream's
# `set_type = 'masterpiece'` expression and is exact (empty set difference on api.scryfall.com,
# 2026-08-16), so storing it would be a second copy of an answer a rewrite already gives for no
# archive bytes.
#
# `hybrid` and `phyrexian` ARE stored, but not with the regexes #1001 landed: measured against
# Scryfall on 2026-08-23 (unique=cards, simulated over the cards it returns), `\{[WUBRG]/[WUBRG]\}`
# answers 569 of `is:hybrid`'s 603 and `\{[WUBRG]/P\}` answers 33 of `is:phyrexian`'s 73. The
# widened pair above is exact on the single-face corpus and is upstream PR #1011; this tree carries
# it ahead of the pin, which is why these two entries differ from a76f0cb.
