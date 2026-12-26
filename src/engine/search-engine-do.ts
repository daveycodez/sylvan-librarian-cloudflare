// Per-region warm-engine Durable Object — the only thing that serves engine
// queries. Worker isolates parse and RPC here; they never load the store.
// One DO per region (engine-wnam, engine-weur, ...), placed by location hint.
// No alarms, no standing cost: idle regions evict their DO and cost nothing
// (scale to zero).
//
// THERE IS NO RELAY TIER, and its removal is why this file is much smaller than
// it was. Objects used to be named per COLO, with the regional DO existing only
// as a fallback: a cold colo raced its own store load against a relay to the
// region, and BOTH loaded the ~76.6MB archive for one request. Measured on
// 2026-08-12 that was 2.38s + 1.41s of DO CPU on a single cold /cards/search.
//
// The colo was never a placement control, only a partition key — see the
// routing comment in src/index.ts — so the fan-out bought no locality and cost
// an extra object per colo, each too rarely used to stay warm. With one object
// per region there is no cold-colo case to hide, so a cold region simply loads.
//
// It must never relay to another region either: that would reintroduce both the
// cross-region hop and the double load. Note the name would now collide anyway —
// `engine-<hint>` IS this object, so a surviving relay would recurse into its
// own stub.
//
// KV IS THE STORE; DO STORAGE HOLDS A CACHE OF IT. That distinction is the whole
// of this file's history, and it is not the same claim as "no local copy".
//
// The design that was removed made DO storage AUTHORITATIVE: the object persisted
// the entire ~70MB archive into its own SQLite so a wake never touched the origin.
// That cost a 70MB write burst on first boot (blocking live responses behind the
// output gate until the writes were trickled), 70MB of the 5GB DO storage pool per
// COLO — which is what forced free-plan sharding down to one shard — and ~39
// metered row reads on every wake. KV replaced it: chunks are immutable and
// colo-cached, and a cold object reads the chunks of its OWN partition, nothing
// more.
//
// What came back afterwards is a read-through CACHE, not a store
// (src/engine/store-cache.ts): it holds this object's partition compressed, chunk
// for chunk; nothing in it is authoritative; and a miss, a stale key or any fault
// falls back to the KV path. It DOES consume the 5GB pool, so anyone sizing that
// budget must count it — the bound is regions × partitions × one compressed
// partition, which is why store-cache.ts and not this comment carries the
// arithmetic.

import { DurableObject } from "cloudflare:workers";
import { BUILD_COMMIT } from "../build-info.gen";
import {
	CARD_OBJECT_FIELDS,
	cardList,
	type EngineRow,
	toScryfallCard,
	withResolvedMultilingual,
} from "../routes/scryfall-compat/objects";
import {
	emptyPageResponse,
	JSON_CONTENT_TYPE,
	scryfallCsvResponse,
	spliceMarkers,
	stringifyScryfall,
} from "../routes/scryfall-compat/respond";
import { concatBytes, encodeUtf8 } from "./bytes";
import { mayBeNameOnly } from "./card-names";
import { CATALOG_SHARES_MS, type CatalogPart, type CatalogReply, catalogReply, collectShares } from "./catalog-tables";
import { collectionPacketRanks } from "./collection-batch";
import { assembleColumnar, columnKeys, columnsGather } from "./columnar";
import { CSV_ROW_FIELDS, csvCardBytes, csvGather } from "./csv-page";
import { ISOLATE_KEYS, keyBytes, keysAsked, sampleKeys } from "./deep-page";
import { type EngineReport, healthReport, noteHealth } from "./engine-health";
import { ownStub, parseEngineName, placeEngineStub, seedSiblingStub, siblingStub } from "./engine-namespace";
import {
	decodeRowPacket,
	type FetchRowsReply,
	type GatheredPage,
	type GatherShaping,
	joinJsonArray,
	type PartitionClient,
	PhaseOneCalls,
	parseSlots,
	ROWS_GATHER,
	ROWS_SHAPING,
	type RowShaping,
	replyBytes,
	runTwoPhase,
	type SearchKeysReply,
	type SentObserver,
	tellSent,
} from "./gather";
import { gatherHealthOf, type SiblingCallTiming, SLOW_GATHER_LOG_MS, slowGatherLine, stallOf } from "./gather-health";
import { CallTally, GATHER_REPORT_HEADER, GatherMeter } from "./gather-telemetry";
import { nameReplySettles } from "./name-settle";
import { CarryCalls, carriedBytes, carryRows, ISOLATE_CUTS, keysAlone } from "./next-page";
import { probePlacement } from "./placement";
import {
	ENGINE_SHED_ERROR,
	SIBLING_CALL_DEADLINE_MS,
	siblingCall,
	TAG_CHECK_HEADER,
	withDeadline,
} from "./remote-engine";
import { encodeReply } from "./reply-lz4";
import { BURST_MEMORY_MS, foldWidthAnnouncement } from "./shard-controller";
import {
	type CrossTarget,
	HedgePhase,
	hedgeNeighbourOf,
	PhaseBuild,
	siblingHedgeLine,
	siblingMemoryOf,
} from "./sibling-hedge";
import { GatherAbandonedError, SiblingLimiter, type SiblingLoad } from "./sibling-limit";
import { type GroupedKeys, planSplit, type SearchKeysGroupReply, splitClients } from "./sibling-split";
import {
	autocompleteFromNames,
	cardWriterFor,
	collectionPacketOf,
	currentManifest,
	gatherOps,
	getEngine,
	type LoadContext,
	namesExactHolders,
	namesFuzzyPlan,
	namesSearchPartitions,
	prefetchStore,
	pruneToManifest,
	refreshNow,
	replyLz4,
	reserveStoreBuffer,
	residentEngineLabels,
	settleInFlightLoad,
	swapToStore,
	tryGetLoadedEngine,
} from "./store";
import { readLiveManifest, recordLiveManifest } from "./store-cache";
import { isPartitionedManifest, manifestServableBy, readManifest } from "./store-kv";
import { vouchedBuildOf } from "./store-vouch";
import { checkTagSpellings, encodeTagCheck } from "./tag-check";
import type {
	CollectionBatch,
	CollectionLocated,
	CollectionSource,
	Engine,
	EngineSearchOptions,
	EngineSearchResult,
	EngineSerializedResult,
	EngineWake,
	Env,
	ExactNameProbe,
	FuzzyCandidateWire,
	NamedFuzzyBundle,
	NamedFuzzyOwnBundle,
	NamedFuzzyPlanReply,
	NamedFuzzyRoutedReply,
	NameRank,
	ResultShape,
	ScryfallFuzzyResult,
	SearchPageEnvelope,
	StoreManifest,
	WireTagSpellings,
} from "./types";
import {
	ENGINE_STREAM_PATH,
	ENGINE_UNAVAILABLE_MARKER,
	EngineUnavailableError,
	STALE_MODULUS_MARKER,
	StaleModulusError,
} from "./types";

/**
 * `/cards/*` replies, wrapped so `instrumented` has an object to spread telemetry over. A bare
 * `null` card — the genuine miss that becomes a Scryfall 404 — cannot carry riders on its own.
 */
interface ScryfallCardReply {
	card: Record<string, unknown> | null;
}
interface ScryfallCardsReply {
	cards: Record<string, unknown>[];
}
interface ScryfallMaybeCardsReply {
	cards: (Record<string, unknown> | null)[];
}
interface ScryfallNamesReply {
	names: string[];
}

/** Shard-controller riders every search RPC carries back (see RemoteEngine). */
interface SearchTelemetry {
	acquireMs: number;
	load: number;
	rate: number;
	/** Widest fan-out any caller has reported lately — the rendezvous. */
	shards: number;
	/** Burst season (shard-controller.ts BURST_MEMORY_MS): how long ago this region last ran two or
	 * more shards, as far as this isolate's engine objects heard — present only inside the season. */
	wideAgoMs?: number;
	/** Present only on a call that found no store loaded here — see EngineWake. */
	wake?: EngineWake;
	/** What a measured gather reports of itself (gather-telemetry.ts); absent from every other reply. */
	gatherReport?: string;
	/** What this build makes of the tags the search was sent with (tag-check.ts); absent from every
	 * reply to a search that sent none. */
	tagCheck?: WireTagSpellings;
}

/**
 * How long the announced width survives without a caller re-reporting it.
 *
 * The announcement has to be a DECAYING max, not a running one. A plain max
 * would ratchet: the controller's contraction step lowers an isolate's width,
 * the isolate would immediately re-adopt the stale higher value from here, and
 * scale-in could never happen. With a TTL, a width nobody is still reporting
 * ages out and the announcement follows the callers back down. Sized to match
 * CONTRACT_COOLDOWN_MS so decay and contraction step at the same pace.
 */
const WIDTH_TTL_MS = 60_000;

/**
 * Burst season, the DO's half (shard-controller.ts BURST_MEMORY_MS): when each region was last
 * announced at two or more shards by an engine object in THIS isolate. Module state, like the
 * gather's health: the instance holding the announcement is evicted after ten idle seconds, and
 * the bursts it must remember are minutes apart. No storage — an isolate that is itself replaced
 * forgets, and the region is then judged by its next burst as it always was.
 */
const regionWideAt = new Map<string, number>();

/** For tests: forget every region's burst season. */
export function resetRegionWideForTests(): void {
	regionWideAt.clear();
}

/** One-second buckets behind the arrival-rate meter; also its window in
 * seconds, since each bucket holds exactly one. */
const RATE_BUCKETS = 10;

/** When this isolate ran its first gather: the age a slow gather's log line reports (x45 — both
 * stalling coordinators were single isolates, 111 and 135 minutes old when replaced). Not read at
 * module scope, where a Worker's clock does not run. */
let isolateFirstGatherAt = 0;

/**
 * When each object in this isolate last acquired its engine for a call, by label (x56). Read only by
 * releaseAbandoned, which will not release an object somebody addressed a moment ago. Module state
 * for the reason gather-health's is: the instance is evicted after ~10 idle seconds, the isolate
 * is not.
 */
const lastServedAt = new Map<string, number>();

/**
 * x100: the engines whose load this isolate has already counted (engine-health.ts `loads`): one
 * count per loaded engine, however many calls were waiting on the load when it finished. Weak, so
 * a swapped-out store's engine is not kept alive by it.
 */
const countedLoads = new WeakSet<object>();

function rethrowForRpc(err: unknown): never {
	if (err instanceof EngineUnavailableError) {
		throw new Error(`${ENGINE_UNAVAILABLE_MARKER}:${err.message}`);
	}
	if (err instanceof StaleModulusError) {
		throw new Error(`${STALE_MODULUS_MARKER}:${err.message}`);
	}
	throw err;
}

/**
 * A gather's options carrying the build its router vouched for (store-vouch.ts), so the siblings the
 * gather wakes need no KV read of their own. The router's word only — an `opts` that arrives already
 * carrying one is not trusted over the width's fraction, which is what the caller itself sent.
 * Without the search's tag spellings, which this object checks for the whole page (tagChecked).
 */
function vouchedOpts(opts: EngineSearchOptions, reportedShards: unknown): EngineSearchOptions {
	const { vouchedBuild: _theirs, tagSpellings: _checkedHere, ...plain } = opts;
	const build = vouchedBuildOf(reportedShards);
	return build === undefined ? plain : { ...plain, vouchedBuild: build };
}

/** A measured gather's report as a rider; nothing at all for the rest. */
function reportOf({ gatherReport }: { gatherReport?: string }): { gatherReport?: string } {
	return gatherReport === undefined ? {} : { gatherReport };
}

/** What every search reply carries inside this object: the build (`built_at`) its rows are of. */
interface AnsweredBuild {
	answeredBuild: string;
}

/** What every gathered page says of itself beside its rows: the build it is of, and its report. */
function ridersOf(page: { builtAt: string; gatherReport?: string }): AnsweredBuild & { gatherReport?: string } {
	return { answeredBuild: page.builtAt, ...reportOf(page) };
}

export class SearchEngine extends DurableObject<Env> {
	/** Searches already executing here; snapshotted per request as the queue-
	 * depth (`load`) signal.
	 *
	 * GATHERS ARE NOT COUNTED. A gather spends its wall time awaiting its siblings' RPCs, not this
	 * object's CPU, so two gathers in flight are concurrency, not a queue — and on a warm object
	 * they were the ONLY way `load` could reach 2: every other handler runs synchronously once its
	 * engine is in hand, and the next RPC is not delivered until it returns. Counted, they opened
	 * weur-1 on 2026-09-22 08:20:56 (11 isolates in 230ms, "sustained queue depth") during a
	 * DeckGen burst with no store load anywhere in the window; weur-1 then served ~30 requests in
	 * 48h. See instrumentedGather. */
	private inFlightSearches = 0;
	/** Sibling calls open and queued across every gather this object is running — read only by the
	 * "failed transiently" line, to say what the object was doing when a call died (x44). */
	private readonly siblingLoad: SiblingLoad = { open: 0, queued: 0 };
	/** Gathers awaiting their siblings here, for the slow-gather line only (never a load signal). */
	private inFlightGathers = 0;
	/** Arrivals per second, for the request-RATE the shard controller gates
	 * expansion on. Rate is the cause-side measurement: latency rises for
	 * reasons sharding cannot fix (KV slowness, network, a noisy neighbour),
	 * and adding shards to those only makes them worse, because every new
	 * shard cold-loads ~70MB. Load without slowness means we are coping;
	 * slowness without load means the problem is elsewhere. Real saturation
	 * always shows both.
	 *
	 * Ten one-second buckets in a ring, indexed by epoch second, each carrying
	 * the second it belongs to so a stale one is skipped rather than cleared.
	 * This replaced an array of arrival timestamps that had two faults: it was
	 * capped at 4096 entries over a 10s window, so the reported rate SATURATED
	 * at 409.6/s — the production expansion log reads "at 410/s", which is the
	 * cap and not the traffic — and it re-filtered the whole array into a fresh
	 * allocation on every single search, putting an O(n) copy on the hot path
	 * of a single-threaded object precisely when n was largest. */
	private readonly rateCounts = new Uint32Array(RATE_BUCKETS);
	private readonly rateSeconds = new Float64Array(RATE_BUCKETS);

