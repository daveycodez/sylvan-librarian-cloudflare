// The bulk trigger (src/import-bulk-trigger.ts): when a store is behind Scryfall's dumps, when
// Scryfall's refresh is still in progress, and what each trigger does when it cannot ask. The
// coordinator's half — a run in flight, dumps already tried — is `bun run harness:failover` (10).

import { describe, expect, test } from "bun:test";
import { DEPLOY_FENCE_KEY } from "../../src/engine/kv-retention";
import {
	ARCHIVE_FORMAT_VERSION,
	formatManifestKey,
	MANIFEST_KEY,
	STORE_CONTENT_GENERATION,
} from "../../src/engine/store-kv";
import {
	bulkGate,
	bulkSettled,
	bulkStamps,
	DEPLOY_HOLD_MS,
	judgeStore,
	liveStore,
	SETTLE_MS,
	TURNOVER_SPREAD_MS,
} from "../../src/import-bulk-trigger";
import { DUMP_KINDS } from "../../src/import-phases";

const at = (iso: string) => Date.parse(iso);

/** Scryfall's listing on 2026-11-13 after its refresh, and the previous night's for the rest. */
function listing(stamps: Partial<Record<string, string>>, fallback = "2026-11-12T22:20:00Z") {
	return {
		data: DUMP_KINDS.map((type): { type: string; updated_at: string } => ({
			type,
			updated_at: stamps[type] ?? fallback,
		})),
	};
}
/** bulkStamps, or a test failure — never a non-null assertion. */
function stampsOf(l: unknown) {
	const s = bulkStamps(l);
	if (s === null) throw new Error("the listing gave no stamps");
	return s;
}
const REFRESHED_1113 = {
	rulings: "2026-11-13T22:00:32Z",
	oracle_tags: "2026-11-13T22:00:31Z",
	art_tags: "2026-11-13T22:01:13Z",
	oracle_cards: "2026-11-13T22:01:58Z",
	default_cards: "2026-11-13T22:06:41Z",
	all_cards: "2026-11-13T22:22:58Z",
};

describe("bulkStamps", () => {
	test("the newest and oldest over the dumps the import reads", () => {
		const s = bulkStamps(listing(REFRESHED_1113));
		expect(s).toEqual({ newestMs: at("2026-11-13T22:22:58Z"), oldestMs: at("2026-11-13T22:00:31Z") });
	});

	test("a dump missing from the listing, or without a stamp, is no answer at all", () => {
		const missing = { data: listing(REFRESHED_1113).data.filter((r) => r.type !== "all_cards") };
		expect(bulkStamps(missing)).toBeNull();
		const blank = listing({ ...REFRESHED_1113, all_cards: "not a date" });
		expect(bulkStamps(blank)).toBeNull();
		expect(bulkStamps(null)).toBeNull();
		expect(bulkStamps({})).toBeNull();
	});

	test("kinds outside the list are not this gate's business", () => {
		const extra = listing(REFRESHED_1113);
		extra.data.push({ type: "unique_artwork", updated_at: "2027-01-01T00:00:00Z" });
		expect(bulkStamps(extra)?.newestMs).toBe(at("2026-11-13T22:22:58Z"));
	});
});

describe("bulkSettled", () => {
	test("a whole refresh, every dump within the spread, is settled the moment it ends", () => {
		const s = stampsOf(listing(REFRESHED_1113));
		expect(s.newestMs - s.oldestMs).toBeLessThan(TURNOVER_SPREAD_MS);
		expect(bulkSettled(s, at("2026-11-13T22:23:30Z"))).toBe(true);
	});

	test("2026-11-13 22:12 UTC: default_cards new, all_cards still yesterday's — mid-refresh", () => {
		const s = stampsOf(listing({ ...REFRESHED_1113, all_cards: "2026-11-12T22:21:40Z" }));
		expect(bulkSettled(s, at("2026-11-13T22:12:00Z"))).toBe(false);
	});

	test("a dump Scryfall did not regenerate that day stops blocking once the newest is SETTLE_MS old", () => {
		const s = stampsOf(listing({ ...REFRESHED_1113, rulings: "2026-11-10T22:00:00Z" }));
		expect(bulkSettled(s, s.newestMs + SETTLE_MS - 1)).toBe(false);
		expect(bulkSettled(s, s.newestMs + SETTLE_MS)).toBe(true);
	});
});

