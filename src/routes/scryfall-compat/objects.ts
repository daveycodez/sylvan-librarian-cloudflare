// Scryfall response objects: card reconstruction and the envelopes around it.
// Port of api/scryfall_compat/objects.py (upstream #912).
//
// Everything here is pure — rows in, objects out — so the payload shape is testable without an
// engine or a request. routes.ts owns the HTTP side.
//
// DELIBERATE DEVIATION: upstream carries a second builder input, `sql_row_to_engine_row`, so its
// Postgres fallback can reach the same `to_scryfall_card`. This port has no SQL (see the README's
// "Deviations from upstream"), so there is one input shape — an engine row keyed by
// JSON_FIELD_TABLE name — and `_EngineMiss` has no counterpart: a miss IS a 404.
//
// The rule that runs through the whole file: **absent stays absent**. Scryfall OMITS a key it has
// no value for rather than sending null, so a card that sprouts nulls Scryfall never sent differs
// from Scryfall on every row, which is the one thing a drop-in replacement cannot do. The engine
// renders an absent field as JSON `null` (see JSON_FIELD_TABLE), so `null` is the wire form of
// "was not there" and every read below has to drop it rather than pass it through.

/** An engine row: JSON_FIELD_TABLE names to values, absent rendered as null. */
export type EngineRow = Record<string, unknown>;

/**
 * Scryfall's original six `version` names for `format=image`. imageUri() below accepts any key of
 * the card's `image_uris`, so the five webp names and `jpeg` work as parameters here too.
 *
 * No `version`, or one Scryfall does not know, means `display` (measured against api.scryfall.com
 * 2026-12-27). It was the `large` jpg, which Scryfall retires on 2027-01-01.
 */
export const IMAGE_VERSIONS = ["small", "normal", "large", "png", "art_crop", "border_crop"] as const;
export const DEFAULT_IMAGE_VERSION = "display";

/**
 * Scryfall pages every card list at 175, and clients page by following `next_page` rather than by
 * computing offsets, so this has to match or a client's page count silently disagrees with ours.
 */
export const PAGE_SIZE = 175;

/** Scryfall caps a collection POST at 75 identifiers and 422s past it. */
export const MAX_COLLECTION_IDENTIFIERS = 75;
/**
 * The most bytes a collection body may carry before it is refused unread. 75 identifiers of the
 * longest shape (`{"set": "…", "collector_number": "…"}` with full names) are under 10KB; a body
 * past this cannot be a valid batch, and parsing it first spent the metered isolate on a request
 * the count rule was going to refuse anyway. Unmeasured against Scryfall: the count sentence is
 * the closest measured answer, so an oversized body gets it.
 */
export const MAX_COLLECTION_BODY_BYTES = 65_536;

/** Scryfall caps an autocomplete catalog at 20 names. */
export const MAX_AUTOCOMPLETE_VALUES = 20;

/** Scryfall's card back, one image for every normal card. */
export const CARD_BACK_ID = "0aeebaf5-8c7d-4636-9e82-8c27447861f7";

/**
 * The file extension each `image_uris` size is served as, in Scryfall's own key order.
 *
 * TWELVE, not the six this port shipped with. Scryfall added five webp sizes — `thumb`, `grid`,
 * `display`, `art`, `crop` — and then `jpeg`, and every card object it serves carries them all.
 *
 * `jpeg` is `normal` under the name Scryfall is moving it to (measured against api.scryfall.com
 * 2026-12-27: the last key, with the same `/normal/….jpg` URL). Scryfall serves both today, so
 * both are here.
 *
 * Unconditional, and measured that way: across all 540,484 printings in the 2026-08-16 all_cards
 * bulk, `image_uris` is either wholly ABSENT (8,444 cards, 7,641 faces — the layouts whose picture
 * lives on the other level) or carries exactly the first eleven keys in exactly this order. Not one
 * card, face, layout or `image_status` carries a partial set, so there is no per-key conditionality
 * to round-trip the way `printed_*` has.
 *
 * Derived, not stored: the same scan confirms all eleven URLs are the same pure function of the id
 * and the face on every one of the 548,604 objects that has them — `art_crop` and `art` are
 * different sizes of the same path, not a stored pair. Adding them costs zero archive bytes, which
 * is why this is a table and not a column.
 *
 * The one exception is to the VALUES, not the key set: a one-image printing with no scan
 * (`image_status: "missing"`) serves MISSING_IMAGE_URI for every key.
 */
const IMAGE_EXTENSIONS: Record<string, string> = {
	small: "jpg",
	normal: "jpg",
	large: "jpg",
	png: "png",
	art_crop: "jpg",
	border_crop: "jpg",
	thumb: "webp",
	grid: "webp",
	display: "webp",
	art: "webp",
	crop: "webp",
	jpeg: "jpg",
};

/**
 * The same table pre-entried as [size, directory, extension], because imageUris() walks it once per
 * card and once per face. A size's directory is its own name, except `jpeg`, which is `normal`'s file.
 */
const IMAGE_EXTENSION_ENTRIES: readonly (readonly [string, string, string])[] = Object.entries(IMAGE_EXTENSIONS).map(
	([size, ext]) => [size, size === "jpeg" ? "normal" : size, ext] as const,
);

/**
 * Scryfall's placeholder for a printing it has no scan of, bare of any cache-buster (trk/91/it,
 * measured 2026-12-27; the 2026-08-16 bulk had errors.scryfall.com/soon.jpg).
 */
export const MISSING_IMAGE_URI = "https://cards.scryfall.io/soon.webp";

/** Every image key, each the placeholder. */
function missingImageUris(): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [size] of IMAGE_EXTENSION_ENTRIES) out[size] = MISSING_IMAGE_URI;
	return out;
}

/**
 * Every field the engine must return for a card object to be assembled. Passed as `fields=` on
 * each lookup, so the engine emits exactly this and nothing is fetched that is never read.
 *
 * Two more than upstream's list: `border_color` and `frame`. Upstream's `to_scryfall_card` reads
 * both but never asks for them, so on its engine path every card carries `border_color: null` and
 * no `frame` at all — see the FIELD_TABLE note in card_engine's lib.rs.
 */
/**
 * Whether the printing carries `purchase_uris`: every one does but those whose only game is Arena.
 *
 * Over the 2026-08-16 default_cards bulk, all 3,675 `["arena"]` printings lack the key and every
 * other printing without a `content_warning` has it, the `["astral"]` and `["sega"]` ones included.
 * An absent `games` list emits.
 */
function soldSomewhere(row: EngineRow): boolean {
	const games = list(row, "games");
	return games.length === 0 || games.some((g) => g !== "arena");
}