	/**
	 * The fan-out rendezvous: widest width any caller has reported, with a TTL.
	 *
	 * activeShards is per-isolate state, and every new isolate starts at 1 — so
	 * without somewhere to meet, an isolate that has not expanded sends all its
	 * traffic to shard 0 and never learns better. Measured on production
	 * 2026-08-09: four shards open, split stuck at ~73/17/10/5 across every
	 * stage of a ramp, ~64% of isolates never expanding. This DO is the meeting
	 * point, because the isolates that need convincing are exactly the ones
	 * sending everything here.
	 */
	private announcedShards = 1;
	private announcedAt = 0;

	/**
	 * This object's own name, for logs: `engine-wnam`, `engine-wnam-2`.
	 *
	 * `DurableObjectId.name` is populated whenever the id came from `idFromName`,
	 * which is the only way this class is ever addressed. Worth carrying into
	 * every line because the store loader is isolate-global and cannot know it:
	 * without this, a load line is identical whichever region, shard or build
	 * emitted it, which during the region cutover made `engine-LAX` on the old
	 * build indistinguishable from `engine-wnam` on the new one.
	 */
	private get label(): string {
		// `id?` because tests construct this class with a stub state that has no
		// id, and a logging accessor must never be the thing that throws.
		return this.ctx.id?.name ?? "engine-?";
	}

	/** Fold a caller's width in and hand back the current announcement, and the burst season's age. */
	private rendezvous(reported: number, now: number): { shards: number; wideAgoMs?: number } {
		// The rule lives in shard-controller.ts (foldWidthAnnouncement) beside the
		// isolate half, so the whole loop is testable with the real rule on both
		// sides. Callers report the width they hold on their OWN evidence, so an
		// announcement nobody still holds ages out and the region can scale in.
		const folded = foldWidthAnnouncement(
			{ shards: this.announcedShards, at: this.announcedAt },
			reported,
			now,
			WIDTH_TTL_MS,
		);
		this.announcedShards = folded.shards;
		this.announcedAt = folded.at;
		const region = parseEngineName(this.label)?.region ?? this.label;
		if (this.announcedShards >= 2) regionWideAt.set(region, now);
		const wideAt = regionWideAt.get(region);
		return wideAt !== undefined && now - wideAt <= BURST_MEMORY_MS
			? { shards: this.announcedShards, wideAgoMs: now - wideAt }
			: { shards: this.announcedShards };
	}

	/** Searches per second over the trailing window. O(RATE_BUCKETS), no
	 * allocation, and no ceiling short of 2^32 arrivals in one second. */
	private searchRate(now: number): number {
		const second = Math.floor(now / 1000);
		const slot = ((second % RATE_BUCKETS) + RATE_BUCKETS) % RATE_BUCKETS;
		if (this.rateSeconds[slot] !== second) {
			this.rateSeconds[slot] = second;
			this.rateCounts[slot] = 0;
		}
		this.rateCounts[slot] = (this.rateCounts[slot] as number) + 1;
		let total = 0;
		for (let i = 0; i < RATE_BUCKETS; i++) {
			if (second - (this.rateSeconds[i] as number) < RATE_BUCKETS) total += this.rateCounts[i] as number;
		}
		return total / RATE_BUCKETS;
	}

	// ── RPC surface ────────────────────────────────────────────────────────────
	//
	// Every method runs locally. There is no fallbackHint and no relay: this DO
	// is the region, so there is nowhere better to ask. A cold one loads.

	async searchCardsAsObjects(
		opts: EngineSearchOptions,
		reportedShards?: number,
		pinnedPartitionCount?: number | { layout?: unknown },
	): Promise<EngineSearchResult & SearchTelemetry> {
		const answer = this.instrumentedSearch(reportedShards, (engine) => {
			this.assertPinnedModulus(pinnedPartitionCount);
			return engine.searchCardsAsObjects(opts);
		});
		return this.tagChecked(opts.tagSpellings, answer).catch(rethrowForRpc);
	}

	/**
	 * A query pinned to this partition (pinned-oracle.ts) is exact only if this object's store was
	 * cut at the partition count the caller pinned against. Runs AFTER the engine is acquired, so
	 * the loaded manifest is the one compared. Undefined means an unpinned call: nothing to check.
	 */
	private assertPinnedModulus(pin: number | { layout?: unknown } | undefined): void {
		if (pin === undefined) return;
		// A caller on the previous build pins with `{ layout: "<count>|..." }`; its leading count is
		// the same fact. Accepted for the length of a rolling deploy rather than refused, which would
		// only send those searches through the ten-way gather.
		const pinnedPartitionCount = typeof pin === "number" ? pin : Number(String(pin.layout ?? "").split("|")[0]);
		if (!Number.isInteger(pinnedPartitionCount)) return;
		const loaded = currentManifest(this.label);
		const loadedCount = loaded?.partition_count;
		if (loadedCount !== undefined && loadedCount !== pinnedPartitionCount) {
			throw new StaleModulusError(
				`${this.label} serves a ${loadedCount}-partition store; the caller pinned against ${pinnedPartitionCount}`,
			);
		}
	}

	/**
	 * The API path: identical telemetry, but the cards come back already encoded,
	 * so no card ever becomes a JS object in the isolate that serves the request.
	 * See EngineSerializedResult.
	 */
	async searchCardsAsJson(
		opts: EngineSearchOptions,
		shape: ResultShape,
		reportedShards?: number,
		pinnedPartitionCount?: number | { layout?: unknown },
	): Promise<EngineSerializedResult & SearchTelemetry> {
		const answer = this.instrumentedSearch(reportedShards, (engine) => {
			this.assertPinnedModulus(pinnedPartitionCount);
			return engine.searchCardsAsJson(opts, shape);
		});
		return this.tagChecked(opts.tagSpellings, answer).catch(rethrowForRpc);
	}

	/**
	 * The same two payloads as the RPCs above, delivered as a RESPONSE BODY instead of a return
	 * value.
	 *
	 * WHY THIS EXISTS. An RPC return crosses the isolate/DO boundary as a serialized value, and that
	 * serialization is charged to this object's CPU. Measured 2026-08-13, DO CPU is 16.9us/KB in
	 * production while the engine itself accounts for only 4.2us/KB (`bench_card_object_build`:
	 * 2.613ms for a 175-card page) and the two memcpys in the path are ~0.2ms each — a 646KB
	 * `concatBytes` removal measured as exactly zero. The remainder is this hop. A `fetch` response
	 * streams down the same pipe instead of being cloned into it, which is the one term left worth
	 * attacking on /cards/search's 11.66ms.
	 *
	 * GENERIC ON PURPOSE. `/search` has the identical shape and the same per-KB cost — its payload
	 * is just 15x smaller — so it moves onto this transport too rather than keeping a second one
	 * alive. `call` picks the engine method; nothing else differs.
	 *
	 * THE TELEMETRY RIDES IN HEADERS, and that is load-bearing rather than incidental. The shard
	 * autoscaler is fed entirely by riders on the search RPCs (see RemoteEngine.searchRpc), so a
	 * route that moved to `fetch` and dropped them would silently stop reporting the rate the
	 * controller now expands on — and /cards/search is the route whose ceiling that constant is
	 * calibrated to.
	 */
	override async fetch(request: Request): Promise<Response> {
		if (new URL(request.url).pathname !== ENGINE_STREAM_PATH) {
			return new Response("not found", { status: 404 });
		}
		const body = (await request.json()) as {
			// "cards" answers from this object's own store; "cards2" is the partitioned
			// twin — the two-phase gather across this object's sibling partitions (plan
			// B5), same envelope, same headers, and since the "cards" row shape the same
			// engine-written bytes: each partition frames its rows as card objects and
			// this object joins them (gatherScryfallSearchLocal), so the payload is
			// handled once here whichever call arrives. A "rows" variant existed for /search's
			// streaming transport; that route is buffered again (see respond.ts), so the
			// branch is gone rather than left to rot. Anything else is rejected LOUDLY
			// below — answering a stale `call` with card objects would be silently wrong
			// data, not an error.
			call: "cards" | "cards2";
			opts: EngineSearchOptions;
			baseUrl?: string;
			shards?: number;
			/**
			 * The envelope this object should wrap the payload in, so the ISOLATE never touches a byte.
			 *
			 * Splicing `<head><payload><tail>` in the isolate meant reading and re-enqueuing every
			 * chunk of a 652KB page there — measured 2026-08-13 at ~13ms mean, over the free plan's
			 * 10ms metered budget. Built here, the isolate returns this response verbatim and its cost
			 * stops scaling with the payload at all. Everything needed is small and known before the
			 * query; only the counts are not, and this object has those.
			 */
			envelope?: SearchPageEnvelope;
			cache?: Record<string, string>;
			/** Set on a "cards" call the caller pinned to this partition (pinned-oracle.ts). */
			pinnedPartitionCount?: number;
			/** The previous build's pin (`{ layout }`), honoured through a rolling deploy. */
			pinned?: { layout?: unknown };
			/**
			 * x45: the caller has a neighbour region to ask instead, so a coordinator whose sibling
			 * calls are stalling may refuse this gather (gather-health.ts). Never set on the hedged or
			 * failed-over copy of a call, nor on the caller's last attempt — those are always answered.
			 */
			sheddable?: boolean;
		};
		if (body.call !== "cards" && body.call !== "cards2") {
			return new Response(`unsupported engine call: ${String(body.call)}`, { status: 400 });
		}
		if (body.call === "cards2" && body.sheddable === true) {
			const health = gatherHealthOf(this.label);
			const now = Date.now();
			if (health.shedding(now)) {
				health.shed += 1;
				return new Response(
					`${this.label} is not coordinating gathers for another ${health.shedUntil - now}ms: ` +
						`its calls to its sibling partitions are being delivered late`,
					{ status: 503, headers: { "x-engine-error": ENGINE_SHED_ERROR } },
				);
			}
		}
		let result: EngineSerializedResult & SearchTelemetry & { gathered?: number };
		try {
			const answer =
				body.call === "cards2"
					? this.instrumentedGather(body.shards, () =>
							body.envelope?.csv === true
								? this.gatherScryfallCsvLocal(vouchedOpts(body.opts, body.shards), body.baseUrl ?? "")
								: this.gatherScryfallSearchLocal(vouchedOpts(body.opts, body.shards), body.baseUrl ?? ""),
						)
					: this.instrumentedSearch(body.shards, (engine) => {
							this.assertPinnedModulus(body.pinnedPartitionCount ?? body.pinned);
							return engine.scryfallSearch(body.opts, body.baseUrl ?? "");
						});
			result = await this.tagChecked<EngineSerializedResult & AnsweredBuild & SearchTelemetry & { gathered?: number }>(
				body.opts.tagSpellings,
				answer,
			);
		} catch (err) {
			// The RPC path has `rethrowForRpc` to keep error IDENTITY across the boundary; a fetch
			// carries a status line instead, so the class is named explicitly and rebuilt client-side.
			// Losing EngineUnavailableError here would turn a 503 "still loading" into a 500.
			const name = err instanceof Error ? err.name : "Error";
			const message = err instanceof Error ? err.message : String(err);
			return new Response(message, { status: 503, headers: { "x-engine-error": name } });
		}
		const telemetry = {
			"x-total-cards": String(result.totalCards),
			"x-row-count": String(result.rowCount),
			"x-acquire-ms": String(result.acquireMs),
			...(result.tagCheck === undefined ? {} : { [TAG_CHECK_HEADER]: encodeTagCheck(result.tagCheck) }),
			"x-load": String(result.load),
			"x-rate": String(result.rate),
			"x-shards": String(result.shards),
			...(result.wideAgoMs === undefined ? {} : { "x-wide-ago-ms": String(result.wideAgoMs) }),
			// n15: how many partitions the gather asked (the names index can make it fewer than N, or
			// none). For the route's log line; RemoteEngine strips it with the riders.
			...(result.gathered === undefined ? {} : { "x-gathered": String(result.gathered) }),
			...(result.gatherReport === undefined ? {} : { [GATHER_REPORT_HEADER]: result.gatherReport }),
		};
		const envelope = body.envelope;
		if (envelope === undefined) {
			// Raw payload: the caller splices its own envelope (the rows path still does).
			return new Response(result.cardsBytes, {
				headers: { "content-length": String(result.cardsBytes.byteLength), ...telemetry },
			});
		}
		// THE WHOLE RESPONSE, headers and status included, so the isolate can return it verbatim.
		const cache = body.cache ?? {};
		if (result.rowCount === 0) {
			const miss = emptyPageResponse(envelope, result.totalCards, cache);
			for (const [k, v] of Object.entries(telemetry)) miss.headers.set(k, v);
			return miss;
		}
		const hasMore = envelope.pageOffset + result.rowCount < result.totalCards;
		if (envelope.csv === true) {
			// The CSV branch sits HERE, beside the JSON splice, rather than in the isolate: the rows
			// are already on this side, and rendering them means parsing the ~900KB array — the exact
			// work the whole `envelope`-crosses-the-RPC design exists to keep off the 10ms budget.
			// Both `cards` and `cards2` converge on this line, so the partitioned and single-store
			// paths cannot render a page differently.
			const csv = scryfallCsvResponse(result.cardsBytes, hasMore, cache);
			for (const [k, v] of Object.entries(telemetry)) csv.headers.set(k, v);
			return csv;
		}
		const { head, tail } = spliceMarkers(
			cardList([], {
				totalCards: result.totalCards,
				hasMore,
				nextPage: hasMore ? withResolvedMultilingual(envelope.nextPageUrl, result.widened === true) : undefined,
				warnings: envelope.warnings,
			}),
			envelope.pretty,
		);
		return new Response(concatBytes([head, result.cardsBytes, tail]), {
			headers: {
				"content-type": JSON_CONTENT_TYPE,
				"content-length": String(head.byteLength + result.cardsBytes.byteLength + tail.byteLength),
				...cache,
				...telemetry,
			},
		});
	}