describe("judgeStore", () => {
	const settled = stampsOf(listing(REFRESHED_1113));

	test("a store built after the newest dump is current", () => {
		expect(judgeStore(settled, at("2026-11-13T23:10:00Z"), at("2026-11-14T03:00:00Z")).kind).toBe("current");
	});

	test("the 2026-11-13 night: the 11:25 nightly's store is stale once the refresh settles", () => {
		const v = judgeStore(settled, at("2026-11-13T11:25:09Z"), at("2026-11-13T22:30:00Z"));
		expect(v.kind).toBe("stale");
		expect(v.why).toContain("2026-11-13T22:22:58");
	});

	test("the 22:15:58 deploy's store — built mid-refresh — is stale after it, though newer than most dumps", () => {
		expect(judgeStore(settled, at("2026-11-13T22:15:58Z"), at("2026-11-13T22:30:00Z")).kind).toBe("stale");
	});

	test("behind a refresh still in progress, it waits rather than build from mixed days", () => {
		const mid = stampsOf(listing({ ...REFRESHED_1113, all_cards: "2026-11-12T22:21:40Z" }));
		const v = judgeStore(mid, at("2026-11-13T11:25:09Z"), at("2026-11-13T22:12:00Z"));
		expect(v.kind).toBe("settling");
		expect(v.why).toContain("mid-refresh");
	});

	test("no store at all is stale, once settled", () => {
		expect(judgeStore(settled, null, at("2026-11-13T22:30:00Z")).kind).toBe("stale");
	});
});

class MapKV {
	readonly values = new Map<string, string>();
	async get(key: string, _type: "json"): Promise<unknown> {
		const v = this.values.get(key);
		return v === undefined ? null : JSON.parse(v);
	}
}

describe("liveStore", () => {
	test("reads this format's manifest: its build time in ms, and its generation", async () => {
		const kv = new MapKV();
		kv.values.set(
			formatManifestKey(ARCHIVE_FORMAT_VERSION),
			JSON.stringify({ built_at: "1794608158", content_generation: 99 }),
		);
		expect(await liveStore(kv)).toEqual({ builtAtMs: 1_794_608_158_000, generation: 99 });
	});

	test("the legacy key counts only for this format", async () => {
		const kv = new MapKV();
		kv.values.set(MANIFEST_KEY, JSON.stringify({ built_at: "100", format_version: ARCHIVE_FORMAT_VERSION }));
		expect(await liveStore(kv)).toEqual({ builtAtMs: 100_000, generation: 0 });
		kv.values.set(MANIFEST_KEY, JSON.stringify({ built_at: "100", format_version: ARCHIVE_FORMAT_VERSION - 1 }));
		expect(await liveStore(kv)).toBeNull();
	});

	test("a KV failure is 'error', not 'no store'", async () => {
		const broken = { get: async () => Promise.reject(new Error("kv down")) };
		expect(await liveStore(broken)).toBe("error");
	});
});

