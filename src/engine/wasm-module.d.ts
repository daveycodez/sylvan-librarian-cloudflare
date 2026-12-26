// Interface of the wasm-bindgen module produced by engine/wasm (wasm-pack,
// bundler target; committed at engine/wasm/pkg, aliased in wrangler config).
// Mirrors engine/wasm/pkg/sylvan_engine_wasm.d.ts — keep in lockstep.
declare module "sylvan-engine-wasm" {
	/** Instantiate the DEFAULT engine instance on first use. Provided by the
	 * Workers shim (src/engine/wasm-shim.ts), not by wasm-bindgen: instantiation
	 * is lazy so request isolates, which never query, never pay for it. */
	export function ensureEngine(): void;
	/** Wasm linear memory reserved by the default instance, in bytes — a
	 * high-water mark, since it never shrinks. Provided by the Workers shim. */
	export function linearMemoryBytes(): number;
	/** Every engine instance this isolate holds, by label, with its linear memory in bytes —
	 * the co-location gauge the store loader logs. Provided by the Workers shim. */
	export function residentEngines(): { label: string; bytes: number }[];
	/**
	 * One wasm engine instance per Durable Object label (Workers shim). The Rust
	 * engine's store is module-global per INSTANCE, and colocated partition
	 * objects share this module, so each label binds its own instance; every
	 * handle method re-binds before crossing into wasm. See wasm-shim.ts for the
	 * instantiation-cost accounting.
	 */
	export function engineFor(label: string): EngineHandle;
	export interface EngineHandle {
		begin_store_load(totalLen: number): void;
		store_load_chunk(chunk: Uint8Array): void;
		finish_store_load(): void;
		/** A load whose bytes arrive as concatenated gzip members, inflated inside wasm. */
		begin_store_load_gzip(totalLen: number): void;
		store_load_gzip_chunk(chunk: Uint8Array): void;
		finish_store_load_gzip(): void;
		/** A load whose bytes are the Durable Object's cached LZ4 frames (backlog r3). */
		begin_store_load_lz4(totalLen: number): void;
		store_load_lz4_chunk(chunk: Uint8Array): void;
		finish_store_load_lz4(): void;
		/** Frame `index` of the ACTIVE store's LZ4 encoding; empty past the last one. */
		store_lz4_frame(index: number): Uint8Array;
		/** A phase-1 key packet as one LZ4 frame, or empty when it should go raw (reply-lz4.ts). */
		reply_lz4_encode(packet: Uint8Array): Uint8Array;
		/** The packet such a frame holds; throws on anything the encoder could not have written. */
		reply_lz4_decode(frame: Uint8Array): Uint8Array;
		unload_store(): void;
		reserve_store_buffer(totalLen: number): boolean;
		store_loaded(): boolean;
		query(filterTreeJson: string, optsJson: string): string;
		query_rows(filterTreeJson: string, optsJson: string): Uint8Array;
		query_keys(
			filterTreeJson: string,
			optsJson: string,
			inlineRows: number,
			shape: string,
			baseUrl: string,
		): Uint8Array;
		query_key_ranks(filterTreeJson: string, optsJson: string, from: number, to: number, samples: number): Uint8Array;
		fetch_rows(vpids: Uint32Array, fieldsJson: string, shape: string, baseUrl: string): Uint8Array;
		sort_key_version(): number;
		fuzzy_candidates(name: string, setCode: string, floor: number, k: number): Uint8Array;
		scryfall_search(filterTreeJson: string, optsJson: string, baseUrl: string): Uint8Array;
		query_widens(filterTreeJson: string, optsJson: string): boolean;
		scryfall_card_from_row(rowJson: string, baseUrl: string): string;
		catalog(): string;
		random_search(n: number, seed: bigint, filterTreeJson: string, fieldsJson: string): string;
		/** random_search's draw as a row packet in `shape` ("rows" | "columns"), JavaScript-spelled. */
		random_search_shaped(
			n: number,
			seed: bigint,
			filterTreeJson: string,
			fieldsJson: string,
			shape: string,
		): Uint8Array;
		/** `total: u32 LE` + a row packet of the page in `shape` ("rows" | "columns"), JavaScript-spelled. */
		query_shaped(filterTreeJson: string, optsJson: string, shape: string): Uint8Array;
		size(): number;
		card_by_scryfall_id(scryfallId: string, fieldsJson: string): string;
		cards_by_scryfall_ids(idsJson: string, fieldsJson: string): string;
		printings_of_oracle_id(oracleId: string, fieldsJson: string): string;
		card_by_external_id(namespace: string, externalId: bigint, fieldsJson: string): string;
		fuzzy_card_by_name(
			name: string,
			setCode: string,
			floor: number,
			lead: number,
			weakBelow: number,
			fieldsJson: string,
		): string;
		autocomplete(prefix: string, limit: number, includeExtras: boolean): string;
		load_names(gz: Uint8Array): number;
		names_autocomplete(prefix: string, limit: number, includeExtras: boolean): string;
		names_heap_bytes(): number;
		store_autocomplete_names(): string;
		names_format(): number;
		names_search_partitions(filterTreeJson: string, multilingual: boolean): string;
		names_fuzzy_plan(folded: string, wordsJson: string, floor: number, lead: number, weakBelow: number): string;
		store_name_records_tsv(): Uint8Array;
		load_printed_names(gz: Uint8Array): number;
		printed_names_heap_bytes(): number;
		printed_names_partitions(wordsJson: string): string;
		store_printed_records_tsv(): Uint8Array;
		exact_card_by_name(folded: string, setCode: string, fieldsJson: string): string;
		exact_name_rank(folded: string, setCode: string): string;
		exact_name_probe(folded: string, setCode: string, fieldsJson: string): string;
		collection_cards_by_names(identifiersJson: string, fieldsJson: string): string;
		collection_name_ranks(identifiersJson: string): string;
		collection_batch(requestJson: string, fieldsJson: string, baseUrl: string): Uint8Array;
		card_by_illustration_id(illustrationId: string, fieldsJson: string): string;
		cards_containing_all_words(wordsJson: string, setCode: string, limit: number, fieldsJson: string): string;
		named_fuzzy_bundle(
			folded: string,
			setCode: string,
			floor: number,
			lead: number,
			weakBelow: number,
			k: number,
			wordsJson: string,
			limit: number,
			fieldsJson: string,
		): Uint8Array;
		linearMemoryBytes(): number;
		/** Bumped each time this label's instance is dropped after a trap. */
		instanceGeneration(): number;
	}
	export function __init_panic_hook(): void;
	/** Preallocate the aligned store buffer (one allocation, no growth). */
	export function begin_store_load(totalLen: number): void;
	/** Append an archive chunk (stream KV → wasm, no full JS-side copy). */
	export function store_load_chunk(chunk: Uint8Array): void;
	/** Validate + atomically activate; previous store survives any error. */
	export function finish_store_load(): void;
	/** One-shot load for tests/small stores (full JS-side copy — avoid in prod). */
	export function init_store(bytes: Uint8Array): void;
	/** Drop the active store ahead of a tight-memory hot swap. */
	export function unload_store(): void;
	/** x23: grow linear memory now for a load of `totalLen` bytes, held as the spare that load refills. */
	export function reserve_store_buffer(totalLen: number): boolean;
	export function store_loaded(): boolean;
	// ── Single-card addressing (the /cards/* surface) ────────────────────────
	// `fieldsJson` is a JSON list of field names, or "null" for the default set. A miss is JSON
	// `null` — this port has no SQL behind it, so a miss IS the answer.
	export function card_by_scryfall_id(scryfallId: string, fieldsJson: string): string;
	export function cards_by_scryfall_ids(idsJson: string, fieldsJson: string): string;
	export function printings_of_oracle_id(oracleId: string, fieldsJson: string): string;
	export function card_by_external_id(namespace: string, externalId: bigint, fieldsJson: string): string;
	/** `{"status": "hit"|"weak"|"ambiguous"|"miss", "card": ...}` — "weak" is a hit under `weakBelow`. */
	export function fuzzy_card_by_name(
		name: string,
		setCode: string,
		floor: number,
		lead: number,
		weakBelow: number,
		fieldsJson: string,
	): string;
	/** Printed card names matching a partial name, prefix matches first. JSON array. */
	export function autocomplete(prefix: string, limit: number, includeExtras: boolean): string;
	/** n8: load the corpus-wide card-names blob (gzipped); returns the pair count. */
	export function load_names(gz: Uint8Array): number;
	/** n8: autocomplete for the whole corpus from the loaded names. JSON array. */
	export function names_autocomplete(prefix: string, limit: number, includeExtras: boolean): string;
	export function names_heap_bytes(): number;
	/** The loaded store's own (collated, printed) autocomplete pairs, JSON — verification only. */
	export function store_autocomplete_names(): string;
	/** n15: the loaded names blob's format — 1 (autocomplete only), 2 (the names index), 0 none. */
	export function names_format(): number;
	/** n15: `{"partitions":[…]}` for a name-only search over the whole corpus, or `null`. */
	export function names_search_partitions(filterTreeJson: string, multilingual: boolean): string;
	/** n15: `{"partitions":[…],"everywhere":bool,"stage":"…"}` for a fuzzy needle, or `null`. */
	export function names_fuzzy_plan(
		folded: string,
		wordsJson: string,
		floor: number,
		lead: number,
		weakBelow: number,
	): string;
	/** n15: the loaded store's name records as blob lines, no partition lead. Verification only. */
	export function store_name_records_tsv(): Uint8Array;
	/**
	 * The best printing of a card whose FOLDED name matches exactly, or JSON `null`. `folded` is
	 * already lowercased and accent-folded by the caller; `setCode` is "" for no restriction.
	 */
	export function exact_card_by_name(folded: string, setCode: string, fieldsJson: string): string;
	/** `[tier, score]` for this store's best `exact=` candidate, or `null`. Compare, never interpret. */
	export function exact_name_rank(folded: string, setCode: string): string;
	/**
	 * `{"rank": <exact_name_rank's answer>, "present": bool, "card": <row or null>}` in one call —
	 * the name route's probe (see `exact_name_probe` in engine/wasm/src/lib.rs).
	 */
	export function exact_name_probe(folded: string, setCode: string, fieldsJson: string): string;
	/**
	 * The best printing a COLLECTION IDENTIFIER's `name` names, or JSON `null` — a different key
	 * rule from `exact_card_by_name`'s, not a different caller. Same needle shape.
	 */
	export function collection_cards_by_names(identifiersJson: string, fieldsJson: string): string;
	/** `[tier, score]` for this store's best collection-identifier candidate, or `null`. */
	export function collection_name_ranks(identifiersJson: string): string;
	/**
	 * A whole `POST /cards/collection` batch — keys, trees and names — in one call, as a packet of
	 * finished card objects (see src/engine/collection-batch.ts for the layout).
	 */
	export function collection_batch(requestJson: string, fieldsJson: string, baseUrl: string): Uint8Array;
	/** The best printing carrying this illustration id, or JSON `null`. */
	export function card_by_illustration_id(illustrationId: string, fieldsJson: string): string;
	/** One card per distinct name containing every word, best printing each. JSON array. */
	export function cards_containing_all_words(
		wordsJson: string,
		setCode: string,
		limit: number,
		fieldsJson: string,
	): string;
	/**
	 * `/cards/named?fuzzy=`'s three stages against this store in one call (backlog n7): the exact
	 * probe, the local typo race and containment as a JSON header, then `fuzzy_candidates`' packet
	 * — each section byte-for-byte its own export's answer, skipped where the router cannot read it
	 * (see src/engine/named-fuzzy.ts for the layout).
	 */
	export function named_fuzzy_bundle(
		folded: string,
		setCode: string,
		floor: number,
		lead: number,
		weakBelow: number,
		k: number,
		wordsJson: string,
		limit: number,
		fieldsJson: string,
	): Uint8Array;
	/** Printing count (upstream size()); 0 = no store loaded. */
	export function size(): number;
	/** Oracle-card count of the loaded store. */
	export function card_count(): number;
	/** Archive format version this build reads. */
	export function store_version(): number;
	/**
	 * Evaluate a filter tree. optsJson: {unique, prefer, orderby, direction,
	 * limit, offset, fields} (missing keys = upstream pyo3 defaults).
	 * Returns {"total": n, "rows": [...]} JSON.
	 */
	export function query(filterTreeJson: string, optsJson: string): string;
	/**
	 * The same query, answered as `<total> <rowCount>\n<rows JSON array>` in UTF-8 BYTES.
	 *
	 * For callers that want the rows ENCODED rather than as values — which is /search, whose whole
	 * path was query → JSON.parse → JSON.stringify, rebuilding the bytes it was handed. The two
	 * counts ride in the prefix so reaching them costs no parse either, and the payload stays
	 * bytes to the response body rather than being decoded to UTF-16 and encoded back.
	 */
	export function query_rows(filterTreeJson: string, optsJson: string): Uint8Array;
	/**
	 * Phase 1 of the two-phase gather (plan A4/B5): the page's top offset+limit
	 * opaque sort keys, packed little-endian as `(version u32, total u32, n u32,
	 * inline u32, then per key: keylen u16, key bytes, vpid u32, then per inline
	 * row: rowlen u32, row bytes)`. Same executor as query(). `shape` is "rows"
	 * or "cards" — what the framed rows ARE; `baseUrl` matters only for cards.
	 */
	export function query_keys(
		filterTreeJson: string,
		optsJson: string,
		inlineRows: number,
		shape: string,
		baseUrl: string,
	): Uint8Array;
	/**
	 * query_keys' packet with only some of its keys and no rows: ranks `from`, `from + step`, ... below
	 * `to` of the same answer. `samples` 0 is every rank; otherwise `step` leaves at most that many of
	 * the whole answer (deep-page.ts).
	 */
	export function query_key_ranks(
		filterTreeJson: string,
		optsJson: string,
		from: number,
		to: number,
		samples: number,
	): Uint8Array;
	/**
	 * Phase 2: the named virtual printings' rows as a ROW PACKET (`n u32, then
	 * per row: rowlen u32, row bytes` in `shape`), in CALLER order. An unknown
	 * vpid is a loud error — against a swapped store it means the caller's keys
	 * came from another generation.
	 */
	export function fetch_rows(vpids: Uint32Array, fieldsJson: string, shape: string, baseUrl: string): Uint8Array;
	/** Leading version byte of every sort key this build emits. Streams from
	 * builds disagreeing on this must never be merged. */
	export function sort_key_version(): number;
	/**
	 * The scores-bearing fuzzy surface for the cross-partition FLOOR/LEAD race:
	 * the top `k` distinct (card, name) candidate classes clearing `floor`,
	 * packed little-endian as `(n u32, then per candidate: score f32,
	 * oracle_id 16 raw uuid bytes, vpid u32, namelen u16, name UTF-8)`.
	 */
	export function fuzzy_candidates(name: string, setCode: string, floor: number, k: number): Uint8Array;
	/**
	 * A page of Scryfall card objects as `<total> <rowCount>\n<cards JSON array>` in UTF-8 bytes.
	 * The objects are built in the engine, so the DO never materializes a card. Needs only the
	 * loaded archive — the card-object residue rides on the printing record, so there is no second
	 * archive to attach.
	 */
	export function scryfall_search(filterTreeJson: string, optsJson: string, baseUrl: string): Uint8Array;
	export function query_widens(filterTreeJson: string, optsJson: string): boolean;
	/**
	 * One engine row as a Scryfall card object. Pure — needs no loaded store, which is what lets
	 * tests/routes/card-object-parity.test.ts diff it against toScryfallCard. On the request path for
	 * a gathered CSV page alone (csv-page.ts).
	 */
	export function scryfall_card_from_row(rowJson: string, baseUrl: string): string;
	/** {"card_types": {...}, "card_keywords": {...}} JSON. */
	export function catalog(): string;
	/**
	 * n sampled printings; deterministic per seed. JSON array. `filterTreeJson` is the same wire
	 * tree `search` takes ("null" for the whole corpus), and the sampled printing is the one that
	 * filter chose rather than the card's default-preferred one.
	 */
	export function random_search(n: number, seed: bigint, filterTreeJson: string, fieldsJson: string): string;
	/**
	 * random_search's draw as a row packet (`n u32`, then per row `rowlen u32` + bytes) in `shape`:
	 * "rows" (row JSON) or "columns" (column frames, see columnar.ts). Both are spelled as
	 * JavaScript's JSON.stringify spells them — the bytes the route used to write over the parse.
	 */
	export function random_search_shaped(
		n: number,
		seed: bigint,
		filterTreeJson: string,
		fieldsJson: string,
		shape: string,
	): Uint8Array;
	/**
	 * The same query as query(), answered as `total u32 LE` followed by a row packet of the page in
	 * `shape` ("rows" | "columns"), JavaScript-spelled — the single-store /search?shape=columnar.
	 */
	export function query_shaped(filterTreeJson: string, optsJson: string, shape: string): Uint8Array;
	/** Test-only: rows (a JSON array) as a row packet in `shape`. Needs no store. */
	export function shaped_frames_from_rows(rowsJson: string, shape: string): Uint8Array;
	/** Test-only: the doubles as a JSON array in JavaScript's spelling. Needs no store. */
	export function js_spelled_numbers(values: Float64Array): string;
}