	/** Run a search against the local engine, carrying the autoscaler's signals. */
	private async instrumented<T extends object>(
		reportedShards: number | undefined,
		run: (engine: Engine) => Promise<T>,
	): Promise<T & SearchTelemetry> {
		const now = Date.now();
		const load = this.inFlightSearches;
		const rate = this.searchRate(now);
		const meet = this.rendezvous(reportedShards ?? 1, now);
		this.inFlightSearches += 1;
		try {
			// Time the engine acquisition (the KV load, when there is one) for
			// the calling isolate's cold-path breakdown. Date.now() only advances
			// across I/O in Workers, which is what a load spends. Warm calls
			// report ~0.
			// A call that finds no store here also carries its own two clock readings back
			// (EngineWake): the acquisition's I/O is all `acquireMs` can see, and a wake's cost is
			// mostly CPU, which no timer here sees, or a delay before this line ran at all.
			const woke = tryGetLoadedEngine(this.label) === null;
			const acquireStart = Date.now();
			// The width's fraction is the build the caller is pinned to (store-vouch.ts): a wake
			// whose record names it loads without a KV read.
			const engine = await this.engine(vouchedBuildOf(reportedShards));
			const acquireMs = Date.now() - acquireStart;
			try {
				const reply = { ...(await run(engine)), acquireMs, load, rate, ...meet };
				return woke ? { ...reply, wake: { startedAt: now, endedAt: Date.now() } } : reply;
			} catch (err) {
				rethrowForRpc(err);
			}
		} finally {
			this.inFlightSearches -= 1;
		}
	}

	/** `instrumented` for a search answered from this object's own store, naming the build it is of. */
	private instrumentedSearch<T extends object>(
		reportedShards: number | undefined,
		run: (engine: Engine) => Promise<T>,
	): Promise<T & AnsweredBuild & SearchTelemetry> {
		return this.instrumented(reportedShards, async (engine) => {
			// Read before the run: a publish may swap the store while it awaits.
			const answeredBuild = String(currentManifest(this.label)?.built_at ?? "");
			return { ...(await run(engine)), answeredBuild };
		});
	}

	/**
	 * A search's reply without the build it was answered from, and with what that build makes of the
	 * tags the search was `asked` with. Every search reply leaves this object through here. After the
	 * answer, since only it says which build that was; the wait is one alias map read, by an object's
	 * first tag search spelled for another build.
	 */
	private async tagChecked<T extends AnsweredBuild>(
		asked: WireTagSpellings | undefined,
		reply: Promise<T>,
	): Promise<Omit<T, "answeredBuild"> & Pick<SearchTelemetry, "tagCheck">> {
		const { answeredBuild, ...answer } = await reply;
		const tagCheck = asked && (await checkTagSpellings(this.env, asked, answeredBuild));
		return tagCheck === undefined ? answer : { ...answer, tagCheck };
	}

	/**
	 * `instrumented` for a GATHER: the same riders, but this object's own store is NOT acquired
	 * before the run starts.
	 *
	 * Acquiring first is what `instrumented` does, and on a gather it serialized the cold path: the
	 * coordinator loaded its own partition, and only then did the fan-out wake its siblings, so a
	 * request that found the region cold paid two loads back to back. Measured 2026-09-22 on the free
	 * account: the coordinator's load finished at +1.6s, and the nine siblings' loads only began
	 * after it, finishing between +4.5s and +7.1s. The coordinator's own partition is one of the gather's clients, and
	 * that client acquires the store itself (searchKeys), so here the load runs CONCURRENTLY with
	 * the siblings' and a cold region costs one load of wall time instead of two.
	 *
	 * `acquireMs` is the longest acquisition ANY partition reported, own included, so a wake
	 * anywhere in the fan-out keeps the sample out of the autoscaler's latency signal (see
	 * RemoteEngine.feedAutoscaler). Before, a sibling's wake was reported as a warm call.
	 */
	private async instrumentedGather<T extends { acquireMs: number }>(
		reportedShards: number | undefined,
		run: () => Promise<T>,
	): Promise<T & SearchTelemetry> {
		const now = Date.now();
		// `load` is what is executing HERE; this gather is not added to it (see inFlightSearches).
		const load = this.inFlightSearches;
		const rate = this.searchRate(now);
		const meet = this.rendezvous(reportedShards ?? 1, now);
		try {
			return { ...(await run()), load, rate, ...meet };
		} catch (err) {
			rethrowForRpc(err);
		}
	}

	/**
	 * Both catalogs plus the extras-set table, in one RPC.
	 *
	 * `setsWithExtras` has nothing to do with /get_catalog; it rides along because the isolate
	 * already caches this call's answer for the life of the store generation, and the route that
	 * needs the table (`cardsSearchHandler`, deciding Scryfall's `include_extras` auto-enable) is
	 * the hottest one there is. A second RPC would have made a set-scoped search pay a round trip
	 * per partition to learn something that changes only when the store does.
	 */
	async typeAndKeywordCounts(): Promise<CatalogPart> {
		const engine = await this.engine();
		return {
			// Named only while the engine that answers is the one loaded: a publish may have swapped it.
			// Nothing below waits on I/O, so it cannot be swapped after this either.
			storeKey: tryGetLoadedEngine(this.label) === engine ? currentManifest(this.label)?.store_key : undefined,
			types: await engine.cardTypeCounts(),
			keywords: await engine.cardKeywordCounts(),
			setsWithExtras: await engine.setsWithExtras(),
		};
	}

	/**
	 * Every partition's `typeAndKeywordCounts`, merged HERE and answered as JSON — see
	 * CATALOG_TABLES in partitioned-engine.ts for who asks and why it is not the Worker that merges.
	 *
	 * This object's own share is read in-process, so the whole costs N Durable Object requests, what
	 * N calls from the Worker cost. Siblings are asked through the method they have always had, so one
	 * still on the previous code answers too; its share names no build, and the reply then vouches for
	 * none.
	 *
	 * Each sibling is asked ONCE. A share that failed, or is late (collectShares), is left out of the
	 * reply rather than asked for again here: the Worker asks for it with a retry and the neighbour
	 * region behind it, over a path that is not this object's, and has the other shares already.
	 * CATALOG_SHARES_MS runs from the call's arrival, finding the width included; calls still waiting for
	 * a slot when the reply goes are not sent.
	 */
	async catalogTables(): Promise<CatalogReply> {
		const deadline = Date.now() + CATALOG_SHARES_MS;
		const limiter = new SiblingLimiter(this.siblingLoad);
		try {
			const { width, manifest } = await withDeadline(
				this.gatherWidth(),
				CATALOG_SHARES_MS,
				`${this.label} catalogTables' partition count`,
			);
			// As before a gather's fan-out: a cold object grows its memory before its calls go out.
			if (manifest) this.reserveOwnStore(manifest, width);
			const own = parseEngineName(this.label)?.partition;
			const placement = (currentManifest(this.label) ?? manifest)?.placement;
			const ask = async (p: number, sent: () => void): Promise<CatalogPart> => {
				if (p === own) {
					sent();
					return this.typeAndKeywordCounts();
				}
				return limiter.run(async () => {
					const sibling = siblingStub(this.env, this.label, p, placement) as unknown as {
						typeAndKeywordCounts(): Promise<CatalogPart>;
					} | null;
					if (!sibling) throw new Error(`${this.label} cannot derive its partition-${p} sibling's name`);
					sent();
					return sibling.typeAndKeywordCounts();
				});
			};
			return catalogReply(await collectShares(width, ask, deadline));
		} catch (err) {
			rethrowForRpc(err);
		} finally {
			limiter.close();
		}
	}

	async randomCardsAsObjects(
		numCards: number,
		fields: string[],
		filterTreeJson?: string,
	): Promise<Record<string, unknown>[]> {
		return (await this.engine()).randomCardsAsObjects(numCards, fields, filterTreeJson);
	}

	/**
	 * Instrumented like search(), and for the reason search() already was: this
	 * is the most expensive invocation in the deployment (~200ms of CPU against
	 * 1-2ms warm) and working out WHY took hours of inference, because search
	 * reports whether it had to acquire its engine and this did not.
	 *
	 * `warm` is the datum, and it needs no clock: whether this isolate already
	 * held the store before acquiring. An expensive call with warm=true would
	 * rule out the store load outright — which is the answer nothing else here
	 * can give, since the load's own log line is emitted by another module and
	 * cannot be correlated per invocation.
	 *
	 * `acquireMs` measures I/O only. Workers freeze the clock during synchronous
	 * execution, so a 0 beside a large cpuTime is itself the finding: the time
	 * went to compute, not to KV.
	 *
	 * Logged only when it actually acquired, matching RemoteEngine.searchRpc —
	 * a warm call is the boring case and says nothing worth a log line.
	 */
	async randomCardsAsJson(
		numCards: number,
		fields: string[],
		shape: ResultShape,
		filterTreeJson?: string,
		tagSpellings?: WireTagSpellings,
	): Promise<EngineSerializedResult & Pick<SearchTelemetry, "tagCheck">> {
		const warm = tryGetLoadedEngine(this.label) !== null;
		const acquireStart = Date.now();
		const engine = await this.engine();
		const acquireMs = Date.now() - acquireStart;
		const answeredBuild = String(currentManifest(this.label)?.built_at ?? "");
		const result = await engine.randomCardsAsJson(numCards, fields, shape, filterTreeJson);
		if (!warm) {
			console.log(
				`[${this.label}] randomCardsAsObjects acquired its engine in ${acquireMs}ms (cold) for n=${numCards}`,
			);
		}
		return this.tagChecked(tagSpellings, Promise.resolve({ ...result, answeredBuild }));
	}

	// ── The Scryfall-compatible /cards/* surface ────────────────────────────────
	//
	// Instrumented EXACTLY like search/searchCardsAsJson: same telemetry, same shard rendezvous. That
	// is not symmetry for its own sake — mtg-seeker points at `/cards/*`, so this is the traffic the
	// deployment actually has to scale under. Bypassing `instrumented` would leave the shard
	// controller reading only `/search` depth and rate, and it would decline to open a shard while
	// `/cards/*` saturated the one it had.
	//
	// Every result is wrapped in an object because `instrumented` spreads its telemetry over the
	// return value, and a bare `null` (a genuine card miss) has nothing to spread onto.
	// RemoteEngine unwraps on the other side, so the Engine interface keeps the plain shapes.
	//
	// THERE IS NO SECOND ARCHIVE TO ATTACH. Generation 19 folded the `card-compat-*` residue into
	// the printing record, so a warm object is warm for `/cards/*` on exactly the terms it is warm
	// for `/search`: one archive, loaded once, no lazy attach and no first-card-request penalty.
	// This paragraph used to describe the opposite — a ~11.8MB residue attached on first `/cards/*`
	// use, costing ~250-350ms of CPU in front of the user once the relay tier (`shouldRelayScryfall`)
	// stopped hiding it behind a race. Both the relay and the residue are gone; the memory argument
	// that justified splitting them is in store-kv.ts's generation changelog.

	async scryfallSearch(
		opts: EngineSearchOptions,
		baseUrl: string,
		reportedShards?: number,
		pinnedPartitionCount?: number | { layout?: unknown },
	): Promise<EngineSerializedResult & SearchTelemetry> {
		const answer = this.instrumentedSearch(reportedShards, (engine) => {
			this.assertPinnedModulus(pinnedPartitionCount);
			return engine.scryfallSearch(opts, baseUrl);
		});
		return this.tagChecked(opts.tagSpellings, answer).catch(rethrowForRpc);
	}

	async scryfallCardById(
		scryfallId: string,
		baseUrl: string,
		reportedShards?: number,
	): Promise<ScryfallCardReply & SearchTelemetry> {
		return this.instrumented(reportedShards, async (engine) => ({
			card: await engine.scryfallCardById(scryfallId, baseUrl),
		}));
	}

	async scryfallCardByExternalId(
		namespace: string,
		externalId: number,
		baseUrl: string,
		reportedShards?: number,
	): Promise<ScryfallCardReply & SearchTelemetry> {
		return this.instrumented(reportedShards, async (engine) => ({
			card: await engine.scryfallCardByExternalId(namespace, externalId, baseUrl),
		}));
	}

	/** `setCode` is LAST so an isolate on the build before it (which never sends one) still lines
	 * up with this signature, and an object on that build ignores it from a newer isolate. */
	async scryfallFuzzyName(
		name: string,
		baseUrl: string,
		reportedShards?: number,
		setCode = "",
	): Promise<ScryfallFuzzyResult & SearchTelemetry> {
		return this.instrumented(reportedShards, (engine) => engine.scryfallFuzzyName(name, baseUrl, setCode));
	}

	/** `includeExtras` is LAST and optional, so either build pairs with the other during a rolling
	 * deploy: an object on the build before it ignores the argument and answers without extras. */
	async scryfallAutocomplete(
		prefix: string,
		limit: number,
		reportedShards?: number,
		includeExtras = false,
	): Promise<ScryfallNamesReply & SearchTelemetry> {
		return this.instrumented(reportedShards, async (engine) => ({
			names: await engine.scryfallAutocomplete(prefix, limit, includeExtras),
		}));
	}

	/**
	 * Backlog n15: which partitions `/cards/named?fuzzy=` must ask for this needle, planned for the
	 * WHOLE corpus from the names index beside this object's store (store.ts `namesFuzzyPlan`). A new
	 * method, so an object on the build before it fails the call and the router asks every partition.
	 * Throws where there is no index to plan from, likewise.
	 *
	 * x22: `own`, when the router sends it, asks for this object's OWN bundle in the same call, which
	 * it answers only when the plan names this object's partition (`own.partition`, as the router
	 * numbers them) or every partition — so the plan object is never asked twice, and a plan that
	 * leaves it out costs nothing more. LAST and optional, so either build pairs with the other during
	 * a rolling deploy: an object on the build before it ignores the argument and answers no bundle,
	 * and the router then asks for it as it always did.
	 */
	async scryfallNamedFuzzyPlan(
		folded: string,
		words: string[],
		reportedShards?: number,
		own?: NamedFuzzyOwnBundle,
	): Promise<NamedFuzzyPlanReply & SearchTelemetry> {
		return this.instrumented(reportedShards, async (engine) => {
			const plan = await namesFuzzyPlan(this.env, this.loadContext(), folded, words);
			const wanted = own !== undefined && (plan.everywhere || plan.partitions.includes(own.partition));
			if (!wanted || !engine.scryfallNamedFuzzyBundle) return plan;
			return { ...plan, bundle: await engine.scryfallNamedFuzzyBundle(folded, "", words, own.limit, own.baseUrl) };
		});
	}

