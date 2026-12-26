// The corpus-global tables a store build carries, and how the partitions' shares of them are merged.
//
// `keyword:`/`kw:` is validated against the keywords the store's cards carry, a set-scoped search asks
// which sets hold extras, and `/get_catalog` answers the counts. Each partition knows its own share
// (SearchEngine.typeAndKeywordCounts); the tables are the sum. One partition object does the summing
// (SearchEngine.catalogTables) and hands the Worker JSON, because rebuilding twelve replies of ~660
// counted names each is what a request paid ~15ms of local CPU for: the calls themselves are cheap.
// The Worker can still merge the shares itself, through the same function, when that object cannot.

/** The corpus-global constants a store generation carries: both catalogs and the extras-set table. */
export interface CatalogTables {
	types: Record<string, number>;
	keywords: Record<string, number>;
	setsWithExtras: string[];
}

/** One partition's share of the tables. */
export interface CatalogPart extends CatalogTables {
	/** `store_key` of the build it was read from. Absent from an object still on the code before this. */
	storeKey?: string;
}

/** Merged tables, and what vouches for them. */
export interface MergedCatalog {
	tables: CatalogTables;
	/** The one build every share was read from; null when they disagree or one does not say. */
	storeKey: string | null;
}

/** `MergedCatalog` as a coordinating partition object sends it. */
export interface CatalogReply {
	/** The tables as `encodeCatalogTables` writes them — the bytes a colo entry holds. */
	bytes: Uint8Array;
	storeKey: string | null;
	/** How many partitions were summed. */
	partitions: number;
}

/**
 * How long a coordinating object may take over the tables before it, and the Worker waiting on it,
 * give up and the Worker asks every partition itself. A region that is awake answers in tens of
 * milliseconds and one that is waking usually within a second; when it takes longer, the calls that
 * follow join the store loads already running, so giving up costs N more requests and no time. An
 * object that hangs costs this much time, because only then do the calls begin that are retried and
 * hedged to a neighbour region (ENGINE_HEDGE_MS). This one is neither.
 */
export let CATALOG_COORDINATOR_MS = 2_000;

/** For tests: shorten the wait on a coordinating object. */
export function setCatalogCoordinatorForTests(ms: number): void {
	CATALOG_COORDINATOR_MS = ms;
}

/** Sum per-partition histograms key-wise (catalog types/keywords). */
export function sumCounts(parts: Record<string, number>[]): Record<string, number> {
	const out: Record<string, number> = {};
	for (const part of parts) {
		for (const [k, v] of Object.entries(part)) out[k] = (out[k] ?? 0) + v;
	}
	return out;
}

/** Every partition's share, in partition order (which is what fixes the tables' key order). */
export function mergeCatalogParts(parts: CatalogPart[]): MergedCatalog {
	const storeKey = parts[0]?.storeKey || null;
	return {
		tables: {
			types: sumCounts(parts.map((p) => p.types)),
			keywords: sumCounts(parts.map((p) => p.keywords)),
			setsWithExtras: [...new Set(parts.flatMap((p) => p.setsWithExtras))].sort(),
		},
		storeKey: parts.every((p) => p.storeKey === storeKey) ? storeKey : null,
	};
}

const text = { decoder: new TextDecoder(), encoder: new TextEncoder() };

export function encodeCatalogTables(tables: CatalogTables): Uint8Array {
	return text.encoder.encode(JSON.stringify(tables));
}

/** `encodeCatalogTables`'s bytes as tables, or null for anything that is not that shape. */
export function parseCatalogTables(bytes: Uint8Array): CatalogTables | null {
	try {
		const parsed = JSON.parse(text.decoder.decode(bytes)) as Partial<CatalogTables> | null;
		if (!parsed || typeof parsed !== "object") return null;
		if (!parsed.types || !parsed.keywords || !Array.isArray(parsed.setsWithExtras)) return null;
		return { types: parsed.types, keywords: parsed.keywords, setsWithExtras: parsed.setsWithExtras };
	} catch {
		return null;
	}
}
