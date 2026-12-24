// A gathered `/cards/search?format=csv` page: narrow rows across the partitions, card objects for
// the rows the page kept.
//
// A CSV row reads a dozen keys of the card object, and the gather used to have every partition
// build the whole object for every row it offered — ~4.8KB each, most of them losing the merge —
// for the coordinator to parse and discard. Here the partitions answer in the `"rows"` shape with
// CSV_ROW_FIELDS alone, and the coordinator runs the engine's own card writer over the survivors.
//
// THE WRITER IS THE ENGINE'S, NOT `toScryfallCard`. Every cell then comes out of the code that wrote
// it before: `toFixed(2)` and Rust's `{:.2}` round an exact half cent differently (0.125 is "0.13"
// and "0.12"), and the CSV prints what the writer rounded.
//
// THE ROW'S NUMBERS ARE PARSED ONCE MORE on the way, by serde_json without `float_roundtrip`, which can
// move a double of 16 or 17 digits by its last place. No CSV number has that many: a mana value is
// whole or a half, and a price is stored as whole cents. An f32 mana value like 3.9 would not survive
// it, and would need that feature (and a new blob) first; csv-page.test.ts pins the values that do.
//
// NOTHING NEW CROSSES THE WIRE. `"rows"` is the oldest shape the sibling protocol has, so a sibling
// on the previous build answers this gather as one on this build does, and a coordinator on the
// previous build still asks for `"cards"`. The pinned path (`"cards"` to one partition) is untouched.

import { encodeUtf8 } from "./bytes";
import { type GatherShaping, ROWS_GATHER } from "./gather";

/**
 * Every engine field the card writer reads on the way to a key `cardsToCsv` reads (csv.ts). Three are
 * there for a derived cell rather than one of their own: `layout` and `image_status` decide which
 * faces carry images (and whether the card has a top-level cost), and `printed_name` is in a foreign
 * printing's `scryfall_uri`. tests/engine/csv-page.test.ts holds the list to exactly this, both ways.
 */
export const CSV_ROW_FIELDS: readonly string[] = [
	"name",
	"scryfall_id",
	"layout",
	"mana_cost",
	"cmc",
	"type_line",
	"printed_name",
	"set_code",
	"collector_number",
	"rarity",
	"artist",
	"price_usd",
	"price_eur",
	"price_tix",
	"lang",
	"image_status",
	"mtgo_id",
	"image_updated_at",
	"price_usd_foil",
	"multiverse_ids",
	"card_faces",
];

/** The shaping a CSV page gathers in: plain rows, a pre-shaping sibling's included. */
export function csvGather(baseUrl: string): GatherShaping {
	return { ...ROWS_GATHER, baseUrl };
}

/** The page's rows as a JSON array of card objects, each written by `writeCard` (store.ts cardWriterFor). */
export function csvCardBytes(
	slots: readonly Uint8Array[],
	baseUrl: string,
	writeCard: (rowJson: string, baseUrl: string) => string,
): Uint8Array {
	const decoder = new TextDecoder();
	return encodeUtf8(`[${slots.map((slot) => writeCard(decoder.decode(slot), baseUrl)).join(",")}]`);
}