	/**
	 * x48: `/cards/named?fuzzy=` asked of the partition the needle's name hint routes to — its own
	 * bundle, and, when that bundle does not rank the needle, the plan too (see NamedFuzzyRoutedReply).
	 * A ranked bundle is the hit path and does exactly the work `scryfallNamedFuzzyBundle` does; an
	 * unranked one is a typo, a miss or a hint the filter never held, where the router's next call was
	 * always the plan. A new method, so an object on the build before it fails the call and the
	 * router asks for the bundle and the plan separately, as it did. No names index: `plan` is null,
	 * likewise.
	 */
	async scryfallNamedFuzzyRouted(
		folded: string,
		words: string[],
		limit: number,
		baseUrl: string,
		reportedShards?: number,
	): Promise<NamedFuzzyRoutedReply & SearchTelemetry> {
		return this.instrumented(reportedShards, async (engine) => {
			if (!engine.scryfallNamedFuzzyBundle) throw new Error("named-fuzzy bundles come from a loaded store only");
			const bundle = await engine.scryfallNamedFuzzyBundle(folded, "", words, limit, baseUrl);
			if (bundle.exact.rank !== null) return { bundle, plan: null };
			try {
				return { bundle, plan: await namesFuzzyPlan(this.env, this.loadContext(), folded, words) };
			} catch (err) {
				// A build with no names index (CardNamesUnavailableError, by name: this module's tests
				// stand a partial store module in for the real one) is the quiet case.
				if (!(err instanceof Error && err.name === "CardNamesUnavailableError")) {
					console.warn(`[${this.label}] no fuzzy plan beside a routed bundle (the router asks for one): ${err}`);
				}
				return { bundle, plan: null };
			}
		});
	}

	/**
	 * n8: `/cards/autocomplete` for the WHOLE corpus from this one object — the build's card-names
	 * blob, not this partition's archive (store.ts autocompleteFromNames). A new method rather than a
	 * flag on scryfallAutocomplete, so an object on the build before it FAILS the call instead of
	 * answering from its own tenth of the names; the router then fans out.
	 */
	async scryfallAutocompleteNames(
		prefix: string,
		limit: number,
		reportedShards?: number,
		includeExtras = false,
	): Promise<ScryfallNamesReply & SearchTelemetry> {
		return this.instrumented(reportedShards, async () => ({
			names: await autocompleteFromNames(this.env, this.loadContext(), prefix, limit, includeExtras),
		}));
	}

	async scryfallExactName(
		folded: string,
		setCode: string,
		baseUrl: string,
		reportedShards?: number,
	): Promise<ScryfallCardReply & SearchTelemetry> {
		return this.instrumented(reportedShards, async (engine) => ({
			card: await engine.scryfallExactName(folded, setCode, baseUrl),
		}));
	}

	/** The name route's probe — see ExactNameProbe. */
	async scryfallExactNameProbe(
		folded: string,
		setCode: string,
		baseUrl: string,
		reportedShards?: number,
	): Promise<{ probe: ExactNameProbe } & SearchTelemetry> {
		return this.instrumented(reportedShards, async (engine) => {
			if (!engine.scryfallExactNameProbe) throw new Error("exact-name probes come from a loaded store only");
			return { probe: await engine.scryfallExactNameProbe(folded, setCode, baseUrl) };
		});
	}

	/** `/cards/named?fuzzy=`'s three stages in one reply — see NamedFuzzyBundle. */
	async scryfallNamedFuzzyBundle(
		folded: string,
		setCode: string,
		words: string[],
		limit: number,
		baseUrl: string,
		reportedShards?: number,
	): Promise<{ bundle: NamedFuzzyBundle } & SearchTelemetry> {
		return this.instrumented(reportedShards, async (engine) => {
			if (!engine.scryfallNamedFuzzyBundle) throw new Error("named-fuzzy bundles come from a loaded store only");
			return { bundle: await engine.scryfallNamedFuzzyBundle(folded, setCode, words, limit, baseUrl) };
		});
	}

	async scryfallExactNameRank(
		folded: string,
		setCode: string,
		reportedShards?: number,
	): Promise<{ rank: NameRank | null } & SearchTelemetry> {
		return this.instrumented(reportedShards, async (engine) => ({
			rank: await engine.scryfallExactNameRank(folded, setCode),
		}));
	}

	async scryfallNamesContaining(
		words: string[],
		setCode: string,
		limit: number,
		baseUrl: string,
		reportedShards?: number,
	): Promise<ScryfallCardsReply & SearchTelemetry> {
		return this.instrumented(reportedShards, async (engine) => ({
			cards: await engine.scryfallNamesContaining(words, setCode, limit, baseUrl),
		}));
	}

	async scryfallFirstOfEach(
		filterTreeJsons: string[],
		baseUrl: string,
		reportedShards?: number,
	): Promise<ScryfallMaybeCardsReply & SearchTelemetry> {
		return this.instrumented(reportedShards, async (engine) => ({
			cards: await engine.scryfallFirstOfEach(filterTreeJsons, baseUrl),
		}));
	}

	/**
	 * A whole collection batch against this partition — see Engine.scryfallCollectionBatch.
	 *
	 * x47: `located`, beside the packet, when the batch names routed names (`batch.locate`) and this
	 * store's reply does not settle some of them: for those, the partitions that hold the name, from
	 * the names index beside this store (store.ts `namesExactHolders`). `names` are positions into the
	 * batch's names, `holders` their partitions in the same order. A batch whose routed names all
	 * settle — every deck list of real names — reads the packet's header and nothing else: the index
	 * is not loaded for it. No index, no `located`; the router then asks every partition, as before.
	 *
	 * `(batch, baseUrl, reportedShards)`. The third position once carried the batch's `?q=` scope and
	 * the count came fourth; the scope went on 2026-10-08 and its place was retired over three
	 * deploys on 2026-10-09, because a deploy replaces Workers and engine objects separately and each
	 * build calls the other for a while: (1) ebf29e5c — this object read the count from either
	 * position; (2) e0ccda14 — the Worker sent it third; (3) this — the fourth position is gone. An
	 * isolate older than step 2 would land `null` here and report a width of 1; none can be running.
	 */
	async scryfallCollectionBatch(
		batch: CollectionBatch,
		baseUrl: string,
		reportedShards?: number,
	): Promise<{ packet: Uint8Array; located?: CollectionLocated; answeredFrom: CollectionSource } & SearchTelemetry> {
		// `typeof`, not `??`: anything that is not a number is no width.
		const width = typeof reportedShards === "number" ? reportedShards : undefined;
		return this.instrumented(width, async (engine) => {
			const packet = collectionPacketOf(engine, batch, baseUrl);
			// x58: which store and code wrote the packet, read in the packet's own turn — nothing is
			// awaited between the two, so a swap cannot name a build the packet was not read from.
			// The route keeps the answer in the colo's cache only if this is the build it is pinned to.
			const answeredFrom: CollectionSource = {
				build: String(currentManifest(this.label)?.built_at ?? ""),
				commit: BUILD_COMMIT,
			};
			// The packet is the answer; where a name lives is a hint for the router's next round, and
			// must never cost the batch its reply.
			let located: CollectionLocated | null = null;
			try {
				located = await this.locateUnsettled(batch, packet);
			} catch (err) {
				console.warn(`[${this.label}] routed names not located (the router asks every partition): ${err}`);
			}
			return located === null ? { packet, answeredFrom } : { packet, located, answeredFrom };
		});
	}

	private async locateUnsettled(batch: CollectionBatch, packet: Uint8Array): Promise<CollectionLocated | null> {
		if (!batch.locate || batch.locate.length === 0) return null;
		const { ranks, present } = collectionPacketRanks(packet);
		const names = batch.locate
			.filter(({ at, hint }) => !nameReplySettles(hint, ranks[at] ?? null, present?.[at] ?? false))
			.map(({ at }) => at)
			.filter((at) => batch.names[at] !== undefined);
		if (names.length === 0) return null;
		const found = await namesExactHolders(
			this.env,
			this.loadContext(),
			names.map((at) => (batch.names[at] as { folded: string }).folded),
		);
		return found === null ? null : { builtAt: found.builtAt, names, holders: found.holders };
	}

	// ── The two-phase gather (plan B5, CARD-PARTITIONING §6) ──────────────────────
	//
	// A partitioned search cannot be answered by one object — the global order is
	// scattered across N archives — and the ~N × 650KB interleave is exactly the
	// splice this codebase has twice exiled from isolates to Durable Objects. So
	// the ISOLATE sends one request to a gather partition (spread by
	// gatherPartitionOf), and THIS object coordinates: phase-1 searchKeys to its
	// N-1 siblings plus its own store, a bytewise merge, phase-2 fetchRows to the
	// owning partitions, and the reassembly — all inside the DO's 30s budget. The
	// order-sensitive machinery lives in gather.ts, where it is testable without
	// a Durable Object; this section is only the wiring.
	//
	// Riders come from the GATHER object alone — the isolate made one RPC and the
	// autoscaler reasons about replicas, not partitions — and sibling calls are
	// plain RPCs that deliberately do not feed the rendezvous.

	/**
	 * Phase 1, served to a sibling gather: this partition's page of opaque sort
	 * keys, plus the identity facts the protocol pins on. A cold object LOADS
	 * here — `engine()` is the same acquisition every RPC does.
	 *
	 * `inlineRows` is the gather's request to carry the first N entries' ROWS back
	 * in the same reply, which is what removes the phase-2 RPC on the common page
	 * (see gather.ts's inlineRowBudget). Defaulted to 0 so an object still running
	 * the previous build during a rolling deploy — or any caller that predates the
	 * argument — gets exactly the old keys-only behaviour.
	 *
	 * `shaping` names what those rows ARE — row JSON, or card objects the engine
	 * writes itself — and the reply echoes it, which is how a gather tells this
	 * build's answer from a sibling still on the one before (no `shape` at all).
	 * Defaulted to rows for the same rolling-deploy reason as `inlineRows`.
	 *
	 * `shaping.accept` lets this object answer a large card packet compressed; the reply then says so
	 * (`encoding`, reply-lz4.ts). Nobody who does not send it is ever answered that way.
	 *
	 * `shaping.sample` asks for a sample of the keys instead of a page of them, and `shaping.ranks`
	 * for the keys at some ranks of it (deep-page.ts); the reply says which of the two it is.
	 *
	 * `shaping.carry` asks for rows from the middle of the answer beside its keys (next-page.ts). The
	 * keys are the same with or without it, and rows that cannot be read are left for fetchRows.
	 */
	async searchKeys(
		opts: EngineSearchOptions,
		inlineRows = 0,
		shaping: RowShaping = ROWS_SHAPING,
	): Promise<SearchKeysReply> {
		// Date.now() advances only across I/O in Workers, which is what a load spends; a warm
		// object reports 0.
		const acquireStart = Date.now();
		// Asked before the acquisition, which is what makes it an answer (SearchKeysReply.warm).
		const warm = opts.measureGather === true ? tryGetLoadedEngine(this.label) !== null : undefined;
		// What the gather's router vouched, passed on by its coordinator (store-vouch.ts).
		await this.engine(opts.vouchedBuild);
		const acquireMs = Date.now() - acquireStart;
		const ops = gatherOps(this.label);
		if (!ops) rethrowForRpc(new EngineUnavailableError(`${this.label} acquired an engine but holds no store`));
		const keys = (): Pick<SearchKeysReply, "packed" | "encoding" | "sampled" | "ranked" | "carried"> => {
			const { sample, ranks, carry } = shaping;
			if (sample) {
				return sampleKeys((limit, at, few) => ops.queryKeyRanks({ ...opts, offset: 0, limit }, at, few), sample);
			}
			if (ranks) {
				return { packed: ops.queryKeyRanks({ ...opts, offset: 0, limit: ranks.keys }, ranks, 0), ranked: true };
			}
			const encode = (packet: Uint8Array) => replyLz4(this.label).encode(packet);
			const packed = ops.queryKeys(opts, inlineRows, shaping);
			if (carry === undefined) return encodeReply(packed, inlineRows, shaping, encode);
			try {
				const partition = parseEngineName(this.label)?.partition;
				const fetch = (vpids: number[]) => ops.fetchRows(vpids, opts.fields, shaping);
				const carried = carryRows(carry, partition, ops.storeKey, packed, fetch, encode);
				return carried === undefined ? { packed } : { packed, carried };
			} catch (err) {
				console.warn(`[${this.label}] sending keys without the next page's rows: ${err}`);
				return { packed };
			}
		};
		return {
			...keys(),
			storeKey: ops.storeKey,
			sortKeyVersion: ops.sortKeyVersion(),
			shape: shaping.shape,
			acquireMs,
			...(warm === undefined ? {} : { warm }),
		};
	}

	/**
	 * This partition's scores-bearing fuzzy candidates — phase 1 of the
	 * cross-partition FLOOR/LEAD race (the {status, card} answer cannot carry
	 * scores, so racing it globally was impossible; see PartitionedEngine's
	 * scryfallFuzzyName for the exact rule these feed).
	 */
	async fuzzyCandidates(name: string, setCode = ""): Promise<{ candidates: FuzzyCandidateWire[] }> {
		await this.engine();
		const ops = gatherOps(this.label);
		if (!ops) rethrowForRpc(new EngineUnavailableError(`${this.label} acquired an engine but holds no store`));
		return { candidates: ops.fuzzyCandidates(name, setCode) };
	}