describe("bulkGate", () => {
	const now = at("2026-11-13T22:30:00Z");
	const nightlyStore = (generation?: number) => {
		const kv = new MapKV();
		kv.values.set(
			formatManifestKey(ARCHIVE_FORMAT_VERSION),
			JSON.stringify({ built_at: String(at("2026-11-13T11:25:09Z") / 1000), content_generation: generation }),
		);
		return kv;
	};

	test("stale and settled starts, carrying the newest dump's stamp", async () => {
		const gate = await bulkGate(nightlyStore(), now, false, async () => listing(REFRESHED_1113));
		expect(gate).toMatchObject({ kind: "start", bulkMs: at("2026-11-13T22:22:58Z") });
	});

	test("the tick never starts on a listing it could not read; the backstop does", async () => {
		const fail = async () => Promise.reject(new Error("503"));
		expect((await bulkGate(nightlyStore(), now, false, fail)).kind).toBe("skip");
		expect(await bulkGate(nightlyStore(), now, true, fail)).toMatchObject({ kind: "start", bulkMs: null });
	});

	test("the backstop skips a store the tick already built from these dumps", async () => {
		const kv = new MapKV();
		kv.values.set(
			formatManifestKey(ARCHIVE_FORMAT_VERSION),
			JSON.stringify({
				built_at: String(at("2026-11-13T23:12:00Z") / 1000),
				content_generation: STORE_CONTENT_GENERATION,
			}),
		);
		const gate = await bulkGate(kv, at("2026-11-14T11:17:00Z"), true, async () => listing(REFRESHED_1113));
		expect(gate.kind).toBe("skip");
		expect(gate.why).toContain("has Scryfall's");
	});

	test("mid-refresh, neither trigger starts", async () => {
		const mid = async () => listing({ ...REFRESHED_1113, all_cards: "2026-11-12T22:21:40Z" });
		for (const backstop of [false, true]) {
			expect((await bulkGate(nightlyStore(), at("2026-11-13T22:12:00Z"), backstop, mid)).kind).toBe("skip");
		}
	});

	// A deploy's Worker can go live over a store of the generation before it: the file header has how.
	describe("a store of another content generation, built from the newest dumps", () => {
		const later = at("2026-11-14T03:00:00Z");
		const storeOf = (generation: number | undefined, fence?: number) => {
			const kv = new MapKV();
			kv.values.set(
				formatManifestKey(ARCHIVE_FORMAT_VERSION),
				JSON.stringify({ built_at: String(at("2026-11-13T23:12:00Z") / 1000), content_generation: generation }),
			);
			if (fence !== undefined) kv.values.set(DEPLOY_FENCE_KEY, JSON.stringify({ at: fence }));
			return kv;
		};
		const gate = (kv: Parameters<typeof bulkGate>[0], backstop = false) =>
			bulkGate(kv, later, backstop, async () => listing(REFRESHED_1113));

		test("an older one is rebuilt, by either trigger", async () => {
			for (const generation of [STORE_CONTENT_GENERATION - 1, undefined]) {
				for (const backstop of [false, true]) {
					const outcome = await gate(storeOf(generation), backstop);
					expect(outcome).toMatchObject({ kind: "start", bulkMs: at("2026-11-13T22:22:58Z") });
					expect(outcome.why).toContain("content generation");
				}
			}
		});

		test("this one, or a newer one a rollback finds, is left alone", async () => {
			for (const generation of [STORE_CONTENT_GENERATION, STORE_CONTENT_GENERATION + 1]) {
				expect((await gate(storeOf(generation))).kind).toBe("skip");
			}
		});

		test("right after a deploy began, KV may still show the manifest it replaced: it waits", async () => {
			const held = await gate(storeOf(STORE_CONTENT_GENERATION - 1, later - DEPLOY_HOLD_MS + 1));
			expect(held.kind).toBe("skip");
			expect(held.why).toContain("a deploy began");
			expect((await gate(storeOf(STORE_CONTENT_GENERATION - 1, later - DEPLOY_HOLD_MS))).kind).toBe("start");
		});

		// The deploy fenced the nightly these dumps started and published them itself. KV still shows what
		// it replaced: the store from before the dumps, or, after a format bump, none under the new key.
		test("a deploy also holds an older store whose dumps are stale, and a missing one", async () => {
			const held = later - 5 * 60_000;
			const behind = (generation: number | null, fence: number) => {
				const kv = generation === null ? new MapKV() : nightlyStore(generation);
				kv.values.set(DEPLOY_FENCE_KEY, JSON.stringify({ at: fence }));
				return kv;
			};
			for (const generation of [STORE_CONTENT_GENERATION - 1, null]) {
				const outcome = await gate(behind(generation, held));
				expect(outcome.kind).toBe("skip");
				expect(outcome.why).toContain("a deploy began");
				expect((await gate(behind(generation, later - DEPLOY_HOLD_MS))).kind).toBe("start");
				// The day's one retry of a failed run: held, it would be lost, for the tick refuses its dumps.
				expect((await gate(behind(generation, held), true)).kind).toBe("start");
			}
			// A store this code built is only waiting for its dumps, as ever.
			expect((await gate(behind(STORE_CONTENT_GENERATION, held))).kind).toBe("start");
		});

		test("a fence it cannot read holds it too", async () => {
			const kv = storeOf(STORE_CONTENT_GENERATION - 1);
			const broken = {
				get: (key: string, type: "json") =>
					key === DEPLOY_FENCE_KEY ? Promise.reject(new Error("kv down")) : kv.get(key, type),
			};
			expect((await gate(broken)).kind).toBe("skip");
			expect((await gate(broken, true)).kind).toBe("start");
		});

		test("an older one built mid-refresh waits for the refresh to finish", async () => {
			const kv = new MapKV();
			kv.values.set(
				formatManifestKey(ARCHIVE_FORMAT_VERSION),
				JSON.stringify({
					built_at: String(at("2026-11-13T22:11:00Z") / 1000),
					content_generation: STORE_CONTENT_GENERATION - 1,
				}),
			);
			const mid = async () => listing({ ...REFRESHED_1113, all_cards: "2026-11-12T22:21:40Z" });
			for (const backstop of [false, true]) {
				const outcome = await bulkGate(kv, at("2026-11-13T22:16:00Z"), backstop, mid);
				expect(outcome.kind).toBe("skip");
				expect(outcome.why).toContain("mid-refresh");
				const settled = await bulkGate(kv, at("2026-11-13T22:06:41Z") + SETTLE_MS, backstop, mid);
				expect(settled.kind).toBe("start");
			}
		});
	});
});