export const CARD_OBJECT_FIELDS: readonly string[] = [
	"name",
	"scryfall_id",
	"oracle_id",
	"layout",
	"mana_cost",
	"cmc",
	"type_line",
	"oracle_text",
	"printed_name",
	"printed_type_line",
	"printed_text",
	"flavor_name",
	"life_modifier",
	"hand_modifier",
	"power",
	"toughness",
	"loyalty",
	"colors",
	"color_identity",
	"card_keywords",
	"set_code",
	"set_name",
	"collector_number",
	"rarity",
	"flavor_text",
	"artist",
	"illustration_id",
	"released_at",
	"legalities",
	"edhrec_rank",
	"price_usd",
	"price_eur",
	"price_tix",
	"watermark",
	"card_frame_data",
	"card_is_tags",
	"border_color",
	"frame",
	"lang",
	"image_status",
	"set_type",
	"security_stamp",
	"set_id",
	"arena_id",
	"mtgo_id",
	"mtgo_foil_id",
	"tcgplayer_id",
	"tcgplayer_etched_id",
	"cardmarket_id",
	"penny_rank",
	"image_updated_at",
	"price_usd_foil",
	"price_usd_etched",
	"price_eur_foil",
	"multiverse_ids",
	"promo_types",
	"frame_effects",
	"games",
	"finishes",
	"booster",
	"digital",
	"foil",
	"nonfoil",
	"full_art",
	"highres_image",
	"oversized",
	"promo",
	"reprint",
	"story_spotlight",
	"textless",
	"variation",
	"card_faces",
	"all_parts",
	"produced_mana",
	"color_indicator",
	// The x27 residue: `artist_ids` off the collection vocab, and the seven rare keys a printing's
	// `extras_id` string holds (see core_api.rs's PRINTING_EXTRA_KEYS). Engine-only names — none
	// is in /search's RESULT_FIELD_NAMES, so upstream's `fields=` surface does not change.
	"artist_ids",
	"resource_id",
	"game_changer_category",
	"variation_of",
	"attraction_lights",
	"card_back_id",
	"preview",
	"content_warning",
];

/**
 * A face's keys in api.scryfall.com's order — `object` (and a reversible face's `oracle_id`) lead,
 * `image_uris` closes, and a reversible face's `cmc` follows `mana_cost`. The Rust twin is
 * `FACE_KEY_ORDER` in card_object.rs, whose note has the measurement. The engine hands a face over
 * as a map whose keys arrive ALPHABETICAL, which is the order this used to copy through.
 */
const FACE_KEY_ORDER: readonly string[] = [
	"layout",
	"name",
	"printed_name",
	"flavor_name",
	"mana_cost",
	"type_line",
	"printed_type_line",
	"oracle_text",
	"printed_text",
	"colors",
	"color_indicator",
	"power",
	"toughness",
	"loyalty",
	"defense",
	"flavor_text",
	"watermark",
	"artist",
	"artist_id",
	"illustration_id",
];

/** A related card's keys in Scryfall's order; the derived `uri` closes it. Twin: RELATED_KEY_ORDER. */
const RELATED_KEY_ORDER: readonly string[] = ["object", "id", "component", "name", "type_line"];

/** `preview`'s keys in Scryfall's order. Twin: PREVIEW_KEY_ORDER. */
const PREVIEW_KEY_ORDER: readonly string[] = ["source", "source_uri", "previewed_at"];

/**
 * Scryfall's fixed order of the formats in `legalities` — the same on every card object. A format
 * this list does not know yet follows in the stored order rather than being dropped. Twin:
 * LEGALITY_ORDER in card_object.rs.
 */
const LEGALITY_ORDER: readonly string[] = [
	"standard",
	"future",
	"historic",
	"timeless",
	"gladiator",
	"pioneer",
	"modern",
	"legacy",
	"pauper",
	"vintage",
	"penny",
	"commander",
	"oathbreaker",
	"standardbrawl",
	"brawl",
	"competitivebrawl",
	"alchemy",
	"paupercommander",
	"duel",
	"oldschool",
	"premodern",
	"predh",
	"tlr",
];

/** A map's members in `order`, then any it does not name, in the map's own order. */
function orderedObject(map: Record<string, unknown>, order: readonly string[]): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const key of order) if (Object.hasOwn(map, key)) out[key] = map[key];
	for (const [key, value] of Object.entries(map)) if (!order.includes(key)) out[key] = value;
	return out;
}

/**
 * Epoch seconds as Scryfall's `image_updated_at` — ISO-8601 UTC to the second, `Z`-suffixed
 * (`"2026-07-13T00:36:48Z"`). The store keeps the seconds, which the image cache-buster is too.
 */