	/**
	 * Phase 2: rows for vpids THIS partition's phase-1 keys named, in caller
	 * order. `storeKey` pins the generation — vpids are meaningless against any
	 * other archive, so a swapped object errors loudly rather than answering
	 * from different rows (the gather re-runs against the newer generation).
	 *
	 * With `shaping`, the reply is the framed row packet in that shape and says
	 * so. WITHOUT it — a coordinator still on the previous build — the reply is
	 * the JSON array of row objects that build parses, and carries no `shape`
	 * key at all: "present" must mean "framed", exactly.
	 *
	 * `measure` comes from a measured gather's coordinator alone: the reply then says what this
	 * object's store was before the call, and what loading it took (gather-telemetry.ts).
	 */
	async fetchRows(
		vpids: number[],
		fields: string[],
		storeKey: string,
		shaping?: RowShaping,
		measure?: boolean,
	): Promise<FetchRowsReply> {
		const before = measure === true ? { at: Date.now(), warm: tryGetLoadedEngine(this.label) !== null } : null;
		await this.engine();
		const acquired = before === null ? {} : { warm: before.warm, acquireMs: Date.now() - before.at };
		const ops = gatherOps(this.label);
		if (!ops) rethrowForRpc(new EngineUnavailableError(`${this.label} acquired an engine but holds no store`));
		if (ops.storeKey !== storeKey) {
			throw new Error(`generation mismatch: rows asked from ${storeKey} but ${this.label} serves ${ops.storeKey}`);
		}
		if (shaping === undefined) {
			return { rowsBytes: joinJsonArray(decodeRowPacket(ops.fetchRows(vpids, fields, ROWS_SHAPING))) };
		}
		return { rowsBytes: ops.fetchRows(vpids, fields, shaping), shape: shaping.shape, ...acquired };
	}

	/** One client per partition: this object's own store served locally, every
	 * sibling over RPC. Names derive from THIS object's label (siblingStub), so
	 * a gather fans out within its own region and replica — and only a call that is LATE is also
	 * sent to the neighbour region's copy of the partition (x55, below).
	 *
	 * `cold` is the manifest gatherWidth found while this object's own store is not loaded: where the
	 * placement block (which region is the neighbour, and its name generation) comes from until it is. */
	private partitionClients(
		count: number,
		trace: SiblingCallTiming[],
		cold: StoreManifest | null = null,
		// x44: at most six sibling calls outstanding per gather — see sibling-limit.ts. One limiter
		// for both phases of the gather these clients serve (and for a split gather's call to its
		// own second invocation, which is passed the same one: see fullGatherClients).
		limiter: SiblingLimiter = new SiblingLimiter(this.siblingLoad),
		/** Counts these clients' calls when the gather is measured; null and nothing below is. */
		tally: CallTally | null = null,
	): PartitionClient[] {
		const counted = <S, R>(rpc: (stub: S) => Promise<R>) => tally?.counted(rpc) ?? rpc;
		const sent = <S, R>(rpc: (stub: S) => Promise<R>) => tally?.sent(rpc) ?? rpc;
		// fetchRows' last argument, which an unmeasured call does not have at all.
		const measure: [] | [true] = tally ? [true] : [];
		// x53: a call still out when its phase's other calls have long answered is sent once more —
		// see sibling-hedge.ts. One phase per method: the calls judged against each other.
		const phases = { searchKeys: new HedgePhase(), fetchRows: new HedgePhase() };
		// x55: what this isolate already knows about each sibling (awake? is this isolate's path the
		// stuck one?), the build this region's phase-1 answers name, and which partitions' keys the
		// neighbour supplied.
		const memory = siblingMemoryOf(this.label);
		const pinned = new PhaseBuild();
		const keysFromNeighbour = new Set<number>();
		const ownBuild = () => {
			const built = String(currentManifest(this.label)?.built_at ?? "");
			return built === "" ? undefined : built;
		};
		type SiblingStub = {
			searchKeys(opts: EngineSearchOptions, inlineRows: number, shaping: RowShaping): Promise<SearchKeysReply>;
			fetchRows(
				vpids: number[],
				fields: string[],
				storeKey: string,
				shaping: RowShaping,
				measure?: boolean,
			): Promise<FetchRowsReply>;
			notifyPublish(manifest?: StoreManifest): Promise<{ swapped: boolean; shards: number }>;
		};
		/**
		 * x55: the same call to partition `p`'s object in the NEIGHBOUR region, resolved only when a
		 * hedge is due. The region, the shard-0 name and the stub are the ones the Worker's own hedge
		 * of a slow engine call uses (index.ts resolveEngine: hedgeRegionFor, generationOf,
		 * placeEngineStub) — one naming scheme, one code path. placeEngineStub passes that region's
		 * own hint, so were the object ever created by this call it would be created THERE, not near
		 * this object; in practice the neighbour's own traffic and the publish fan-out made it long
		 * ago. One attempt, bounded like any sibling call; its failure is not this gather's.
		 */
		const neighbourCall =
			<R>(
				p: number,
				what: string,
				call: (stub: SiblingStub) => Promise<R>,
				refuse: (reply: R) => string | null,
			): (() => CrossTarget<R> | null) =>
			() => {
				const manifest = currentManifest(this.label) ?? cold;
				const neighbour = manifest ? hedgeNeighbourOf(this.label, manifest.placement) : null;
				if (!neighbour) return null;
				const { region, generation } = neighbour;
				const placement = manifest?.placement;
				return {
					region,
					send: () =>
						withDeadline(
							Promise.resolve().then(() =>
								call(placeEngineStub(this.env, region, 0, p, generation, placement) as unknown as SiblingStub),
							),
							SIBLING_CALL_DEADLINE_MS,
							`${what} (${region})`,
						),
					refuse,
				};
			};
		/**
		 * One sibling call, in a limiter slot, hedged if it is late, and timed for the gather's stall
		 * verdict (gather-health.ts) from the moment it is SENT — the phase starts its clock inside the
		 * slot, so a call's wait for a slot is not counted as the call being late — to the moment the
		 * gather had its answer. The clock moves across the call's I/O, which is exactly what is
		 * measured, and `send` starts synchronously, as the limiter's own contract requires. A hedge
		 * takes a slot like any other call, at the head of the line; one no longer wanted when its
		 * slot comes up is not sent.
		 *
		 * `hedging` is what x55 adds for a call to this region's own sibling: the neighbour's copy,
		 * and what its answer teaches (`heard`). Null for a call that is not one — then it is hedged
		 * as x53 hedged it, by a second `send`.
		 *
		 * `send` is told how to ask whether its answer is still wanted, which it is not once the gather
		 * is over OR has this call's answer: a call that lost to its hedge and then fails is not sent
		 * again, for keys nobody reads and past the time its room is counted for (KEY_LEASE_MS).
		 */
		const timed = async <R>(
			partition: number,
			method: SiblingCallTiming["method"],
			send: (wanted: () => boolean) => Promise<R>,
			acquireMsOf: (reply: R) => number,
			hedging: { cross: () => CrossTarget<R> | null; heard?: (reply: R) => void } | null,
		): Promise<R> => {
			const measured = tally?.call(partition, method);
			let answered = false;
			const call = await phases[method].run(
				() => send(() => !answered && !limiter.closed),
				(task) => limiter.run(task, false, measured?.started),
				hedging === null
					? { scheduleHedge: (task) => limiter.run(task, true) }
					: {
							mayBeWaking: () => memory.mayBeWaking(partition, Date.now()),
							cooling: () => memory.cooling(partition, Date.now()),
							cross: hedging.cross,
							free: () => limiter.free,
							// The other gathers this object is coordinating: at SIBLING_HEDGE_BUSY_GATHERS a
							// late sibling is queued behind them all, and is asked of the neighbour instead.
							// (A split gather's second invocation is not counted in inFlightGathers, so
							// there this reads one low — the coordinating invocation is counted.)
							gathersAlongside: () => Math.max(0, this.inFlightGathers - 1),
							scheduleHedge: (task) => limiter.run(task, true),
							onOriginal: (outcome) => {
								if (!outcome.ok) return;
								memory.answered(partition, Date.now(), Math.max(0, outcome.ms - acquireMsOf(outcome.value)));
								hedging.heard?.(outcome.value);
							},
						},
			);
			answered = true;
			// Never sent: there is nothing to time, and no sibling to hold it against.
			if (!call.ok && call.error instanceof GatherAbandonedError) throw call.error;
			const acquireMs = call.ok ? acquireMsOf(call.value) : 0;
			const { hedge } = call;
			measured?.settled(call.ok, call.ms, hedge);
			// Cooling: the neighbour answered for this region's sibling, which was later still — two in
			// a row and its calls go to the neighbour at the cooling floor (SiblingMemory.cooling).
			if (hedging !== null && hedge?.cross?.won) memory.rescued(partition, Date.now());
			// x100: the gather went around partition `partition` — evidence for the nightly's judge
			// (engine-health.ts), one row, sampled past a day's budget.
			if (hedge?.won === "hedge") noteHealth(this.ctx.storage, { around: partition });
			if (hedge) console.warn(siblingHedgeLine(this.label, partition, method, { ms: call.ms, hedge }, acquireMs));
			trace.push({ partition, method, ms: call.ms, acquireMs, failed: !call.ok, ...(hedge ? { hedge } : {}) });
			if (!call.ok) throw call.error;
			if (method === "searchKeys") {
				if (hedge?.cross?.won) keysFromNeighbour.add(partition);
				else keysFromNeighbour.delete(partition);
			}
			return call.value;
		};
		const own = parseEngineName(this.label)?.partition;
		const builtAt = Date.now();
		const where = () =>
			`coordinator=${this.label} gather_ms=${Date.now() - builtAt} gather_open=${limiter.open} ` +
			`gather_queued=${limiter.queued} object_open=${this.siblingLoad.open} object_queued=${this.siblingLoad.queued}`;
		// The gather is over: nothing queued, hedged or retried for it goes out any more.
		const abandon = () => limiter.close();
		return Array.from({ length: count }, (_, p) => {
			if (p === own) {
				// The gather's OWN partition answers in-process, so inlining its rows would only
				// move bytes it already holds. Asking for none keeps that work off the local path
				// and leaves those page slots to the (free, local) fetchRows call.
				return {
					who: { partition: p, local: true },
					abandon,
					searchKeys: (opts: EngineSearchOptions, _inlineRows: number, shaping: RowShaping) =>
						this.searchKeys(opts, 0, shaping),
					fetchRows: (vpids: number[], fields: string[], storeKey: string, shaping: RowShaping) =>
						this.fetchRows(vpids, fields, storeKey, shaping, ...measure),
					// The gather's straggler remedy, on this object: the same KV-manifest refresh a
					// publish notify performs, minus the manifest in hand.
					refresh: async () => {
						await this.notifyPublish();
					},
				};
			}
			const connect = (): SiblingStub => {
				// x100: partition p's object under the manifest this object serves — the nightly may have
				// moved the name to a new epoch (engine-moves.ts), and the Worker resolves it the same way.
				const placement = (currentManifest(this.label) ?? cold)?.placement;
				const s = siblingStub(this.env, this.label, p, placement) as unknown as SiblingStub | null;
				if (!s) throw new Error(`${this.label} cannot derive its partition-${p} sibling's name`);
				return s;
			};
			const stub = connect();
			const ahead = new CarryCalls(ISOLATE_KEYS);
			return {
				who: { partition: p, local: false },
				abandon,
				searchKeys: (opts: EngineSearchOptions, inlineRows: number, shaping: RowShaping, onSent?: SentObserver) => {
					// Each call as it is sent, whichever region it goes to and whether or not it is waited for.
					const keys = (s: SiblingStub) =>
						tellSent(
							ahead.send(shaping, (asked) => s.searchKeys(opts, inlineRows, asked)),
							onSent,
						);
					return timed(
						p,
						"searchKeys",
						(wanted) => siblingCall(`partition-${p} searchKeys`, connect, counted(keys), where, wanted),
						(reply) => reply.acquireMs ?? 0,
						{
							// The neighbour's keys stand in for this sibling's only from the build this
							// region's answers are pinned to, in the shape asked — see PhaseBuild.
							cross: neighbourCall(p, `partition-${p} searchKeys`, sent(keys), (reply) =>
								reply.shape !== shaping.shape
									? `${reply.shape ?? "unshaped"} rows where ${shaping.shape} was asked`
									: pinned.refuse(reply, ownBuild()),
							),
							heard: (reply) => pinned.note(reply),
						},
					);
				},
				fetchRows: (vpids: number[], fields: string[], storeKey: string, shaping: RowShaping) => {
					const rows = (s: SiblingStub) => s.fetchRows(vpids, fields, storeKey, shaping, ...measure);
					const here = (wanted: () => boolean) =>
						siblingCall(`partition-${p} fetchRows`, connect, counted(rows), where, wanted);
					// `storeKey` is the archive phase 1 pinned, and an object holding any other refuses
					// the call itself — so the neighbour's rows are that archive's rows or an error.
					const cross = neighbourCall(p, `partition-${p} fetchRows`, sent(rows), (reply) =>
						reply.shape === shaping.shape ? null : `${reply.shape ?? "unshaped"} rows where ${shaping.shape} was asked`,
					);
					// The keys were the neighbour's because this region's sibling was not answering, so
					// the rows those keys name are asked of the neighbour too: it is known to hold the
					// pinned archive (this region's sibling, unheard, may be a build behind and would
					// refuse), and the call to it is not the one that just stalled. Any failure there
					// falls back to this region's sibling, as if the neighbour had never been asked.
					const there = keysFromNeighbour.has(p) ? cross() : null;
					if (there) {
						const elsewhere = (wanted: () => boolean) =>
							there
								.send()
								.then((reply) => {
									const refused = there.refuse?.(reply) ?? null;
									if (refused !== null) throw new Error(refused);
									return reply;
								})
								.catch((err) => (wanted() ? here(wanted) : Promise.reject(err)));
						return timed(p, "fetchRows", elsewhere, () => 0, null);
					}
					return timed(p, "fetchRows", here, () => 0, { cross });
				},
				refresh: async () => {
					const { swapped } = await stub.notifyPublish();
					console.warn(
						`[${this.label}] gather refreshed straggler partition ${p}: ${swapped ? "swapped" : "already current"}`,
					);
				},
			};
		});
	}

