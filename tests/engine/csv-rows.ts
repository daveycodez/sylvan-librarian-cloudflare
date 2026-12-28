// Engine rows whose CSV cells are easy to get wrong, for csv-page.test.ts and rendezvous.test.ts.
// Every row carries fields the CSV never reads as well, so a projection has something to drop.

export type Row = Record<string, unknown>;

let serial = 0;
function row(over: Row): Row {
	const n = (++serial).toString(16).padStart(2, "0");
	return {
		name: `Card ${n}`,
		scryfall_id: `${n}000000-0000-4000-8000-0000000000${n}`,
		oracle_id: `${n}111111-0000-4000-8000-0000000000${n}`,
		layout: "normal",
		mana_cost: "{1}{G}",
		cmc: 2,
		type_line: "Creature — Elf",
		oracle_text: 'Text, with "quotes"\nand lines.',
		printed_name: null,
		flavor_name: "A flavor name the CSV never shows",
		set_code: "tst",
		set_name: "Test, Set",
		set_id: "22222222-0000-4000-8000-000000000000",
		collector_number: String(serial),
		rarity: "common",
		artist: "An Artist",
		released_at: "2026-01-02",
		legalities: { standard: "legal", modern: "banned" },
		price_usd: 1.25,
		price_usd_foil: null,
		price_usd_etched: 9.99,
		price_eur: 0.1,
		price_eur_foil: 8.88,
		price_tix: 0.02,
		lang: "en",
		image_status: "highres_scan",
		image_updated_at: 1_700_000_000 + serial,
		mtgo_id: 1000 + serial,
		arena_id: 7,
		multiverse_ids: [5000 + serial, 1],
		card_is_tags: ["reserved"],
		games: ["paper"],
		content_warning: true,
		card_faces: null,
		...over,
	};
}

const face = (name: string, mana_cost: string, over: Row = {}): Row => ({
	name,
	mana_cost,
	type_line: "Creature — Elf",
	oracle_text: "Face text",
	artist: "Face Artist",
	colors: ["G"],
	...over,
});

export const CSV_TEST_ROWS: Row[] = [
	row({}),
	// Quoting: a comma, quotes, a newline, non-ASCII.
	row({ name: 'Henzie "Toolbox" Torre', artist: "Edward P. Beard, Jr." }),
	row({ name: "Line\nBreak\r\nCard", artist: "Volkan Baǵa" }),
	// "" is a value and null is an absence: a basic land's cost against a card with none.
	row({ name: "Forest", mana_cost: "", cmc: 0, type_line: "Basic Land — Forest", artist: "" }),
	row({ mana_cost: null, artist: null, rarity: null, cmc: null, type_line: null }),
	// Prices: none at all, zero, whole, and the exact half cents Rust and toFixed round apart.
	row({ price_usd: null, price_eur: null, price_tix: null }),
	row({ price_usd: 0, price_usd_foil: 60, price_eur: 1234.5, price_tix: 0.005 }),
	row({ price_usd: 0.125, price_usd_foil: 0.375, price_eur: 0.625, price_tix: 1.125 }),
	// Ids and images: none, and a printing whose image was never dated.
	row({ mtgo_id: null, multiverse_ids: [] }),
	row({ multiverse_ids: null, image_updated_at: null }),
	row({ image_updated_at: 0, cmc: 0.5 }),
	row({ rarity: "bonus", collector_number: "12★", set_code: "pwar" }),
	row({ rarity: "special", collector_number: "A-7†" }),
	// Two images: no top-level cost or picture, and the CSV takes the front face's.
	row({
		name: "Delver of Secrets // Insectile Aberration",
		layout: "transform",
		mana_cost: "{U}",
		card_faces: [face("Delver of Secrets", "{U}"), face("Insectile Aberration", "")],
	}),
	row({
		name: "Barkchannel Pathway // Tidechannel Pathway",
		layout: "modal_dfc",
		mana_cost: "",
		card_faces: [face("Barkchannel Pathway", ""), face("Tidechannel Pathway", "")],
	}),
	// No scan: a two-image printing then has no face images either. The cell is Scryfall's placeholder.
	row({
		name: "Art // Art",
		layout: "art_series",
		image_status: "missing",
		card_faces: [face("Art", ""), face("Art", "")],
	}),
	// No scan of a one-image printing: the same placeholder, though the card has an image map.
	row({ name: "Unscanned", image_status: "missing" }),
	// A reversible card carries neither cmc nor type_line at top level.
	row({
		name: "Temple Garden // Temple Garden",
		layout: "reversible_card",
		card_faces: [face("Temple Garden", "", { layout: "normal" }), face("Temple Garden", "", { layout: "normal" })],
	}),
	// One image, several faces: a joined top-level cost.
	row({ name: "Fire // Ice", layout: "split", card_faces: [face("Fire", "{1}{R}"), face("Ice", "{1}{U}")] }),
	row({ name: "Erayo // Essence", layout: "flip", card_faces: [face("Erayo", "{1}{U}"), face("Essence", "")] }),
	row({ name: "Giant // Stomp", layout: "adventure", card_faces: [face("Giant", "{2}{R}"), face("Stomp", "{1}{R}")] }),
	// Foreign printings: the slug takes the printed name, off the card or off the faces that have one.
	row({ name: "Unmoored Ego", lang: "pt", printed_name: "Ego à Deriva" }),
	row({ name: "Goblin King", lang: "ja", printed_name: "ゴブリンの王" }),
	row({ name: "Holistic Wisdom", lang: "zhs" }),
	row({ name: "Elesh Norn", lang: "ph", printed_name: "|Ceghm." }),
	row({
		name: "Emeritus of Conflict // Lightning Bolt",
		lang: "es",
		layout: "prepare",
		card_faces: [
			face("Emeritus of Conflict", "{3}{R}", { printed_name: "Emérita del conflicto" }),
			face("Lightning Bolt", "{R}"),
		],
	}),
];

/** A row as a partition sends it when asked for `fields`: those keys alone, sorted, as JSON. */
export function projectRow(row: Row, fields: readonly string[]): string {
	return JSON.stringify(Object.fromEntries([...new Set(fields)].sort().map((f) => [f, row[f] ?? null])));
}
