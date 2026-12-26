// What a DEEP page costs the object that coordinates it, in memory, when it is asked for whole: a page
// short of DEEP_OFFSET_PROBE, and any page while a partition is on a build that cannot sample its keys,
// as the partitions here are (deep-page.test.ts has the sampled road). Phase 1 then asks every partition
// for its best `offset + limit` keys, so past the partitions' own match counts the coordinator is sent the
// query's whole match set: 107k keys, 10MB, for a broad `unique=prints` query over twelve partitions.
// The page needs 175 of them. Two rules keep the rest from piling up, and each has a test here:
//
//   1. the merge reads the keys where they lie, so a key that is not on the page allocates nothing;
//   2. the replies are let go before phase 2 is awaited, so gathers waiting for rows hold only pages.
//
// Broken, the pages stay right and every other test passes; the object is reset instead, taking its
// store and whatever else it was answering with it (DeckGen, engine-enam-p9, 2026-12-25: four resets
// while one query's pages past 10,000 rows were walked, about four at a time).

import { describe, expect, spyOn, test } from "bun:test";
import {
	encodeKeyPacket,
	encodeRowPacket,
	type GatherShaping,
	joinJsonArray,
	type PartitionClient,
	runTwoPhase,
	type SearchKeysReply,
} from "../../src/engine/gather";
import { type SearchKeysGroupReply, splitClients } from "../../src/engine/sibling-split";
import type { EngineSearchOptions } from "../../src/engine/types";

const PARTITIONS = 12;
const KEYS = 2_000;
const TOTAL = PARTITIONS * KEYS;
const LIMIT = 175;
/** Past DEEP_OFFSET_PROBE and past every partition's own count, as the pages that did it were. */
const OFFSET = 12_250;

const OPTS: EngineSearchOptions = {
	filterTreeJson: "{}",
	unique: "printing",
	prefer: "default",
	orderby: "name",
	direction: "asc",
	limit: LIMIT,
	offset: OFFSET,
	fields: ["name"],
};

const CARDS: GatherShaping = {
	shape: "cards",
	baseUrl: "https://x",
	reshape: () => {
		throw new Error("no partition here is on an older build");
	},
};

/** Rank `r` of the merged order belongs to partition `r % 12`, as its entry `floor(r / 12)`. */
const keyOf = (rank: number): Uint8Array => {
	const key = new Uint8Array(90);
	new DataView(key.buffer).setUint32(40, rank);
	return key;
};
const rowOf = (partition: number, vpid: number) =>
	new TextEncoder().encode(`{"object":"card","rank":${vpid * PARTITIONS + partition}}`);

/** Partition `p`; `sent` hears each key packet it hands over, which nothing here keeps. */
function partition(p: number, sent: (packed: Uint8Array) => void, rows: () => Promise<void>): PartitionClient {
	return {
		async searchKeys(opts): Promise<SearchKeysReply> {
			const n = Math.min(KEYS, opts.offset + opts.limit);
			const entries = Array.from({ length: n }, (_, i) => ({ key: keyOf(i * PARTITIONS + p), vpid: i }));
			const packed = encodeKeyPacket({ total: KEYS, entries });
			sent(packed);
			return { packed, storeKey: `card-store-v1-100-p${p}.store`, sortKeyVersion: 1, shape: "cards" };
		},
		async fetchRows(vpids) {
			await rows();
			return { rowsBytes: encodeRowPacket(vpids.map((v) => rowOf(p, v))), shape: "cards" };
		},
	};
}

const at = (offset: number) =>
	`[${Array.from({ length: Math.min(LIMIT, TOTAL - offset) }, (_, i) => `{"object":"card","rank":${offset + i}}`).join(",")}]`;
const text = (slots: Uint8Array[]) => new TextDecoder().decode(joinJsonArray(slots));