	/**
	 * A full gather's clients — split when more of its siblings may be waking than one wave of calls
	 * holds (sibling-split.ts): five siblings asked here, the rest by ONE call to this object's own
	 * second invocation (searchKeysGroup), which has six calls of its own to send them with. That
	 * call takes a slot of THIS gather's limiter like any sibling call; nothing else changes.
	 */
	private fullGatherClients(
		width: number,
		trace: SiblingCallTiming[],
		cold: StoreManifest | null,
		tally: CallTally | null,
	): PartitionClient[] {
		const limiter = new SiblingLimiter(this.siblingLoad);
		const clients = this.partitionClients(width, trace, cold, limiter, tally);
		// Only a COLD coordinator splits (`cold` is the manifest it found with no store loaded): it was
		// idle long enough to be evicted, and every full gather asks every partition, so its siblings
		// most likely were too. A warm coordinator's memory says little about siblings it has only been
		// a sibling beside — the region's gathers are spread over twelve coordinators by query text —
		// and a split it did not need would be one more Durable Object request for nothing.
		if (cold === null) return clients;
		const memory = siblingMemoryOf(this.label);
		const now = Date.now();
		const plan = planSplit(width, parseEngineName(this.label)?.partition, (p) => memory.mayBeWaking(p, now));
		if (plan === null) return clients;
		console.log(
			`[${this.label}] split gather: ${plan.direct.length} siblings asked here, ${plan.grouped.length} by its second ` +
				`invocation (${plan.waking} of ${width - 1} may be waking)`,
		);
		type SelfStub = {
			searchKeysGroup(
				opts: EngineSearchOptions,
				inlineRows: number,
				shaping: RowShaping,
				partitions: number[],
				width: number,
			): Promise<SearchKeysGroupReply>;
		};
		const connect = () => ownStub(this.env, this.ctx.id) as unknown as SelfStub;
		const ahead = new CarryCalls(ISOLATE_KEYS, plan.grouped.length);
		return splitClients(
			clients,
			plan.grouped,
			(opts, inlineRows, shaping, onSent) => {
				// The shape and base URL alone: a gather's shaping also carries its `reshape` function,
				// which a partition never reads (store.ts queryKeys) and an RPC would turn into a stub.
				// `accept` goes along, and the group's compressed replies come back as they were sent.
				const asked = {
					shape: shaping.shape,
					baseUrl: shaping.baseUrl,
					...(shaping.accept === undefined ? {} : { accept: shaping.accept }),
					...(shaping.sample === undefined ? {} : { sample: shaping.sample }),
					...(shaping.ranks === undefined ? {} : { ranks: shaping.ranks }),
					...(shaping.carry === undefined ? {} : { carry: shaping.carry }),
				};
				const group = (self: SelfStub) =>
					tellSent(
						ahead.send(asked, (ask) => self.searchKeysGroup(opts, inlineRows, ask, plan.grouped, width)),
						onSent,
					);
				const relay = tally?.relayCall(group);
				const reply = limiter.run(
					() =>
						siblingCall(
							`grouped searchKeys (${plan.grouped.join(",")})`,
							connect,
							relay?.rpc ?? group,
							undefined,
							() => !limiter.closed,
						),
					false,
					relay?.started,
				);
				return relay ? reply.then(relay.answered) : reply;
			},
			(entry) => {
				if (entry.timing) trace.push(entry.timing);
				if (entry.ok) tally?.relayed(entry.partition, replyBytes(entry.reply));
			},
		);
	}

	/**
	 * The second invocation of a split gather (sibling-split.ts): ask `partitions` — siblings of this
	 * object, never itself — for their phase-1 keys exactly as the gather would have, through a
	 * gather's own clients (limiter, hedges, neighbour, retry), and hand back each reply with the
	 * timing this invocation measured. Called only by this object's own coordinating invocation.
	 *
	 * Refuses a width this object does not gather at, or a partition outside it: the caller then asks
	 * every partition itself.
	 */
	async searchKeysGroup(
		opts: EngineSearchOptions,
		inlineRows: number,
		shaping: RowShaping,
		partitions: number[],
		width: number,
	): Promise<SearchKeysGroupReply> {
		const own = parseEngineName(this.label)?.partition;
		const { width: here, manifest } = await this.gatherWidth();
		if (here !== width || partitions.some((p) => !Number.isInteger(p) || p < 0 || p >= width || p === own)) {
			rethrowForRpc(
				new Error(`${this.label} gathers at ${here} partitions; cannot ask ${partitions.join(",")} of ${width}`),
			);
		}
		const trace: SiblingCallTiming[] = [];
		const tally = opts.measureGather === true ? new CallTally() : null;
		const clients = this.partitionClients(width, trace, manifest, undefined, tally);
		const asked = new PhaseOneCalls();
		const replies = asked.collector();
		// The gather has room for the rows this hands back. They come here first, and are here still as
		// they are copied to it: room of this invocation's own, or it asks for keys alone.
		const ahead = shaping.carry ? ISOLATE_KEYS.spare(carriedBytes(partitions.length)) : null;
		const ask = ahead === null ? keysAlone(shaping) : shaping;
		const settled = await Promise.allSettled(
			partitions.map((p, i) =>
				asked.issue((sent) => (clients[p] as PartitionClient).searchKeys(opts, inlineRows, ask, sent), replies, i),
			),
		);
		const answered = [...replies];
		for (const client of clients) client.abandon?.();
		// A call that was hedged around, or given up on, is still out when this has answered, and its keys
		// come to this isolate. The gather's own room goes back with this answer; this is for those, at
		// what was asked of each: the replies that came say nothing of the ones that did not.
		asked.charge(ISOLATE_KEYS.hold(asked.out * keyBytes(keysAsked(opts, shaping))));
		// The rows beside them keep what they need of the room taken above, so this cannot add to it.
		if (ahead !== null) {
			ahead.release();
			asked.charge(ISOLATE_KEYS.hold(carriedBytes(Math.min(asked.out, partitions.length)), null, true));
		}
		asked.end();
		return {
			calls: settled.map((outcome, i): GroupedKeys => {
				const partition = partitions[i] as number;
				const timing = trace.find((t) => t.partition === partition && t.method === "searchKeys") ?? null;
				return outcome.status === "fulfilled"
					? { partition, ok: true, reply: answered[i] as SearchKeysReply, timing }
					: { partition, ok: false, error: String(outcome.reason), timing };
			}),
			...(tally ? { measure: tally.groupMeasure() } : {}),
		};
	}

	/**
	 * Both phases, started BEFORE this object has its own store (see instrumentedGather).
	 *
	 * The fan-out needs only the partition COUNT, and that is known without loading anything: from
	 * the loaded store when there is one, else the manifest the publisher pushed into this object's
	 * storage, else KV's (colo-cached). Once the gather has run, this object's own partition has
	 * loaded as one of its clients, and the count is checked against the manifest it ACTUALLY
	 * loaded — a pushed record can be a build behind, and a repartition between the two would
	 * otherwise answer from the wrong set of partitions. On a disagreement the gather re-runs at the
	 * loaded width; pinGeneration already refuses mixed builds within one run.
	 *
	 * A gather that cannot find its width at all is refused loudly: answering from one partition
	 * and reporting it as the whole corpus is the failure mode with no symptom.
	 */
	private async gatherRun(
		listedOpts: EngineSearchOptions,
		shaping: GatherShaping,
	): Promise<GatheredPage & { gathered: number; gatherReport?: string }> {
		const trace: SiblingCallTiming[] = [];
		const started = Date.now();
		const meter = listedOpts.measureGather === true ? new GatherMeter(tryGetLoadedEngine(this.label) !== null) : null;
		if (isolateFirstGatherAt === 0) isolateFirstGatherAt = started;
		this.inFlightGathers += 1;
		try {
			const page = await this.gatherPasses(listedOpts, shaping, trace, meter);
			return meter ? { ...page, gatherReport: meter.report() } : page;
		} catch (err) {
			// The gather itself may have refused the page (gather.ts roomFor).
			rethrowForRpc(err);
		} finally {
			this.inFlightGathers -= 1;
			this.noteGather(trace, started);
		}
	}

	/**
	 * x45: judge the gather that just ended by its sibling calls, and say so when it was slow.
	 *
	 * A gather whose sibling calls STALLED — some delivered a second or three late while the rest
	 * took milliseconds — counts against this object; two in a row and it stops coordinating
	 * sheddable gathers for a period (fetch, above), so callers reach the neighbour region through
	 * their failover in milliseconds rather than through the hedge after ENGINE_HEDGE_MS. A failed
	 * gather is judged like any other: what its calls took is the evidence either way.
	 */
	private noteGather(trace: SiblingCallTiming[], started: number): void {
		const now = Date.now();
		const totalMs = now - started;
		const verdict = stallOf(trace);
		const health = gatherHealthOf(this.label);
		const refused = health.shed;
		const period = health.note(verdict.stalled, now);
		if (period !== null) {
			console.warn(
				`[${this.label}] shedding gathers for ${period}ms: ${health.streak} gathers in a row had sibling calls ` +
					`delivered late (period ${health.periods}${refused ? `, ${refused} refused in the last one` : ""}); ` +
					`callers fail over to their neighbour region`,
			);
		}
		if (verdict.stalled === true || totalMs >= SLOW_GATHER_LOG_MS || trace.some((c) => c.hedge)) {
			console.warn(
				slowGatherLine(this.label, totalMs, trace, verdict, health, now, {
					inFlight: this.inFlightGathers,
					isolateAgeMs: now - isolateFirstGatherAt,
					holds: residentEngineLabels(),
				}),
			);
		}
	}

	/** The gather itself: listed, named, or every partition — see gatherRun. */
	private async gatherPasses(
		listedOpts: EngineSearchOptions,
		shaping: GatherShaping,
		trace: SiblingCallTiming[],
		meter: GatherMeter | null,
	): Promise<GatheredPage & { gathered: number }> {
		const listed = await this.gatherListed(listedOpts, shaping, trace, meter);
		if (listed !== null) return listed;
		const { gatherPartitions: _, ...opts } = listedOpts;
		const named = await this.gatherNamed(opts, shaping, trace, meter);
		if (named !== null) return named;
		const { width, manifest } = await this.gatherWidth(meter);
		// Nothing awaits between this and the fan-out below: the growth must land before any
		// sibling call is issued, not merely before the load (see reserveOwnStore).
		if (manifest) this.reserveOwnStore(manifest, width);
		const tally = meter?.tally ?? null;
		const clients = this.fullGatherClients(width, trace, manifest, tally);
		// The check below, early enough that a compressed reply from the wrong width is never decoded.
		const stillWanted = async () => {
			await this.engineForGather(meter);
			return currentManifest(this.label)?.partition_count === width;
		};
		let page = await runTwoPhase(clients, opts, { ...shaping, stillWanted }, undefined, meter);
		// Free when the fan-out included this partition, which it always does at a correct width.
		await this.engineForGather(meter);
		const loaded = currentManifest(this.label);
		if (!loaded || !isPartitionedManifest(loaded)) {
			rethrowForRpc(
				new EngineUnavailableError(
					`${this.label} cannot gather: its loaded store reports ` +
						`${loaded ? `manifest ${loaded.store_key} with no partition_count` : "no manifest at all"}. ` +
						`Answering from one partition would silently return a fraction of the corpus.`,
				),
			);
		}
		const loadedWidth = loaded.partition_count as number;
		// `discarded` on its own too: the store may have moved back since, and that is still no page.
		if (page.discarded || loadedWidth !== width) {
			console.warn(
				`[${this.label}] gathered across ${width} partitions but loaded a ${loadedWidth}-wide store; re-running`,
			);
			const wider = this.partitionClients(loadedWidth, trace, null, undefined, tally);
			const again = await runTwoPhase(wider, opts, shaping, undefined, meter);
			page = { ...again, acquireMs: Math.max(page.acquireMs, again.acquireMs) };
			return { ...page, gathered: loadedWidth };
		}
		return { ...page, gathered: width };
	}

	/**
	 * Backlog y1: a search restricted to a list of cards, gathered from only the partitions the router
	 * found them in (`opts.gatherPartitions`, card-restriction.ts) — or null, and every partition is
	 * asked: no list, a malformed one, or partitions that answered from another build than the one
	 * whose routing filter and modulus chose them (a publish in between).
	 *
	 * THE PAGE IS THE FULL GATHER'S, byte for byte, by gatherNamed's argument: every partition left
	 * out holds no row of the query, so it would have contributed an empty key stream, and
	 * `runTwoPhase` sees the rest in the same relative (ascending) order.
	 */
	private async gatherListed(
		opts: EngineSearchOptions,
		shaping: GatherShaping,
		trace: SiblingCallTiming[],
		meter: GatherMeter | null,
	): Promise<(GatheredPage & { gathered: number }) | null> {
		const list = opts.gatherPartitions;
		if (list === undefined) return null;
		const { gatherPartitions: _, ...rest } = opts;
		const partitions = list.partitions;
		const ascending = partitions.every(
			(p, i) => Number.isInteger(p) && p >= 0 && (i === 0 || p > (partitions[i - 1] as number)),
		);
		if (!list.build || partitions.length === 0 || !ascending) return null;
		// Already on another build, or cut narrower than the list assumes (an object past the width
		// would refuse to load): the list means nothing here, so do not spend a round on it.
		const loaded = currentManifest(this.label);
		if (loaded && String(loaded.built_at ?? "") !== list.build) return null;
		const { width, manifest } = await this.gatherWidth(meter);
		if ((partitions[partitions.length - 1] as number) >= width) return null;
		const clients = this.partitionClients(width, trace, manifest, undefined, meter?.tally);
		// x23, as in gatherRun: a cold coordinator that is one of the listed partitions grows its
		// memory for its own store BEFORE the fan-out, so no sibling call is still connecting when
		// the load allocates. Nothing awaits between this and runTwoPhase.
		const own = parseEngineName(this.label)?.partition;
		if (manifest && own !== undefined && partitions.includes(own)) this.reserveOwnStore(manifest, width);
		const page = await runTwoPhase(
			partitions.map((p) => clients[p] as PartitionClient),
			rest,
			{ ...shaping, onlyBuild: list.build },
			undefined,
			meter,
		);
		if (page.builtAt !== list.build) {
			console.warn(
				`[${this.label}] list gather answered from build ${page.builtAt}, not ${list.build}; asking every partition`,
			);
			return null;
		}
		return { ...page, gathered: partitions.length };
	}