export function iso8601Utc(seconds: number): string {
	return new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * The layouts whose faces each get their OWN image — and, with it, their own copy of every value
 * the one-image layouts keep at the top level.
 *
 * This is the single fact the whole multi-face branch turns on, and it is a property of the
 * LAYOUT, not of anything the row carries: a transform card's front and back are two photographs,
 * so Scryfall puts `image_uris`, `colors`, `power`, `illustration_id`, `flavor_text` and the rest
 * on the faces and sends NO top-level copy (and no `card_back_id` — there is no shared back). A
 * split or adventure card is ONE photograph of one piece of cardboard, so Scryfall sends one
 * top-level `image_uris` and one top-level `colors`, and its faces carry only text.
 *
 * Verified exhaustively against the 2026-08-16 all_cards bulk: of 540,484 printings, every row of
 * these five layouts has per-face `image_uris` and no top-level one, and every row of every other
 * layout has the reverse — zero exceptions in either direction. This port used to serve per-face
 * URLs for all multi-face cards, which invented a `.../back/...` URL with no image behind it on
 * every split, flip, adventure and prepare printing.
 */
const TWO_IMAGE_LAYOUTS = new Set(["art_series", "double_faced_token", "modal_dfc", "reversible_card", "transform"]);

/**
 * The multi-face layouts whose `related_uris.edhrec` link keeps the JOINED name.
 *
 * EDHREC files a transforming or adventuring card under its front face (`cc=Delver+of+Secrets`,
 * `cc=Brazen+Borrower`, `cc=Erayo%2C+Soratami+Ascendant`, `cc=Agadeem%27s+Awakening`) and a split
 * or double-backed card under both halves (`cc=Fire+%2F%2F+Ice`, `cc=Wear+%2F%2F+Tear`,
 * `cc=Temple+Garden+%2F%2F+Temple+Garden`, `cc=Punchcard+%2F%2F+Punchcard`) — all eight verified
 * against api.scryfall.com. `art_series` sits with the front-face group, not with the other
 * two-image layouts.
 *
 * THE MARKETPLACES SPLIT THE SAME WAY, which is why this list is no longer edhrec's alone — every
 * `purchase_uris` search fallback takes the same string. Measured on api.scryfall.com 2026-08-31,
 * on printings missing the ids so the search form is what Scryfall emits: `Snake // Zombie`
 * (double_faced_token) searches cardmarket, cardhoarder and the tcgplayer link inside Scryfall's
 * partner redirect for `Snake // Zombie`; `Bind // Liberate` (split) and `Mechtitan // Mechtitan`
 * (reversible_card) likewise; while `Champions of Archery // Join the Group` (adventure),
 * `Curse of the Fire Penguin // …` (flip) and `Aang and Katara // Aang and Katara` (art_series)
 * all search for their FRONT face. The `tcgplayer_infinite_*` links in `related_uris` are the one
 * exception: they keep the joined name on every layout, split included.
 */
const JOINED_SEARCH_LAYOUTS = new Set(["double_faced_token", "reversible_card", "split"]);

/**
 * Top-level keys a two-image layout does not carry, because they belong to a face there.
 *
 * `watermark` is deliberately NOT here — it is face-owned on EVERY faced layout, not only the
 * two-image ones. See FACED_OWNED_KEYS.
 */
const FACE_OWNED_KEYS = new Set([
	"colors",
	"card_back_id",
	"illustration_id",
	"power",
	"toughness",
	"loyalty",
	"flavor_text",
	"color_indicator",
]);

/**
 * Top-level keys ANY card with `card_faces` omits, two-image or not — the Rust twin is
 * `is_faced_owned_key` in card_object.rs.
 *
 * Just `watermark`, measured rather than reasoned: over the whole 2026-08-16 all_cards bulk
 * api.scryfall.com sends a top-level `watermark` on 36,437 printings and on 0 of the 12,098 with
 * `card_faces`. A split card like `Research // Development` (dis/155) is ONE image and one piece
 * of cardboard, so it never reached the two-image gate, and this port emitted a key Scryfall
 * sends on no faced printing at all — on all 156 of them that carry a face watermark.
 */
const FACED_OWNED_KEYS = new Set(["watermark"]);

/**
 * Top-level keys a ONE-IMAGE faced card (split, flip, adventure, prepare) takes from its FRONT
 * face, not from the engine's merged row — the Rust twin is `FRONT_FACE_KEYS` in card_object.rs.
 *
 * The row is the SEARCH row: the builder overlays every face on the card and folds the faces
 * together (`merge_face_drafts`), so `flavor_text` is every face's text joined with "\n//\n" and
 * the stats are the first face that has any. Neither is Scryfall's top-level value, which is face
 * 0's and only face 0's — 900 of 900 one-image faced printings of the 2026-05-31 default_cards
 * bulk for each of these keys, and 650 of 650 adventure printings with flavor text in every
 * language on api.scryfall.com (2026-09-26, `is:adventure has:flavor lang:any`), where the
 * adventure half never has flavor of its own. What the merge got wrong, measured on the same bulk:
 *
 *   flavor_text  130 adventures  the card-level text is on the overlay of BOTH faces, so the join
 *                                doubled it: Bonecrusher Giant clb/781 was "Not every tale ends
 *                                in glory.\n//\nNot every tale ends in glory."
 *   flavor_text  1 split         Cut // Ribbons sld/367: only the Ribbons half has flavor, and
 *                                Scryfall sends no top-level copy of it
 *   power/tough. 1 flip          Curse of the Fire Penguin unh/73: only the flipped face is a
 *                                creature, and Scryfall sends no top-level stats
 *
 * `loyalty` rides along on the same rule, though no one-image printing carries one today.
 */
const FRONT_FACE_KEYS = new Set(["power", "toughness", "loyalty", "flavor_text"]);

// ─── reading an engine row ───────────────────────────────────────────────────
// `null` is the wire form of "Scryfall omitted this", so every accessor collapses it to undefined
// rather than letting it reach a response.

function str(row: EngineRow, key: string): string | undefined {
	const v = row[key];
	return typeof v === "string" && v !== "" ? v : undefined;
}

/**
 * Like `str`, but an empty string is a VALUE rather than an absence.
 *
 * Scryfall distinguishes the two and this port collapsed them: a basic land's `mana_cost` is `""`
 * on 61,908 of the 540,484 printings in the 2026-08-16 bulk, its `oracle_text` is `""` on 7,266,
 * and `artist` is `""` on 965 — and all three came out of here as `null`. The distinction is safe
 * to draw because the three keys are always PRESENT where they are emitted at all: `mana_cost` is
 * on every one of the 532,040 rows that is not a two-image layout, `oracle_text` on every one of
 * the 528,386 that is not multi-faced, and `artist` on all 540,484. An `undefined` from this
 * accessor is a row that carried no key at all, which only a hand-built one does.
 */
function strPresent(row: EngineRow, key: string): string | undefined {
	const v = row[key];
	return typeof v === "string" ? v : undefined;
}

function num(row: EngineRow, key: string): number | undefined {
	const v = row[key];
	return typeof v === "number" ? v : undefined;
}

function bool(row: EngineRow, key: string): boolean {
	return row[key] === true;
}

function list(row: EngineRow, key: string): unknown[] {
	const v = row[key];
	return Array.isArray(v) ? v : [];
}

/** A list, or undefined when empty — for the keys Scryfall omits rather than sending `[]`. */
function listOrAbsent(row: EngineRow, key: string): unknown[] | undefined {
	const v = list(row, key);
	return v.length > 0 ? v : undefined;
}

// ─── derived values ──────────────────────────────────────────────────────────

/**
 * The CDN URLs for one face.
 *
 * Scryfall's paths are a pure function of the card id: its first two hex digits become directory
 * levels, and `image_updated_at` rides as a cache-buster. Nothing about these is stored.
 *
 * This is also where this port already sources card images (see noscript.ts's buildImageUrl), so
 * the card object and the rendered page agree on the same origin.
 */
export function imageUris(
	scryfallId: string,
	updatedAt?: number,
	face: "front" | "back" = "front",
): Record<string, string> {
	if (!scryfallId) return {};
	const suffix = updatedAt ? `?${updatedAt}` : "";
	const [first, second] = [scryfallId[0], scryfallId[1]];
	const out: Record<string, string> = {};
	// IMAGE_EXTENSION_ENTRIES, not Object.entries(IMAGE_EXTENSIONS): this runs once per card and
	// again per face, so a /cards/search page called it 175+ times and allocated the same twelve
	// pairs every time.
	for (const [size, directory, ext] of IMAGE_EXTENSION_ENTRIES) {
		out[size] = `https://cards.scryfall.io/${directory}/${face}/${first}/${second}/${scryfallId}.${ext}${suffix}`;
	}
	return out;
}

// Characters Scryfall DELETES from a slug rather than hyphenating. Live-derived: "Erayo's
// Essence" slugs to `erayos-essence` (not `erayo-s-essence`), "S.H.I.E.L.D." to `shield`,
// `Henzie "Toolbox" Torre` to `henzie-toolbox-torre`, and the zhs printings of Kongming/Pang Tong
// pin the curly quotes. U+201E („) is NOT deleted — `Henzie „Der Beschaffer" Torre` (de) keeps it.
const SLUG_DELETED = new Set(["'", '"', ",", ".", "/", "“", "”"]);

// Slug bytes served literally; every other byte is UTF-8 percent-encoded, uppercase hex. The
// literal set is exactly what appears un-encoded across the bulk corpus (`!&()+-:;=_`); `?` is the
// one ASCII special observed encoded. Unobserved characters encode, which can never break a URL.
const SLUG_LITERAL = /[A-Za-z0-9!&()+\-:;=_]/;

/**
 * Scryfall's URL slug for a card name.
 *
 * NOT the folklore "non-alphanumerics collapse to hyphens" rule this port first shipped — that rule
 * hyphenates apostrophes (`erayo-s-essence`) and serves raw UTF-8 (`jötun-grunt`) where production
 * Scryfall deletes the apostrophe and percent-encodes the bytes. The real rule, verified against
 * the `scryfall_uri` of all 540,484 printings in the 2026-08-16 all_cards bulk (zero mismatches):
 *
 *   1. lowercase;
 *   2. DELETE `' " , . /` and the curly quotes U+201C/U+201D;
 *   3. each run of ASCII spaces becomes one hyphen — literal hyphens pass through and may stack
 *      (ru "Пламенник - военный разведчик" keeps `---`), and nothing is trimmed ("Humming-" and
 *      "With Great Power . . ." both keep their trailing hyphen);
 *   4. everything else survives verbatim (`:`, `!`, `&`, `、`, `・`, fullwidth punctuation, U+00A0)
 *      and is then UTF-8 percent-encoded per SLUG_LITERAL.
 */
export function slug(name: string): string {
	let cleaned = "";
	for (const ch of name.toLowerCase()) {
		if (SLUG_DELETED.has(ch)) continue;
		cleaned += ch;
	}
	return percentEncodePath(cleaned.replace(/ +/g, "-"));
}

/**
 * UTF-8 percent-encoding per SLUG_LITERAL, shared by the slug and the collector-number segment of
 * `scryfall_uri`, which Scryfall encodes the same way: oarc's `1★` is `/card/oarc/1%E2%98%85/…`
 * and arn's `2†` is `/card/arn/2%E2%80%A0/…` (live, 2026-09-26), where this served raw UTF-8.
 */
function percentEncodePath(text: string): string {
	let out = "";
	for (const byte of new TextEncoder().encode(text)) {
		const ch = String.fromCharCode(byte);
		out += SLUG_LITERAL.test(ch) ? ch : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
	}
	return out;
}

/**
 * The languages Scryfall writes into the scryfall_uri path — its ten print localizations, exactly.
 * The glyph and novelty languages (ph, qya, he, la, grc, ar, sa, dw) get NO path segment: a ph
 * Elesh Norn lives at `/card/one/414/elesh-norn-mother-of-machines`, English form.
 */
const SLUG_LANG_SEGMENTS = new Set(["de", "es", "fr", "it", "ja", "ko", "pt", "ru", "zhs", "zht"]);

/**
 * Languages whose printed name never reaches the slug even when stored: the Phyrexian and Quenya
 * printings carry glyph-font `printed_name`s ("|Ceghm.", U+E0xx runs) and production serves them
 * the plain English slug. Every other non-English language — including he/grc/ar/sa, which lack
 * the path segment — keeps the `printed-(english)` slug form.
 */
const SLUG_PRINTED_IGNORED = new Set(["en", "ph", "qya"]);

/**
 * `scryfall_uri`: `https://scryfall.com/card/{set}/{number}[/{lang}]/{slug}?utm_source=api`.
 *
 * A foreign printing's slug is `slug(printed full name)-(slug(english full name))`, parentheses
 * literal. The printed full name is the top-level `printed_name` or, on a multi-face card, the
 * faces' `printed_name`s joined " // " — ONLY the faces that have one: the es printing of
 * sos/113, whose second face has no printed_name, slugs as
 * `em%C3%A9rita-del-conflicto-(emeritus-of-conflict-lightning-bolt)` (verified live). A foreign
 * printing with no printed name at all falls back to the plain English slug, keeping the language
 * segment (ody/243/zhs → `/zhs/holistic-wisdom`, verified live); one whose printed name slugs to
 * nothing takes the same fallback (live-unpinned — no such printing exists in the corpus).
 */
function scryfallUri(row: EngineRow, name: string, setCode: string, number: string, lang: string): string {
	const segment = SLUG_LANG_SEGMENTS.has(lang) ? `${lang}/` : "";
	let printedFull: string | undefined;
	if (!SLUG_PRINTED_IGNORED.has(lang)) {
		printedFull = str(row, "printed_name");
		if (printedFull === undefined) {
			const parts = (list(row, "card_faces") as EngineRow[])
				.map((face) => face.printed_name)
				.filter((v): v is string => typeof v === "string" && v !== "");
			if (parts.length > 0) printedFull = parts.join(" // ");
		}
	}
	const english = slug(name);
	const printed = printedFull === undefined ? "" : slug(printedFull);
	const path = printed === "" ? english : `${printed}-(${english})`;
	return `https://scryfall.com/card/${setCode}/${percentEncodePath(number)}/${segment}${path}?utm_source=api`;
}

/**
 * Scryfall's `related_uris`, pointing at the destinations directly.
 *
 * Scryfall wraps the TCGplayer entries in `partner.tcgplayer.com/...?u=<encoded real URL>` with its
 * own affiliate code. The destination is the same page, and emitting the wrapper from this host
 * would route another service's affiliate revenue to Scryfall.
 *
 * `gatherer` LEADS the object when the printing has multiverse ids, built from the FIRST id, with
 * `printed=true` for every translated printing and `printed=false` for English — and for the
 * Phyrexian and Quenya glyph printings, which were most of the 54 bulk-corpus exceptions and are a
 * rule: every live `lang:ph` and `lang:qya` printing that links Gatherer says `printed=false`
 * (measured 2026-09-26). The other 32 are GATHERER_UNPRINTED_IDS: nothing on the row predicts them.
 *
 * A `content_warning` printing keeps the gatherer link and nothing else (leg/62, live) — the
 * marketplace links are what the warning withdraws, `purchase_uris` included.
 */
/** Python's `quote_plus`, which encodes a space as `+` where `encodeURIComponent` gives `%20`. */
function quotePlus(value: string): string {
	return encodeURIComponent(value)
		.replace(/%20/g, "+")
		.replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * The translated printings whose Gatherer link says `printed=false` all the same, as inclusive
 * multiverse id ranges. The same list, with its measurements, is in card_object.rs.
 */
const GATHERER_UNPRINTED_IDS: readonly (readonly [number, number])[] = [
	[97052, 97052],
	[97061, 97064],
	[227445, 227445],
	[227476, 227476],
	[485276, 485280],
	[553570, 553579],
	[558107, 558116],
];

/**
 * `edhrec` takes `searchName`, which is the front face's on most multi-face layouts — see
 * JOINED_SEARCH_LAYOUTS. The two tcgplayer searches take the joined name on every layout.
 */
function relatedUris(
	name: string,
	searchName: string,
	multiverseIds: unknown[],
	lang: string,
	contentWarning: boolean,
): Record<string, string> {
	const out: Record<string, string> = {};
	const firstId = multiverseIds[0];
	if (typeof firstId === "number") {
		const unprinted =
			lang === "en" ||
			lang === "ph" ||
			lang === "qya" ||
			GATHERER_UNPRINTED_IDS.some(([first, last]) => firstId >= first && firstId <= last);
		const printed = unprinted ? "false" : "true";
		out.gatherer = `https://gatherer.wizards.com/Pages/Card/Details.aspx?multiverseid=${firstId}&printed=${printed}`;
	}
	if (contentWarning) return out;
	const quoted = quotePlus(name);
	out.tcgplayer_infinite_articles = `https://www.tcgplayer.com/search/articles?productLineName=magic&q=${quoted}`;
	out.tcgplayer_infinite_decks = `https://www.tcgplayer.com/search/decks?productLineName=magic&q=${quoted}`;
	out.edhrec = `https://edhrec.com/route/?cc=${quotePlus(searchName)}`;
	return out;
}

/**
 * Scryfall's `purchase_uris`, rebuilt from the marketplace ids — or, for a key whose id this
 * printing does not have, from a NAME SEARCH on that marketplace. Same affiliate reasoning.
 *
 * All three keys are always present. The fallback is per KEY, not per card: an English printing
 * with TCGplayer and Cardmarket ids but no MTGO id gets two product links and a cardhoarder
 * search (verified live across khm). Every foreign printing takes the search form on all three —
 * marketplace product ids belong to the English printing and never reach an annex row.
 *
 * The search text is `searchName` — the FRONT FACE name (`Invasion of Alara`, not
 * `Invasion of Alara // Awaken the Maelstrom`, which matches no product) on most layouts, and the
 * JOINED name on the three JOINED_SEARCH_LAYOUTS, where Scryfall searches for the whole string
 * (measured: `Snake // Zombie`, `Bind // Liberate`, `Mechtitan // Mechtitan`). This used to cut
 * the front face off here regardless, which spelled `Snake // Zombie` as `Snake`. Note that
 * `related_uris`' tcgplayer_infinite_* links carry the joined name on EVERY layout — verified
 * live — so those two are still deliberately not this string.
 */
function purchaseUris(row: EngineRow, searchName: string): Record<string, string> {
	const tcg = num(row, "tcgplayer_id");
	const cm = num(row, "cardmarket_id");
	const mtgo = num(row, "mtgo_id");
	const q = quotePlus(searchName);
	return {
		tcgplayer: tcg
			? `https://www.tcgplayer.com/product/${tcg}?page=1`
			: `https://www.tcgplayer.com/search/magic/product?productLineName=magic&q=${q}&view=grid`,
		cardmarket: cm
			? `https://www.cardmarket.com/en/Magic/Products?idProduct=${cm}`
			: `https://www.cardmarket.com/en/Magic/Products/Search?searchString=${q}`,
		cardhoarder: mtgo
			? `https://www.cardhoarder.com/cards/${mtgo}`
			: `https://www.cardhoarder.com/cards?data%5Bsearch%5D=${q}`,
	};
}

/** Scryfall's `prices` object: the three price fields plus the three residue variants. */
function prices(row: EngineRow): Record<string, string | null> {
	const fmt = (key: string): string | null => {
		const v = num(row, key);
		return v === undefined ? null : v.toFixed(2);
	};
	return {
		usd: fmt("price_usd"),
		usd_foil: fmt("price_usd_foil"),
		usd_etched: fmt("price_usd_etched"),
		eur: fmt("price_eur"),
		eur_foil: fmt("price_eur_foil"),
		tix: fmt("price_tix"),
	};
}

/**
 * The joined top-level `mana_cost` a one-image multi-face card carries.
 *
 * Scryfall's rule, checked against all 3,654 split/flip/adventure/prepare printings in the
 * 2026-08-16 bulk with zero misses: `" // "` between the faces that HAVE a cost, skipping the ones
 * that do not. Fire // Ice is `"{1}{R} // {1}{U}"`; flipped Erayo, whose back face carries
 * `"mana_cost": ""`, is `"{1}{U}"` and not `"{1}{U} // "`.
 *
 * STILL DERIVED, though `mana_cost_text` now holds this exact string (`joined_face_cost` in the
 * builder, added for `mana:/…/`). Reading the column here would be wrong in the one direction that
 * matters: the column carries the join on EVERY faced layout because Scryfall's search index does,
 * while the card object carries it only on the one-image ones — so a column read would emit
 * `mana_cost` on transform/MDFC/reversible/art-series cards, where Scryfall sends no such key.
 * The two agree wherever the key exists (949 of 949 faced printings with a top-level `mana_cost`
 * in the 2026-08-28 bulk), and the caller's `twoImage` gate is what decides that they are asked.
 */
function joinedManaCost(stored: Record<string, unknown>[]): string {
	return stored
		.map((face) => face.mana_cost)
		.filter((v): v is string => typeof v === "string" && v !== "")
		.join(" // ");
}

/**
 * Whether a face key is emitted: absent stays absent, the same filter upstream applies — a null,
 * an empty string and an empty list are all "Scryfall did not send this face that key" — EXCEPT
 * for `mana_cost` and `oracle_text`, where "" is a value Scryfall does send. Every face of every
 * multi-face printing in the corpus carries both keys (8,620 of 8,620 transform faces, 4,356 of
 * them with an empty cost), so an empty string there is a costless back face, never an omission.
 *
 * `colors` is a face key only where the faces own their own art: every face of every two-image
 * printing carries one, empty included (Agadeem, the Undercrypt is colorless and still sends
 * `"colors": []`), and no face of a split, flip, adventure or prepare printing carries one at all.
 * The engine always writes the key, so both halves of that are decided here.
 */
function faceKeyEmits(key: string, value: unknown, twoImage: boolean): boolean {
	if (key === "colors") return twoImage && value !== null && value !== undefined;
	if (value === null || value === undefined) return false;
	if (value === "" && key !== "mana_cost" && key !== "oracle_text") return false;
	if (Array.isArray(value) && value.length === 0) return false;
	return true;
}

/**
 * The card's faces, with the two keys the engine deliberately does not store re-added, in
 * Scryfall's key order (FACE_KEY_ORDER).
 *
 * `object` is the constant "card_face", and a face's `image_uris` is the card's CDN function with
 * front/back swapped — on the two-image layouts, which are the only ones whose faces have their
 * own picture.
 */
function faces(
	row: EngineRow,
	scryfallId: string,
	twoImage: boolean,
	// Whether each face gets its own `image_uris`: a two-image layout that Scryfall has a scan of.
	faceImages: boolean,
	// The card's `oracle_id` and `cmc`, written on EVERY face — passed only for a reversible
	// printing, which is the one layout whose faces carry them (and whose top-level object omits
	// them). Both faces of all 81 send the card's own values, never a second one. Scryfall puts the
	// id right after `object` and the cmc right after `mana_cost`.
	cardIds?: { oracle_id: string; cmc: number | null },
): Record<string, unknown>[] {
	const stored = list(row, "card_faces") as Record<string, unknown>[];
	return stored.map((face, index) => {
		const built: Record<string, unknown> = { object: "card_face" };
		if (cardIds) built.oracle_id = cardIds.oracle_id;
		for (const key of FACE_KEY_ORDER) {
			const value = face[key];
			if (faceKeyEmits(key, value, twoImage)) built[key] = value;
			if (key === "mana_cost" && cardIds) built.cmc = cardIds.cmc;
		}
		for (const [key, value] of Object.entries(face)) {
			if (!FACE_KEY_ORDER.includes(key) && key !== "object" && faceKeyEmits(key, value, twoImage)) built[key] = value;
		}
		if (faceImages) {
			built.image_uris = imageUris(scryfallId, num(row, "image_updated_at"), index === 0 ? "front" : "back");
		}
		return built;
	});
}

/** `all_parts`, each related card in Scryfall's key order and closed by its derived `uri`. */
function allParts(row: EngineRow, baseUrl: string): Record<string, unknown>[] | undefined {
	const parts = listOrAbsent(row, "all_parts");
	if (parts === undefined) return undefined;
	return parts.map((part) => {
		if (typeof part !== "object" || part === null || Array.isArray(part)) return part as Record<string, unknown>;
		const map = part as Record<string, unknown>;
		const built: Record<string, unknown> = {};
		for (const key of RELATED_KEY_ORDER) if (Object.hasOwn(map, key)) built[key] = map[key];
		if (typeof map.id === "string" && map.id !== "") built.uri = `${baseUrl}/cards/${map.id}`;
		for (const [key, value] of Object.entries(map)) {
			if (!RELATED_KEY_ORDER.includes(key) && key !== "uri") built[key] = value;
		}
		return built;
	});
}

/**
 * Build the Scryfall card object for one engine row, in api.scryfall.com's own key order.
 *
 * BUILDS rather than unwraps a stored copy, which is the whole reason /cards/* can be served at
 * all here: an object assembled from stored fields is answerable from the archive, while one
 * recovered from a `raw_card_blob` would be answerable only from a Postgres this deployment does
 * not have.
 *
 * Three sources, and every one of Scryfall's keys comes from exactly one: the stored fields, the
 * derived keys (every `*_uri` and `image_uris`, pure functions of the id/set/collector
 * number/oracle id), and the compat residue.
 *
 * THE KEY ORDER IS SCRYFALL'S (x27, 2026-09-26) — it used to be upstream #912's dict literal, which
 * put every object this served out of Scryfall's order on the top level, on every face, on every
 * related card and in `legalities` (63 of 63 printings of the x27 differential). Built as ONE
 * insertion sequence, each conditional key at the one position Scryfall gives it; the Rust twin
 * `write_scryfall_card` is held to the same bytes by tests/routes/card-object-parity.test.ts.
 */
export function toScryfallCard(row: EngineRow, baseUrl = "https://api.scryfall.com"): Record<string, unknown> {
	const scryfallId = str(row, "scryfall_id") ?? "";
	const oracleId = str(row, "oracle_id") ?? "";
	const name = str(row, "name") ?? "";
	const setCode = str(row, "set_code") ?? "";
	const number = str(row, "collector_number") ?? "";
	const setId = str(row, "set_id");
	const lang = str(row, "lang") ?? "en";
	const layout = str(row, "layout");
	const imageUpdatedAt = num(row, "image_updated_at");
	const hasFaces = list(row, "card_faces").length > 0;
	// Only ever true for a card that HAS faces: the two-image layouts are all multi-face.
	const twoImage = hasFaces && layout !== undefined && TWO_IMAGE_LAYOUTS.has(layout);
	// A REVERSIBLE printing keeps NOTHING of the card at top level — not even the three keys every
	// other multi-face layout keeps. Measured across the whole 2026-08-16 all_cards bulk: all 81 of
	// them omit `oracle_id`, `cmc` and `type_line`, where a `transform` printing sends all three
	// (verified live on Delver of Secrets // Insectile Aberration). Its FACES carry their own
	// `oracle_id` and `cmc` instead — the card's, on both faces, 0 of 81 disagreeing — which is why
	// omitting the top-level pair loses nothing. Mirrors `REVERSIBLE_LAYOUT` in card_object.rs.
	const reversible = layout === "reversible_card";
	// The name a SEARCH LINK spells: the joined one, except on the layouts whose searches take the
	// front face (see JOINED_SEARCH_LAYOUTS). `related_uris.edhrec` and every `purchase_uris`
	// fallback take THIS string; the two `tcgplayer_infinite_*` links take the joined `name`.
	const searchName =
		hasFaces && !(layout !== undefined && JOINED_SEARCH_LAYOUTS.has(layout)) ? (name.split(" // ")[0] as string) : name;
	// Scryfall's `content_warning`, verbatim from the residue; `true` withdraws every marketplace
	// link (see relatedUris).
	const contentWarning = row.content_warning === true;
	// A residue value, verbatim, when the row carries one (core_api.rs's PRINTING_EXTRA_KEYS).
	const extra = (key: string): unknown => (row[key] === null || row[key] === undefined ? undefined : row[key]);
	const isTags = list(row, "card_is_tags") as string[];
	// A key the faces own — `watermark` on EVERY faced layout, the FACE_OWNED_KEYS on the two-image
	// ones — never gets a top-level copy.
	const topLevel = (key: string): boolean =>
		!(twoImage && FACE_OWNED_KEYS.has(key)) && !(hasFaces && FACED_OWNED_KEYS.has(key));
	// The value a top-level key carries: the front face's for FRONT_FACE_KEYS on a one-image faced
	// card, the row's otherwise.
	const front = hasFaces && !twoImage ? list(row, "card_faces")[0] : undefined;
	const cardValue = (key: string): string | undefined =>
		FRONT_FACE_KEYS.has(key) && typeof front === "object" && front !== null
			? str(front as EngineRow, key)
			: str(row, key);
	const card: Record<string, unknown> = { object: "card", id: scryfallId };
	const set = (key: string, value: unknown): void => {
		if (value !== undefined) card[key] = value;
	};

	if (!reversible) card.oracle_id = oracleId;
	card.multiverse_ids = list(row, "multiverse_ids");
	set("resource_id", extra("resource_id"));
	// The marketplace and client ids, where Scryfall puts them: straight after the multiverse ids.
	for (const key of ["mtgo_id", "mtgo_foil_id", "arena_id", "tcgplayer_id", "tcgplayer_etched_id", "cardmarket_id"]) {
		set(key, num(row, key));
	}
	card.name = name;
	// Between `name` and `lang`, and PRESENT only when the printing carries one: `printed_name`
	// (verified on grn/212/pt and khm/1/ja), then Scryfall's `flavor_name` — the alternate name a
	// printing is SOLD under — "immediately before `lang`" on all 669 top-level occurrences in the
	// 2026-08-16 all_cards bulk (prm/80925, sld/2236/ja). The FACE-level variant rides `card_faces`.
	set("printed_name", str(row, "printed_name"));
	set("flavor_name", str(row, "flavor_name"));
	card.lang = lang;
	card.released_at = str(row, "released_at") ?? null;
	card.uri = `${baseUrl}/cards/${scryfallId}`;
	card.scryfall_uri = scryfallUri(row, name, setCode, number, lang);
	card.layout = layout ?? null;
	card.highres_image = bool(row, "highres_image");
	card.image_status = str(row, "image_status") ?? null;
	if (imageUpdatedAt) card.image_updated_at = iso8601Utc(imageUpdatedAt);
	// A multi-face card carries its faces and NOT the top-level ORACLE TEXT they replace; a
	// single-faced one carries the text and no `card_faces`. `mana_cost` and `image_uris` are the
	// two the multi-face branch keeps, on the one-image layouts only: one piece of cardboard has one
	// picture and one printed cost, so Scryfall sends both at top level for split/flip/adventure/
	// prepare — and neither for transform/modal_dfc, where each face has its own.
	const scanned = str(row, "image_status") !== "missing";
	if (!twoImage) card.image_uris = scanned ? imageUris(scryfallId, imageUpdatedAt) : missingImageUris();
	if (!hasFaces) {
		// An empty string is a VALUE — every basic land carries `"mana_cost": ""` — so it reads
		// through `strPresent` rather than the empty-is-absent `str`.
		card.mana_cost = strPresent(row, "mana_cost") ?? null;
	} else if (!twoImage) {
		card.mana_cost = joinedManaCost(list(row, "card_faces") as Record<string, unknown>[]);
	}
	if (!reversible) {
		card.cmc = num(row, "cmc") ?? null;
		card.type_line = str(row, "type_line") ?? null;
	}
	// Directly after the oracle `type_line` it translates, per the live objects.
	set("printed_type_line", str(row, "printed_type_line"));
	if (!hasFaces) {
		// `""` is a value here too: 7,266 printings carry `"oracle_text": ""`.
		card.oracle_text = strPresent(row, "oracle_text") ?? null;
		// Directly after the `oracle_text` it translates — single-face only, like the text it
		// shadows; a multi-face printing's printed text rides its face objects.
		set("printed_text", str(row, "printed_text"));
	}
	// The creature and planeswalker stats. STRINGS, because "X" and "1+*" are real printed values —
	// the `planeswalker_loyalty` column that answers `loy:` is the integer parse and cannot
	// round-trip either.
	for (const key of ["power", "toughness", "loyalty"]) if (topLevel(key)) set(key, cardValue(key));
	// Vanguard's two starting-total deltas: `oracle_text -> life_modifier -> hand_modifier ->
	// colors` on the live `Akroma, Angel of Wrath Avatar` (61b07ae0). All 119 printings that carry
	// them are `vanguard` and carry BOTH.
	set("life_modifier", str(row, "life_modifier"));
	set("hand_modifier", str(row, "hand_modifier"));
	// `colors` is one of the values a two-image layout keeps on its faces alone (see
	// TWO_IMAGE_LAYOUTS); `color_identity` is the card's and stays at top level on every layout.
	if (!twoImage) card.colors = list(row, "colors");
	// The printed colour dot on a card whose mana cost cannot state its colours (a meld result, a
	// coloured back) — a face's on a two-image layout.
	if (topLevel("color_indicator")) set("color_indicator", listOrAbsent(row, "color_indicator"));
	card.color_identity = list(row, "color_identity");
	card.keywords = list(row, "card_keywords");
	// The mana a card can make (the `produces:` filter reads the same byte); on a modal DFC the
	// union over the faces, which is what the store holds.
	set("produced_mana", listOrAbsent(row, "produced_mana"));
	if (hasFaces) {
		card.card_faces = faces(
			row,
			scryfallId,
			twoImage,
			// A two-image printing Scryfall has no scan of carries NO face images: all 162
			// `image_status: "missing"` two-image printings of the 2026-05-31 default_cards bulk (every
			// one an art-series card, astx/66s, amh2/65s — both re-checked live 2026-09-26) omit
			// `image_uris` on every face, and no other two-image printing omits them anywhere. The
			// one-image and single-faced "missing" printings (22 there) still send a top-level set.
			twoImage && scanned,
			reversible ? { oracle_id: oracleId, cmc: num(row, "cmc") ?? null } : undefined,
		);
	}
	set("all_parts", allParts(row, baseUrl));
	const legalities = row.legalities;
	if (legalities !== null && legalities !== undefined) {
		card.legalities =
			typeof legalities === "object" && !Array.isArray(legalities)
				? orderedObject(legalities as Record<string, unknown>, LEGALITY_ORDER)
				: legalities;
	}
	card.games = list(row, "games");
	// `reserved` and `game_changer` are tags rather than columns: both are properties of the card,
	// and the engine stores them in the same is-tag set everything else uses.
	card.reserved = isTags.includes("reserved");
	card.game_changer = isTags.includes("gamechanger");
	set("game_changer_category", extra("game_changer_category"));
	// Deprecated by `finishes`, and still on every object api.scryfall.com serves.
	card.foil = bool(row, "foil");
	card.nonfoil = bool(row, "nonfoil");
	card.finishes = list(row, "finishes");
	card.oversized = bool(row, "oversized");
	card.promo = bool(row, "promo");
	card.reprint = bool(row, "reprint");
	card.variation = bool(row, "variation");
	set("variation_of", extra("variation_of"));
	card.set_id = setId ?? null;
	card.set = setCode;
	card.set_name = str(row, "set_name") ?? null;
	card.set_type = str(row, "set_type") ?? null;
	card.set_uri = setId ? `${baseUrl}/sets/${setId}` : null;
	card.set_search_uri = `${baseUrl}/cards/search?order=set&q=e%3A${setCode}&unique=prints`;
	card.scryfall_set_uri = `https://scryfall.com/sets/${setCode}?utm_source=api`;
	card.rulings_uri = `${baseUrl}/cards/${scryfallId}/rulings`;
	card.prints_search_uri = `${baseUrl}/cards/search?order=released&q=oracleid%3A${oracleId}&unique=prints`;
	card.collector_number = number;
	card.digital = bool(row, "digital");
	card.rarity = str(row, "rarity") ?? null;
	for (const key of ["watermark", "flavor_text"]) if (topLevel(key)) set(key, cardValue(key));
	set("attraction_lights", extra("attraction_lights"));
	// No shared card back on a two-image layout, and no card-level illustration: both belong to a
	// face there, and Scryfall omits the top-level keys entirely. Elsewhere the back is the
	// residue's when it names one (planes, schemes, vanguards, the oversized and memorabilia sets,
	// attractions) and Scryfall's shared back otherwise.
	if (!twoImage) card.card_back_id = str(row, "card_back_id") ?? CARD_BACK_ID;
	card.artist = strPresent(row, "artist") ?? null;
	if (Array.isArray(row.artist_ids)) card.artist_ids = row.artist_ids;
	// OMITTED, never null, when the printing has none: 731 printings of the 2026-05-31
	// default_cards bulk carry no `illustration_id` key at all (unscanned playtest and token cards,
	// unk/CAa, punk/PLA025, split and adventure halves of unk/) and not one sends it as null.
	if (!twoImage) set("illustration_id", str(row, "illustration_id"));
	card.border_color = str(row, "border_color") ?? null;
	set("frame", str(row, "frame"));
	set("frame_effects", listOrAbsent(row, "frame_effects"));
	set("security_stamp", str(row, "security_stamp"));
	card.full_art = bool(row, "full_art");
	card.textless = bool(row, "textless");
	card.booster = bool(row, "booster");
	card.story_spotlight = bool(row, "story_spotlight");
	set("promo_types", listOrAbsent(row, "promo_types"));
	set("edhrec_rank", num(row, "edhrec_rank"));
	set("penny_rank", num(row, "penny_rank"));
	const preview = extra("preview");
	if (preview !== undefined) {
		card.preview =
			typeof preview === "object" && !Array.isArray(preview)
				? orderedObject(preview as Record<string, unknown>, PREVIEW_KEY_ORDER)
				: preview;
	}
	set("content_warning", extra("content_warning"));
	card.prices = prices(row);
	card.related_uris = relatedUris(name, searchName, list(row, "multiverse_ids"), lang, contentWarning);
	// A printing NO MARKETPLACE SELLS omits the key rather than carrying three dead links.
	// The rule is the marketplaces, not `digital` — measured 2026-08-16:
	//
	//   prm/80925   games ["mtgo"]   digital true    purchase_uris PRESENT  (cardhoarder)
	//   ymid/59     games ["arena"]  digital true    purchase_uris ABSENT
	//   khm/A-198   games ["arena"]  digital true    purchase_uris ABSENT
	//   msc/806     games paper,…    digital false   purchase_uris PRESENT
	//
	// so it is "paper or mtgo" — tcgplayer and cardmarket sell cardboard, cardhoarder sells
	// MTGO, and nothing sells Arena. ABSENT `games` emits: the omission is a positive statement
	// ("this printing is sold nowhere"), and a row that never carried the column has made no such
	// statement. A `content_warning` printing is sold nowhere either, as far as Scryfall's links go.
	if (!contentWarning && soldSomewhere(row)) card.purchase_uris = purchaseUris(row, searchName);

	return card;
}

// ─── envelopes ───────────────────────────────────────────────────────────────

export interface ScryfallError extends Record<string, unknown> {
	object: "error";
	code: string;
	status: number;
	details: string;
	warnings?: string[] | null;
}

/**
 * Scryfall's error object.
 *
 * `warnings` sits BEFORE `details`, which is Scryfall's own key order — measured on every error
 * body that carries one (`/cards/search?q=f:notaformat` and `/cards/search` with no `q` at all,
 * 2026-08-16): `{object, code, status, warnings, details}`. This used to append it last, so a
 * client comparing bodies byte for byte saw a different document for the same answer.
 *
 * `null` and `undefined` are DIFFERENT arguments. Scryfall writes `"warnings": null` on a
 * `bad_request` from `/cards/search` even when nothing was warned about, and writes no key at all
 * on a `not_found`, a `validation_error`, or `/cards/named`'s missing-parameter 400 — so the
 * caller says which shape it means rather than having it inferred from emptiness.
 */
export function errorObject(code: string, status: number, details: string, warnings?: string[] | null): ScryfallError {
	const error: Record<string, unknown> = { object: "error", code, status };
	if (warnings !== undefined) error.warnings = warnings !== null && warnings.length > 0 ? warnings : null;
	error.details = details;
	return error as ScryfallError;
}

export function notFoundError(details: string): ScryfallError {
	return errorObject("not_found", 404, details);
}

export function badRequestError(details: string, warnings?: string[] | null): ScryfallError {
	return errorObject("bad_request", 400, details, warnings);
}

export interface CardListOptions {
	totalCards?: number;
	hasMore?: boolean;
	nextPage?: string;
	notFound?: unknown[];
	warnings?: string[];
}

/**
 * The one definition of a List's key order, for both envelopes Scryfall answers with.
 *
 * `has_more` is written IFF the caller supplies one. That is the ONLY difference between the two,
 * and it is a difference in the key set rather than in the value — see `collectionList`. Every
 * other key keeps its position here so the two envelopes cannot drift apart.
 */
function listObject(cards: unknown[], opts: CardListOptions): Record<string, unknown> {
	const result: Record<string, unknown> = { object: "list" };
	if (opts.totalCards !== undefined) result.total_cards = opts.totalCards;
	if (opts.notFound !== undefined) result.not_found = opts.notFound;
	if (opts.hasMore !== undefined) result.has_more = opts.hasMore;
	if (opts.nextPage !== undefined) result.next_page = opts.nextPage;
	if (opts.warnings && opts.warnings.length > 0) result.warnings = opts.warnings;
	result.data = cards;
	return result;
}

/**
 * Scryfall's paginated List object.
 *
 * Key order follows Scryfall's own so a byte-comparing client sees the same document. `has_more`
 * is always present — a paginated list says whether there is more even when there is not.
 */
export function cardList(cards: unknown[], opts: CardListOptions = {}): Record<string, unknown> {
	return listObject(cards, { ...opts, hasMore: opts.hasMore ?? false });
}

/**
 * The List `POST /cards/collection` answers with: `{object, not_found, data}` and NO `has_more`.
 *
 * Measured against api.scryfall.com on 2026-08-16 — every collection response's key set is exactly
 * those three, whether or not anything was found. It is the one List Scryfall does not paginate:
 * the request carries at most 75 identifiers and the answer carries all of them, so there is no
 * further page for a `has_more` to describe.
 *
 * A separate entry point rather than a `hasMore: undefined` at the call site, because omitting a
 * key is the kind of thing an options bag hides: `cardList(found, { notFound })` used to read as
 * correct and quietly emitted `has_more: false`. Both build the same object through `listObject`,
 * so the key ORDER still has exactly one definition.
 */
export function collectionList(cards: unknown[], notFound: unknown[]): Record<string, unknown> {
	return listObject(cards, { notFound });
}

/**
 * Scryfall's Catalog object.
 *
 * `uri` is present IFF the caller passes one, and the two callers genuinely differ — measured
 * against api.scryfall.com on 2026-08-12: `/catalog/battle-types` answers
 * `{"object":"catalog","uri":"…","total_values":1,"data":["Siege"]}` while `/cards/autocomplete`
 * answers the same object with no `uri` at all. Upstream's `catalog_object` takes no uri, so its
 * `/catalog/*` responses are missing the key; reported against #922.
 *
 * The uri points at api.scryfall.com rather than at this host, which is the rule the card objects
 * already follow: a self-referencing URI is part of the payload, not pagination.
 */
export function catalogObject(values: string[], uri?: string): Record<string, unknown> {
	const result: Record<string, unknown> = { object: "catalog" };
	if (uri !== undefined) result.uri = uri;
	result.total_values = values.length;
	result.data = values;
	return result;
}

/**
 * The absolute `next_page` URL for a search result.
 *
 * Scryfall spells every EFFECTIVE parameter into `next_page` rather than echoing only what the
 * client sent, and clients follow the URL verbatim, so the query string is rebuilt from the
 * resolved values.
 *
 * Scryfall leaves `~` bare and escapes `*`, the two characters the form encoding has the other way
 * round (measured 2026-12-27 on every ASCII mark). `%7E` can only be an encoded `~`: a typed one is
 * `%257E`.
 */
export function buildPageUrl(baseUrl: string, params: Record<string, string>, page: number): string {
	const pairs: [string, string][] = [...Object.entries(params), ["page", String(page)]];
	pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
	const query = new URLSearchParams(pairs);
	return `${baseUrl}?${query.toString().replaceAll("%7E", "~").replaceAll("*", "%2A")}`;
}

/**
 * `next_page` with `include_multilingual` set to what the query RESOLVED to.
 *
 * Scryfall echoes the effective value, not the one the client sent: a `lang:` leaf in `q` widens
 * the query on its own and its `next_page` then says `include_multilingual=true` even though the
 * request carried no such parameter (measured 2026-08-16 on `e:khm lang:ja unique=cards`).
 *
 * The route cannot decide this for itself. Whether a query widens is settled inside the engine at
 * filter-compile time — `include_multilingual` OR a `card_lang` leaf in the BOUND filter — and
 * re-implementing that detection in TypeScript is exactly the drift the one-implementation rule
 * exists to prevent. So the engine reports what it did (`QueryOutput::widened`, on the search
 * envelope's header line) and this rewrites the one parameter.
 *
 * A targeted replacement rather than a rebuild: the URL was already built with every other
 * resolved value, and `buildPageUrl` sorts its parameters, so re-deriving it here would mean
 * carrying the whole parameter set across the engine boundary to change one flag.
 */
export function withResolvedMultilingual(url: string | undefined, widened: boolean): string | undefined {
	if (url === undefined || !widened) return url;
	return url.replace("include_multilingual=false", "include_multilingual=true");
}

// ─── format=text and format=image ────────────────────────────────────────────

/**
 * The image URL for a card at a given size and face, or undefined when it has none.
 *
 * A two-image layout has no `image_uris` of its own: its pictures are on its faces, so the front is
 * face 0's map. Reading only the card answered 404 for every such card unless `face=back` was sent.
 *
 * An UNRECOGNIZED `version` falls back to the default size rather than missing, and an unrecognized
 * `face` to the front (`version=bogus` and `face=sideways`, measured 2026-08-16 and 2026-12-27).
 *
 * Undefined is a card that carries no image map at all: a printing Scryfall has not scanned.
 */
export function imageUri(card: Record<string, unknown>, version: string, face: string): string | undefined {
	const faces = (card.card_faces as Record<string, unknown>[] | undefined) ?? [];
	const uris = (card.image_uris ?? faces[face === "back" ? 1 : 0]?.image_uris ?? {}) as Record<string, string>;
	// OWN properties only: the map is a plain object, and indexing it walks Object.prototype —
	// `version=constructor` redirected to `function Object() { [native code] }`, cached 48h. The
	// same trap resolveAction documents for route names.
	const own = Object.hasOwn(uris, version) ? uris[version] : undefined;
	return own ?? (Object.hasOwn(uris, DEFAULT_IMAGE_VERSION) ? uris[DEFAULT_IMAGE_VERSION] : undefined);
}

/** One card face in Scryfall's plain-text format. */
function renderFace(face: Record<string, unknown>): string {
	const name = (face.name as string | undefined) ?? "";
	const manaCost = face.mana_cost as string | undefined;
	const lines = [manaCost ? `${name} ${manaCost}` : name];
	if (face.type_line) lines.push(face.type_line as string);
	if (face.oracle_text) lines.push(face.oracle_text as string);
	if (face.power !== undefined && face.toughness !== undefined) {
		lines.push(`${face.power}/${face.toughness}`);
	} else if (face.loyalty !== undefined) {
		lines.push(`Loyalty: ${face.loyalty}`);
	} else if (face.defense !== undefined) {
		lines.push(`Defense: ${face.defense}`);
	}
	return lines.join("\n");
}

/** A card in Scryfall's `format=text` layout; multi-face cards render every face. */
export function cardToText(card: Record<string, unknown>): string {
	const list_ = (card.card_faces as Record<string, unknown>[] | undefined) ?? [];
	if (list_.length > 0) return list_.map(renderFace).join("\n\n");
	return renderFace(card);
}