/** The key packets still in memory while `gather` waits for its rows, of those worth counting. */
async function heldAtPhaseTwo(
	gather: (sent: (packed: Uint8Array) => void, rows: () => Promise<void>) => Promise<string>,
	offset: number,
): Promise<{ held: number; sent: number }> {
	// The BUFFER, not the array over it: a view of one key keeps the whole packet's buffer alive.
	const packets: WeakRef<ArrayBufferLike>[] = [];
	const { promise: released, resolve: release } = Promise.withResolvers<void>();
	const { promise: waiting, resolve: arrived } = Promise.withResolvers<void>();
	const page = gather(
		// The deep page's probe sends one key a partition: not what this is about.
		(packed) => packed.byteLength > 1_000 && packets.push(new WeakRef(packed.buffer)),
		() => {
			arrived();
			return released;
		},
	);
	await waiting;
	// A WeakRef made or read in a turn keeps its target through it, so each look is a turn of its own.
	for (let i = 0; i < 4; i++) {
		await new Promise((resolve) => setTimeout(resolve, 0));
		Bun.gc(true);
	}
	const held = packets.filter((p) => p.deref() !== undefined).length;
	release();
	expect(await page).toBe(at(offset));
	return { held, sent: packets.length };
}

describe("a deep page's memory in the coordinator", () => {
	test("every page is the merged order's own slice, to the last and past it", async () => {
		const clients = Array.from({ length: PARTITIONS }, (_, p) =>
			partition(
				p,
				() => {},
				async () => {},
			),
		);
		for (const offset of [0, LIMIT, 9_975, OFFSET, 23_975, TOTAL]) {
			const page = await runTwoPhase(clients, { ...OPTS, offset }, CARDS);
			expect(page.total).toBe(TOTAL);
			expect(text(page.slots)).toBe(offset === TOTAL ? "[]" : at(offset));
		}
	});

	test("a key that is not on the page allocates nothing: views are taken of rows, never of keys", async () => {
		const clients = Array.from({ length: PARTITIONS }, (_, p) =>
			partition(
				p,
				() => {},
				async () => {},
			),
		);
		const subarray = spyOn(Uint8Array.prototype, "subarray");
		const splice = spyOn(Array.prototype, "splice");
		try {
			const page = await runTwoPhase(clients, OPTS, CARDS);
			const views = subarray.mock.calls.length;
			const splices = splice.mock.calls.length;
			expect(page.slots.length).toBe(LIMIT);
			// One a row, out of phase 2's packets. One a key was 24,000.
			expect(views).toBe(LIMIT);
			// Nor is a key's place among the streams made with a splice, which returns an array each time.
			expect(splices).toBe(0);
		} finally {
			splice.mockRestore();
			subarray.mockRestore();
		}
	});

	// The collector scans its stack conservatively and may leave a packet or two it could have freed;
	// before, it could free none of the twelve.
	const FEW = PARTITIONS / 3;

	test("the key packets are gone while phase 2 is awaited", async () => {
		const { held, sent } = await heldAtPhaseTwo(async (heard, rows) => {
			const clients = Array.from({ length: PARTITIONS }, (_, p) => partition(p, heard, rows));
			return text((await runTwoPhase(clients, OPTS, CARDS)).slots);
		}, OFFSET);
		expect(sent).toBe(PARTITIONS);
		expect(held).toBeLessThan(FEW);
	});

	test("a cold gather's grouped replies are gone too, though the group's call is remembered", async () => {
		// Under the probe's threshold, where the group's one call carries the real keys.
		const offset = 9_975;
		const { held, sent } = await heldAtPhaseTwo(async (heard, rows) => {
			const clients = Array.from({ length: PARTITIONS }, (_, p) => partition(p, heard, rows));
			const grouped = Array.from({ length: PARTITIONS - 1 }, (_, p) => p + 1);
			const split = splitClients(
				clients,
				grouped,
				async (opts, inlineRows, shaping): Promise<SearchKeysGroupReply> => ({
					calls: await Promise.all(
						grouped.map(async (p) => ({
							partition: p,
							ok: true as const,
							reply: await (clients[p] as PartitionClient).searchKeys(opts, inlineRows, shaping),
							timing: null,
						})),
					),
				}),
				() => {},
			);
			return text((await runTwoPhase(split, { ...OPTS, offset }, CARDS)).slots);
		}, offset);
		expect(sent).toBe(PARTITIONS);
		expect(held).toBeLessThan(FEW);
	});
});