	/**
	 * Backlog n15: a NAME-ONLY search gathered from only the partitions its matches live in — or
	 * answered with no partition at all when none holds one, which is its 404. Null when the names
	 * index cannot say (see `namesSearchPartitions`: another build, no format-2 names, a filter that
	 * reads more than names, a regex over budget); the caller then gathers from every partition.
	 *
	 * THE PAGE IS THE FULL GATHER'S, byte for byte. The index names exactly the partitions whose own
	 * query returns a row (engine/wasm/src/names.rs's differential holds it to that), every other
	 * partition would have contributed an empty key stream, and nothing in `runTwoPhase` reads a
	 * partition it was not given: the merge, page cut, totals and splice see the same streams in the
	 * same relative order. Only the inline-row budget grows (it is split over fewer partitions), which
	 * moves rows from phase 2 into phase 1 and never changes a byte of them.
	 *
	 * ONE BUILD. The index is the build this object loaded, and it is used only when that is the build
	 * the router pinned the request to (`opts.namesBuild`); if the partitions asked then answer from
	 * another one (a publish mid-request), the page is thrown away and every partition is asked.
	 *
	 * This object's own store is acquired first — the index lives beside it — which a gather that
	 * includes this partition would have loaded anyway.
	 */
	private async gatherNamed(
		opts: EngineSearchOptions,
		shaping: GatherShaping,
		trace: SiblingCallTiming[],
		meter: GatherMeter | null,
	): Promise<(GatheredPage & { gathered: number }) | null> {
		const builtAt = opts.namesBuild;
		// Plainly not a name query: gather at once, never waiting on this object's own store first.
		if (!builtAt || !mayBeNameOnly(opts.filterTreeJson)) return null;
		let acquireMs: number;
		try {
			acquireMs = await this.engineForGather(meter);
		} catch {
			return null;
		}
		const partitions = await namesSearchPartitions(this.env, this.loadContext(), opts, builtAt);
		const loaded = currentManifest(this.label);
		const width = loaded && isPartitionedManifest(loaded) ? (loaded.partition_count as number) : 0;
		if (partitions === null || partitions.some((p) => !Number.isInteger(p) || p < 0 || p >= width)) return null;
		if (partitions.length === 0) {
			return {
				total: 0,
				slots: [],
				acquireMs,
				widened: opts.includeMultilingual === true,
				builtAt,
				gathered: 0,
			};
		}
		const clients = this.partitionClients(width, trace, null, undefined, meter?.tally);
		const page = await runTwoPhase(
			partitions.map((p) => clients[p] as PartitionClient),
			opts,
			{ ...shaping, onlyBuild: builtAt },
			undefined,
			meter,
		);
		if (page.builtAt !== builtAt) {
			console.warn(
				`[${this.label}] names-index gather answered from build ${page.builtAt}, not ${builtAt}; asking every partition`,
			);
			return null;
		}
		return { ...page, acquireMs: Math.max(acquireMs, page.acquireMs), gathered: partitions.length };
	}

	/**
	 * Acquire this object's own store as the coordinator, outside its own searchKeys: how long that
	 * took. No reply carries such a load, so a measured gather is told of it here.
	 */
	private async engineForGather(meter: GatherMeter | null): Promise<number> {
		const started = Date.now();
		await this.engine();
		const ms = Date.now() - started;
		meter?.loaded(ms);
		return ms;
	}

	/**
	 * The partition count to fan out across, without loading this object's store. See gatherRun
	 * for the order and for why a wrong answer here is caught rather than trusted.
	 *
	 * With it, the manifest that named it when this object's own store is NOT loaded — the record
	 * its load will start from, and what reserveOwnStore sizes the reservation by. Null when warm.
	 */
	private async gatherWidth(
		meter: GatherMeter | null = null,
	): Promise<{ width: number; manifest: StoreManifest | null }> {
		const loaded = currentManifest(this.label);
		if (loaded && isPartitionedManifest(loaded)) return { width: loaded.partition_count as number, manifest: null };
		const own = parseEngineName(this.label)?.partition;
		try {
			const pushed = readLiveManifest(this.ctx.storage) as StoreManifest | null;
			if (pushed && manifestServableBy(own, pushed))
				return { width: pushed.partition_count as number, manifest: pushed };
		} catch {
			// No record, no schema, or no storage: KV answers instead.
		}
		const truth = await readManifest(this.env).catch(() => null);
		if (truth && manifestServableBy(own, truth)) return { width: truth.partition_count as number, manifest: truth };
		// Nothing names a width. Load, and let gatherRun's check refuse with the precise reason.
		await this.engineForGather(meter);
		const after = currentManifest(this.label);
		if (after && isPartitionedManifest(after)) return { width: after.partition_count as number, manifest: null };
		rethrowForRpc(new EngineUnavailableError(`${this.label} cannot gather: no manifest names a partition count`));
	}

	/**
	 * x23: a cold coordinator grows its linear memory by its own store BEFORE asking its siblings.
	 *
	 * Workers cancels an invocation's outgoing Durable Object calls that are still connecting when
	 * the isolate's memory jumps — each rejects "Network connection lost." — and only six of an
	 * invocation's calls connect at a time. The coordinator's own load (a2432b3: it runs alongside
	 * the siblings' on purpose) grows linear memory by a partition, ~45MB, in one step, so on every
	 * cold gather the 7th, 8th and 9th sibling calls were still queued to connect and died, to be
	 * asked again only once the load was done — in 14 sampled free-account traces those three
	 * partitions finished waking a median ~290ms after the other six.
	 *
	 * Reproduced with a throwaway Worker on 2026-09-26 (nine sibling DOs, fresh each trial), running
	 * this engine's own blob: begin_store_load_gzip(45MB) 50ms after the calls went out killed the
	 * 7th–9th in 23 of 24 chances over 8 trials, and all nine when nothing had connected yet; with
	 * reserve_store_buffer first, 0 of 216 died, with or without 200ms of CPU after it. CPU alone
	 * kills nothing; a growth under ~32MB total, or of a few MB above it, kills nothing either.
	 * So the growth moves here, ahead of the fan-out (~0.02ms, untouched pages), and the load fills
	 * the reserved buffer while its CPU still runs alongside the siblings'. Warm objects never get
	 * here: gatherWidth hands over no manifest once the store is loaded.
	 */
	private reserveOwnStore(manifest: StoreManifest, width: number): void {
		const reserved = reserveStoreBuffer(this.label, manifest, parseEngineName(this.label)?.partition);
		if (!reserved) return;
		const mb = (bytes: number) => (bytes / 1_048_576).toFixed(1);
		console.log(
			`[${this.label}] reserved ${mb(reserved.bytes)}MB for its own store before asking its ${width - 1} ` +
				`siblings (linear memory ${mb(reserved.linearBefore)}MB -> ${mb(reserved.linearAfter)}MB)`,
		);
	}

	/**
	 * The gather twin of engine.scryfallSearch: card objects, pre-encoded — BY THE ENGINE.
	 *
	 * Every partition writes its rows as card objects (`write_scryfall_card`, the writer
	 * `scryfall_search` runs over a whole page), so this object joins frames and never parses,
	 * builds or re-serialises a card. Before the `"cards"` shape existed this method did all four
	 * over ~635KB — decode, `toScryfallCard` ×175, `JSON.stringify`, encode — which was the exact
	 * cost the single-store path had measured its way out of (see Store.scryfallSearch), and it
	 * also wrote `cmc` as an integer where Scryfall and the engine write a decimal. The TS builder
	 * survives here for one job: a sibling still on the previous build answers in row JSON, and
	 * the rows the page keeps from it are rebuilt with the reference implementation — through
	 * `stringifyScryfall`, so the decimal fields agree with the engine's bytes either way.
	 */
	private async gatherScryfallSearchLocal(
		opts: EngineSearchOptions,
		baseUrl: string,
	): Promise<EngineSerializedResult & { acquireMs: number; gathered: number; gatherReport?: string } & AnsweredBuild> {
		const wide = { ...opts, fields: [...CARD_OBJECT_FIELDS] };
		const page = await this.gatherRun(wide, {
			shape: "cards",
			baseUrl,
			reshape: (row) => encodeUtf8(stringifyScryfall(toScryfallCard(row as EngineRow, baseUrl))),
			decodeLz4: (frame) => replyLz4(this.label).decode(frame),
			cuts: ISOLATE_CUTS,
		});
		// The widening flag rides every phase-1 packet (KEY_PACKET_VERSION 3), so this object no
		// longer binds the filter a second time on its own store to learn it. `/cards/search`
		// echoes `include_multilingual` in `next_page` from it — see withResolvedMultilingual.
		return {
			totalCards: page.total,
			cardsBytes: joinJsonArray(page.slots),
			rowCount: page.slots.length,
			widened: page.widened,
			acquireMs: page.acquireMs,
			gathered: page.gathered,
			...ridersOf(page),
		};
	}

	/** /search's object shape, gathered. Instrumented exactly like its local twin. */
	async gatherSearchAsObjects(
		opts: EngineSearchOptions,
		reportedShards?: number,
	): Promise<EngineSearchResult & SearchTelemetry> {
		const vouched = vouchedOpts(opts, reportedShards);
		const answer = this.instrumentedGather(reportedShards, async () => {
			const page = await this.gatherRun(vouched, ROWS_GATHER);
			return {
				totalCards: page.total,
				cards: parseSlots(page.slots),
				acquireMs: page.acquireMs,
				...ridersOf(page),
			};
		});
		return this.tagChecked(opts.tagSpellings, answer);
	}

	/**
	 * The API row shapes, gathered. The `"rows"` shape is the frames joined — the same
	 * parse→stringify round trip commit 70c254e removed from the single-store path, removed
	 * here too. `"columnar"` no longer needs the rows as values either (backlog n11): every
	 * partition writes column frames and the page is assembled from them by memcpy (columnar.ts).
	 */
	async gatherSearchAsJson(
		opts: EngineSearchOptions,
		shape: ResultShape,
		reportedShards?: number,
	): Promise<EngineSerializedResult & SearchTelemetry> {
		const vouched = vouchedOpts(opts, reportedShards);
		const answer = this.instrumentedGather(reportedShards, async () => {
			if (shape === "columnar") {
				const keys = columnKeys(opts.fields);
				const page = await this.gatherRun(vouched, columnsGather(keys));
				return {
					totalCards: page.total,
					cardsBytes: assembleColumnar(keys, page.slots),
					rowCount: page.slots.length,
					acquireMs: page.acquireMs,
					...ridersOf(page),
				};
			}
			const page = await this.gatherRun(vouched, ROWS_GATHER);
			return {
				totalCards: page.total,
				cardsBytes: joinJsonArray(page.slots),
				rowCount: page.slots.length,
				acquireMs: page.acquireMs,
				...ridersOf(page),
			};
		});
		return this.tagChecked(opts.tagSpellings, answer);
	}

	/** Scryfall card objects, gathered — the RPC-return twin of `cards2`. */
	async gatherScryfallSearch(
		opts: EngineSearchOptions,
		baseUrl: string,
		reportedShards?: number,
	): Promise<EngineSerializedResult & SearchTelemetry> {
		const answer = this.instrumentedGather(reportedShards, () =>
			this.gatherScryfallSearchLocal(vouchedOpts(opts, reportedShards), baseUrl),
		);
		return this.tagChecked(opts.tagSpellings, answer);
	}

	/**
	 * `gatherScryfallSearchLocal` for a page that will be written as CSV: the partitions answer with
	 * rows of the fields the CSV reads, and only the rows the page kept become card objects, here.
	 * `cardsBytes` is still a JSON array of card objects in page order, so the CSV branch of `fetch`
	 * renders it exactly as it renders any other page — but its objects are complete for the CSV's
	 * columns alone. See csv-page.ts.
	 */
	private async gatherScryfallCsvLocal(
		opts: EngineSearchOptions,
		baseUrl: string,
	): Promise<EngineSerializedResult & { acquireMs: number; gathered: number; gatherReport?: string } & AnsweredBuild> {
		const page = await this.gatherRun({ ...opts, fields: [...CSV_ROW_FIELDS] }, csvGather(baseUrl));
		return {
			totalCards: page.total,
			cardsBytes: csvCardBytes(page.slots, baseUrl, cardWriterFor(this.label)),
			rowCount: page.slots.length,
			widened: page.widened,
			acquireMs: page.acquireMs,
			gathered: page.gathered,
			...ridersOf(page),
		};
	}

	/**
	 * The store's card count, and the readiness probe a freshly opened shard is warmed with.
	 *
	 * `src/index.ts` pings this on a shard the controller has just opened and admits the shard to
	 * routing only when it resolves, so on a cold DO this call IS the store load. Deliberately not
	 * instrumented: it is not a user request and its wall time is a wake, so feeding it to the
	 * autoscaler would let every expansion argue for the next.
	 */
	async cardCount(): Promise<number> {
		const engine = await this.engine();
		return engine.cardCount();
	}

	// ── Publish convergence ────────────────────────────────────────────────────
	//
	// The publisher calls these directly rather than every reader polling for a
	// manifest change. That is only possible because objects are named per REGION:
	// there are nine of them and the list is a constant, where colo names were
	// unknowable (`engine-LAX` exists only if LAX saw traffic, no registry, ~330
	// locations) and polling was the only option.

	/**
	 * A new store has been published — converge on it now.
	 *
	 * A COLD object does nothing and says so. That is what keeps the fan-out cheap
	 * enough to send to all nine regions unconditionally: constructing a Durable
	 * Object is just a constructor, and it is the ~76.6MB load that costs, so an
	 * idle region answers instantly and evicts again rather than being woken into
	 * holding a store it has no traffic for. It will load the (already current)
	 * manifest whenever its next real request arrives.
	 *
	 * A WARM one prefetches the new archives into local storage and then swaps,
	 * so the unavoidable unload/reload window is a local read rather than a KV
	 * fetch plus a decompression.
	 *
	 * Reports its announced shard width so the publisher can reach expanded shards
	 * too — it cannot know the fan-out any other way, and shard 0 is exactly the
	 * object every isolate in the region reports to.
	 */
	async notifyPublish(manifest?: StoreManifest): Promise<{ swapped: boolean; shards: number }> {
		// Record it even with nothing loaded. A cold object costs nothing to tell — it wakes, writes
		// one row and evicts again without reading an archive — and this is precisely what lets its
		// NEXT cold start skip the KV manifest read: the publisher already told it what is live.
		//
		// UNLESS the shape is one this object's own name cannot serve — an
		// unpartitioned manifest, or a label that parsed to no partition. Either is
		// a BUG rather than a state to serve through, and caching it would wedge the
		// next cold load on the loader's refusal; refuse LOUDLY here instead, ack,
		// and keep the current store, because the publish must not fail on it.
		if (manifest && !manifestServableBy(parseEngineName(this.label)?.partition, manifest)) {
			console.error(
				`[${this.label}] REFUSING a pushed manifest this object cannot serve ` +
					`(${manifest.store_key}, format ${manifest.format_version}, partition_count ${manifest.partition_count ?? "none"}); not caching it`,
			);
			return { swapped: false, shards: this.announcedShards };
		}
		if (manifest) {
			try {
				recordLiveManifest(this.ctx.storage, manifest);
			} catch (err) {
				console.warn(`[${this.label}] could not record the live manifest (it will read KV): ${err}`);
			}
		}
		// A load a request started may still be streaming: wait it out, so the
		// object is judged warm or cold by where it ENDED, not by where it was.
		await settleInFlightLoad(this.label);
		if (tryGetLoadedEngine(this.label) === null) return { swapped: false, shards: this.announcedShards };
		// Deliberately BELOW the cold early-return. A publish is the one recurring, off-request moment
		// to re-check where this object is, but "a cold object wakes, writes one row and evicts again"
		// is a property this fan-out depends on, and a probe is a subrequest plus a placement row.
		// A warm object is already alive, so it is the one worth asking; probePlacement itself skips
		// the fetch while the stored placement is younger than PLACEMENT_FRESH_MS (just under a day,
		// so a nightly publish finds it stale and re-measures).
		probePlacement(this.loadContext());
		const swapped = await refreshNow(this.env, this.loadContext(), manifest);
		console.log(`[${this.label}] publish notify: ${swapped ? "swapped to the new store" : "already current"}`);
		return { swapped, shards: this.announcedShards };
	}

	// ── Two-step publish (prepare → commit) ────────────────────────────────────
	//
	// The publish protocol the coordinator speaks (stepNotify, plan B5):
	//   preparePublish(manifest)  prefetch the announced archive into local
	//                             storage, NO swap — ack when the bytes are held
	//   commitPublish()           the swap itself, local and sub-second
	// so that no region swaps before every region is ready, and the
	// mixed-generation window shrinks from "slowest prefetch" to "commit fan-out
	// spread" — which is what a partitioned store's pinned-generation fan-out
	// needs.
	//
	// ROLLOUT COMPATIBILITY: an object still running the PREVIOUS build during
	// the deploy that ships this file implements prepare as a shim over
	// notifyPublish, so a prepare to it swaps immediately — reproducing today's
	// one-step behavior for exactly one mixed window, the deploy itself. That is
	// the PRE-EXISTING behavior of every current publish, not a regression, and
	// it resolves itself: the fan-out runs nightly and the fleet is on one build
	// by then. notifyPublish itself stays — it is the documented single-step RPC
	// and remains correct on its own (prefetch, then swap).

	/**
	 * Step 1 of the two-step publish: hold the new store locally, ready to swap.
	 * NO swap happens here — the old store serves until every object has acked
	 * and the coordinator says commit.
	 *
	 * Idempotent — an object that already prepared (or already swapped) re-acks
	 * from its local state for free, which is what lets the coordinator retry
	 * the whole phase on any single failure. A cold object records the manifest
	 * and acks without loading a byte; an object that cannot serve the pushed
	 * shape also acks — it keeps its current store, and the publish must not
	 * wedge on what is a bug elsewhere.
	 */
	async preparePublish(manifest?: StoreManifest): Promise<{ prepared: boolean; shards: number }> {
		// The same refusal as notifyPublish: a manifest shape this object's name
		// cannot serve is never recorded, because a cached one wedges the next cold
		// load — but the ack still goes back, because a publish must not wedge on
		// what is a bug on the other side of the call.
		if (manifest && !manifestServableBy(parseEngineName(this.label)?.partition, manifest)) {
			console.error(
				`[${this.label}] REFUSING a pushed manifest this object cannot serve ` +
					`(${manifest.store_key}, format ${manifest.format_version}, partition_count ${manifest.partition_count ?? "none"}); not caching it`,
			);
			return { prepared: true, shards: this.announcedShards };
		}
		if (manifest) {
			try {
				recordLiveManifest(this.ctx.storage, manifest);
			} catch (err) {
				console.warn(`[${this.label}] could not record the live manifest (it will read KV): ${err}`);
			}
		}
		await settleInFlightLoad(this.label); // see notifyPublish
		if (tryGetLoadedEngine(this.label) === null) {
			// Cold, and now told what is live: the old build's cached archive will never be read
			// again, so it goes now rather than sitting beside the new one through this object's next
			// cold load (r3). A handful of row deletes; nothing is loaded.
			if (manifest) {
				const dropped = pruneToManifest(this.loadContext(), manifest);
				if (dropped > 0)
					console.log(`[${this.label}] publish prepare (cold): dropped ${dropped} stale cached archive(s)`);
			}
			return { prepared: true, shards: this.announcedShards };
		}
		// Warm: hold the bytes locally under the OLD store. See prefetchStore for
		// why every failure here degrades to a slower commit, never a failed one.
		// The placement re-check rides here for the reason notifyPublish gives, and
		// is a no-op while the stored placement is fresh.
		probePlacement(this.loadContext());
		const held = manifest ? await prefetchStore(this.env, this.loadContext(), manifest) : false;
		console.log(`[${this.label}] publish prepare: ${held ? "holding the new store locally" : "nothing prefetched"}`);
		return { prepared: true, shards: this.announcedShards };
	}

	/**
	 * Step 2 of the two-step publish: swap to the prepared store.
	 *
	 * The manifest comes from this object's own storage — preparePublish
	 * recorded it — so a commit needs no arguments and a retry is free. A cold
	 * object acks `swapped: false` (its next real request loads the new store
	 * anyway); a warm one swaps from the local copy, falling back to KV if the
	 * prefetch did not land.
	 */
	async commitPublish(): Promise<{ swapped: boolean; shards: number }> {
		await settleInFlightLoad(this.label); // see notifyPublish
		if (tryGetLoadedEngine(this.label) === null) return { swapped: false, shards: this.announcedShards };
		const manifest = readLiveManifest(this.ctx.storage) as StoreManifest | null;
		if (!manifest?.store_bytes) return { swapped: false, shards: this.announcedShards };
		const swapped = await swapToStore(this.env, this.loadContext(), manifest);
		console.log(`[${this.label}] publish commit: ${swapped ? "swapped to the new store" : "already current"}`);
		return { swapped, shards: this.announcedShards };
	}

	/**
	 * Drop this object's cached archives — called on shards above the fan-out.
	 *
	 * Scale-in is eviction, which was free while a shard held nothing in storage.
	 * With the archive cache it is not: an abandoned partition object — every
	 * `engine-wnam-3-p<k>` of a retired replica, released together — would keep its
	 * cached chunks forever, and its own prune never runs again because it never
	 * loads again. The rows are one partition's COMPRESSED archive, not the whole
	 * store's — `partitions[k].store_gzip_bytes`, a fraction of it set by
	 * `partition_count` — and a retired replica holds one such object per
	 * partition, so it strands the whole compressed store once. Left alone, every
	 * transient spike would
	 * permanently consume a slice of the 5GB pool.
	 *
	 * Safe unconditionally: the cache is an optimisation over KV, so the worst a
	 * mistaken release can do is make one later load slower. Cloudflare reclaims a
	 * Durable Object once its storage is empty, so this releases the object too,
	 * not just its rows.
	 */
	async releaseCache(): Promise<{ released: boolean }> {
		await this.ctx.storage.deleteAll();
		console.log(`[${this.label}] released its cached archives (shard is above the fan-out)`);
		return { released: true };
	}

	/**
	 * x56: release for an object listed in ABANDONED_ENGINES (engine-namespace.ts) — `releaseCache`,
	 * unless this object has served a call within `quietMs`.
	 *
	 * Nothing built from the list addresses this object any more, so a call it served a moment ago
	 * came from an isolate that does not carry the list yet (a rollout still in progress, or an
	 * entry whose `since` was written long before it shipped). Releasing under such a caller would
	 * make its next call re-create the object and load a store from KV in front of a user; refusing
	 * costs nothing, and the next publish asks again. An object whose isolate has gone has no
	 * record and is released: ten idle seconds evict an instance, and nobody is using an object
	 * that nobody has kept alive.
	 */
	async releaseAbandoned(quietMs: number): Promise<{ released: boolean; servedAgoMs: number | null }> {
		const served = lastServedAt.get(this.label);
		const servedAgoMs = served === undefined ? null : Date.now() - served;
		if (servedAgoMs !== null && servedAgoMs < quietMs) {
			console.warn(
				`[${this.label}] is abandoned but served a call ${servedAgoMs}ms ago: keeping its cached archives ` +
					`until a publish finds it unused for ${quietMs}ms`,
			);
			return { released: false, servedAgoMs };
		}
		const bytes = this.ctx.storage.sql.databaseSize;
		await this.ctx.storage.deleteAll();
		lastServedAt.delete(this.label);
		console.log(`[${this.label}] abandoned: released its cached archives (${bytes} bytes of storage)`);
		return { released: true, servedAgoMs };
	}

	/**
	 * x100: this object's colo and yesterday's health counters, for the nightly's placement judge
	 * (engine-health.ts healthReport, engine-moves.ts). Reads two rows of its own storage and writes
	 * none; loads no store, so a cold object answers from storage and evicts again. The coordinator
	 * asks only announced objects.
	 */
	async placementReport(): Promise<EngineReport> {
		return healthReport(this.ctx.storage, this.label);
	}

	/**
	 * x100: CREATE a moved sibling's replacement from here — the nightly's seed of an automatic move
	 * (import-coordinator stepNotify). The coordinator picks this object because it runs in its
	 * replica's home colo; the stub has no hint (seedSiblingStub), so the object this call creates
	 * is created near this one. It is told the manifest (no KV manifest read on its first load) and
	 * asked its card count, which loads its partition now — at night, not in front of a user — and
	 * so caches, announces and measures it like any first load. Refuses any name that is not a
	 * replacement of one of this object's siblings.
	 */
	async seedSibling(name: string, manifest?: StoreManifest): Promise<{ seeded: boolean; cards: number; ms: number }> {
		const stub = seedSiblingStub(this.env, this.label, name) as unknown as {
			preparePublish(m?: StoreManifest): Promise<unknown>;
			cardCount(): Promise<number>;
		} | null;
		if (!stub) throw new Error(`${this.label} refuses to seed ${name}: not a replacement of one of its siblings`);
		const t0 = Date.now();
		if (manifest) await stub.preparePublish(manifest);
		const cards = await stub.cardCount();
		const ms = Date.now() - t0;
		console.log(`[${this.label}] seeded ${name}: ${cards} cards loaded in ${ms}ms`);
		return { seeded: true, cards, ms };
	}

	/**
	 * How many bytes this object's storage holds, changing nothing — the dry run in front of a
	 * release (src/engine/retired-engine-sweep.ts).
	 *
	 * It must be safe to call on a name that never existed, because addressing one instantiates it:
	 * this class has no constructor and no blockConcurrencyWhile, so instantiation runs only the
	 * in-memory field initialisers, and this reads `databaseSize` and nothing else — no
	 * ensureCacheSchema, no placement probe, no manifest record, no engine() and so no store load or
	 * archive cache fill. Measured on local workerd (wrangler dev, 2026-09-25) with this class: a
	 * never-created name asked this reports 8192 bytes and leaves exactly what a method touching no
	 * storage at all leaves — miniflare's own `__miniflare_do_name` row, which production has no
	 * equivalent of; a 5MB object reports 5,021,696, and after releaseCache 4096, twice, so asking
	 * again re-creates nothing. tests/engine/retired-engine-sweep.test.ts pins that no statement runs.
	 */
	async storageFootprint(): Promise<{ label: string; bytes: number }> {
		return { label: this.label, bytes: this.ctx.storage.sql.databaseSize };
	}

	// ── Engine acquisition ─────────────────────────────────────────────────────

	/**
	 * The loader's view of this object.
	 *
	 * Built field by field, NOT spread from `this.ctx`: `waitUntil` lives on
	 * DurableObjectState's prototype, so `{...this.ctx}` type-checks and then
	 * drops it at runtime, and the archive cache's background fill would throw on
	 * every load.
	 */
	private loadContext(): LoadContext {
		// The partition this object serves is carried IN ITS NAME (`engine-wnam-p3`
		// → partition 3), so the loader needs no other channel to learn it. A name
		// that parses to no partition passes undefined, and the loader refuses that
		// loudly as the naming bug it is (see archiveOfManifest).
		const partition = parseEngineName(this.label)?.partition;
		return {
			waitUntil: (p) => this.ctx.waitUntil(p),
			storage: this.ctx.storage,
			label: this.label,
			...(partition === undefined ? {} : { partition }),
		};
	}

	/** `vouched`: the build the caller is pinned to, when it said (store-vouch.ts) — read only by a load. */
	private async engine(vouched?: string): Promise<Engine> {
		lastServedAt.set(this.label, Date.now());
		try {
			// x100: whether THIS call is the one that finds the object without a store, for the load
			// counter below (engine-health.ts) — once per loaded engine, whichever concurrent caller.
			const cold = tryGetLoadedEngine(this.label) === null;
			// getEngine is single-flighted and returns immediately when this
			// isolate already holds the store; otherwise it streams the store in
			// from KV (one immutable, colo-cached read per chunk — normally one per partition).
			const context = this.loadContext();
			const engine = await getEngine(
				this.env,
				vouched === undefined ? context : { ...context, vouchedBuiltAt: vouched },
			);
			if (cold && !countedLoads.has(engine)) {
				countedLoads.add(engine);
				noteHealth(this.ctx.storage, { load: true });
			}
			return engine;
		} catch (err) {
			rethrowForRpc(err);
		}
	}
}
