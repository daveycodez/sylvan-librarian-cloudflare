// LZ4 on a gather's large first-page card replies (src/engine/reply-lz4.ts), against the COMMITTED
// wasm codec. What is pinned: the page is the raw page's bytes whatever each partition sends back —
// a frame, a raw packet it would not shrink, or a raw packet from a build that never heard of the
// ask; only the one ask that carries whole cards offers the encoding; an accepted reply is decoded
// once and a superseded one never; and nothing malformed gets past the lengths into wasm, or past
// the checksum out of it. The object's own wiring (the var, hedges, the relay) is in rendezvous.test.ts.

import { describe, expect, test } from "bun:test";
import {
	encodeKeyPacket,
	encodeRowPacket,
	type GatherShaping,
	joinJsonArray,
	type PartitionClient,
	type RowShaping,
	runTwoPhase,
	type SearchKeysReply,
} from "../../src/engine/gather";
import {
	decodeReply,
	encodeReply,
	REPLY_LZ4,
	REPLY_LZ4_MAX_RAW,
	REPLY_LZ4_MIN_RAW,
	replyLz4Share,
} from "../../src/engine/reply-lz4";
import { type GroupedKeys, splitClients } from "../../src/engine/sibling-split";
import type { EngineSearchOptions } from "../../src/engine/types";
import { newEngine } from "./wasm-engine";

const engine = newEngine();
interface Lz4Glue {
	reply_lz4_encode(packet: Uint8Array): Uint8Array;
	reply_lz4_decode(frame: Uint8Array): Uint8Array;
}
const encode = (packet: Uint8Array) => engine.use((g) => (g as unknown as Lz4Glue).reply_lz4_encode(packet));
const decode = (frame: Uint8Array) => engine.use((g) => (g as unknown as Lz4Glue).reply_lz4_decode(frame));

const ASK: RowShaping = { shape: "cards", baseUrl: "https://x", accept: REPLY_LZ4 };
/** Repetitive bytes whose key-packet header counts inline rows, as a card reply's does. */
const text = (len: number) => Uint8Array.from({ length: len }, (_, i) => i % 251);
const noise = (len: number) => {
	let state = 0x9e3779b9;
	return Uint8Array.from({ length: len }, () => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return state & 0xff;
	});
};
const replyOf = (over: Partial<SearchKeysReply>): SearchKeysReply => ({
	packed: new Uint8Array(),
	storeKey: "card-store-v1-100-p0.store",
	sortKeyVersion: 1,
	shape: "cards",
	...over,
});

describe("SEARCH_REPLY_LZ4", () => {
	test("on, a percentage, and off for everything else", () => {
		expect(replyLz4Share("on")).toBe(1);
		expect([replyLz4Share("1"), replyLz4Share("50"), replyLz4Share(100)]).toEqual([0.01, 0.5, 1]);
		for (const off of [undefined, null, "", "off", "0", "101", "-5", "5.5", "50%", "true", "ON"]) {
			expect(replyLz4Share(off)).toBe(0);
		}
	});
});

describe("what a partition sends", () => {
	test("a frame at both ends of the bounds, which decodes to the packet's bytes", () => {
		for (const len of [REPLY_LZ4_MIN_RAW, 150_001, REPLY_LZ4_MAX_RAW]) {
			const packet = text(len);
			const sent = encodeReply(packet, 25, ASK, encode);
			expect(sent.encoding).toBe(REPLY_LZ4);
			expect(sent.packed.byteLength).toBeLessThan(len);
			const reply = replyOf(sent);
			const wire = sent.packed.slice();
			expect(Bun.deepEquals(decodeReply(reply, REPLY_LZ4, decode), packet)).toBe(true);
			// The reply still holds what crossed the wire, for whoever measures it.
			expect(reply.packed).toBe(sent.packed);
			expect(Bun.deepEquals(reply.packed, wire)).toBe(true);
		}
	});

	test("the packet itself, never touching wasm, when the ask or the size rules it out", () => {
		const refuse = () => {
			throw new Error("encoded a reply that must stay raw");
		};
		const packet = text(100_000);
		const raw: [Uint8Array, number, RowShaping][] = [
			[packet, 25, { shape: "cards", baseUrl: "" }],
			[packet, 25, { ...ASK, accept: "lz4-xxh3-v2" as never }],
			[packet, 25, { ...ASK, shape: "rows" }],
			[packet, 25, { ...ASK, shape: "columns" }],
			[packet, 0, ASK],
			[text(REPLY_LZ4_MIN_RAW - 1), 25, ASK],
			[text(REPLY_LZ4_MAX_RAW + 1), 25, ASK],
		];
		for (const [packed, inline, shaping] of raw) {
			const sent = encodeReply(packed, inline, shaping, refuse);
			expect(sent).toEqual({ packed });
			expect(sent.packed).toBe(packed);
		}
	});

	test("the packet itself when it carries no row, however many were asked for", () => {
		// `unique=art`: every match an artwork two cards share, so all candidates and no entries.
		const packed = encodeKeyPacket({
			total: 0,
			entries: [],
			shared: Array.from({ length: 600 }, (_, i) => ({
				art: new Uint8Array(16).fill(i),
				rank: new Uint8Array(20),
				key: new Uint8Array(20),
				vpid: i,
			})),
		});
		expect(packed.byteLength).toBeGreaterThan(REPLY_LZ4_MIN_RAW);
		expect(encodeReply(packed, 30, ASK, encode)).toEqual({ packed });
	});

	test("the packet itself when a frame would be no smaller", () => {
		const packed = noise(40_000);
		expect(encodeReply(packed, 25, ASK, encode).packed).toBe(packed);
		expect("encoding" in encodeReply(packed, 25, ASK, encode)).toBe(false);
	});
});

describe("what a coordinator refuses", () => {
	const packet = text(100_000);
	const frame = encode(packet);
	const mutated = (at: number, word: number) => {
		const f = frame.slice();
		new DataView(f.buffer).setUint32(at, word, true);
		return f;
	};
	/** Whether the refusal came before wasm was handed anything. */
	const attempt = (over: Partial<SearchKeysReply>, accepted: typeof REPLY_LZ4 | null = REPLY_LZ4) => {
		let crossed = false;
		const run = () =>
			decodeReply(replyOf({ encoding: REPLY_LZ4, packed: frame, ...over }), accepted ?? undefined, (f) => {
				crossed = true;
				return decode(f);
			});
		return { run, crossed: () => crossed };
	};

	test("an encoding it did not ask for, does not know, or on rows that are not cards", () => {
		for (const { run, crossed } of [
			attempt({}, null),
			attempt({ encoding: "zstd" as never }),
			attempt({ shape: "rows" }),
			attempt({ shape: undefined }),
		]) {
			expect(run).toThrow(/which was not asked for/);
			expect(crossed()).toBe(false);
		}
	});

	test("bad lengths, before a byte crosses into wasm", () => {
		const marked = (raw: number) => 0x8000_0000 + raw;
		for (const packed of [
			new Uint8Array(),
			frame.subarray(0, 12),
			frame.subarray(0, frame.byteLength - 1),
			new Uint8Array([...frame, 0]),
			new Uint8Array(REPLY_LZ4_MAX_RAW),
			new Uint8Array(8 * 1024 * 1024),
			packet,
			mutated(0, packet.byteLength), // the xxh3 bit lost
			mutated(0, marked(REPLY_LZ4_MIN_RAW - 1)),
			mutated(0, marked(REPLY_LZ4_MAX_RAW + 1)),
			mutated(0, 0xffff_ffff),
			mutated(4, 0xffff_ffff),
			mutated(4, 0),
		]) {
			const { run, crossed } = attempt({ packed });
			expect(run).toThrow(/^gather: a \d+-byte lz4-xxh3-v1 reply/);
			expect(crossed()).toBe(false);
		}
	});

	test("the raw length it names is the one declared, without the checksum bit beside it", () => {
		const low = attempt({ packed: mutated(0, 0x8000_0000 + REPLY_LZ4_MIN_RAW - 1) }).run;
		expect(low).toThrow(new RegExp(` of ${REPLY_LZ4_MIN_RAW - 1} raw$`));
		const unmarked = attempt({ packed: mutated(0, packet.byteLength) }).run;
		expect(unmarked).toThrow(new RegExp(` of ${packet.byteLength} raw and no xxh3 sum$`));
	});

	test("a corrupt block or a raw length the block does not decode to, in wasm, which then still works", () => {
		for (const at of [8, 12, 60, frame.byteLength - 1]) {
			const packed = frame.slice();
			packed[at] = (packed[at] as number) ^ 1;
			expect(attempt({ packed }).run).toThrow(/checksum mismatch/);
		}
		for (const raw of [packet.byteLength - 1, packet.byteLength + 1]) {
			expect(attempt({ packed: mutated(0, 0x8000_0000 + raw) }).run).toThrow(/reply_lz4_decode/);
		}
		expect(Bun.deepEquals(attempt({}).run(), packet)).toBe(true);
	});

	test("a frame that arrives as a view into a larger buffer is read at its own offset", () => {
		const held = new Uint8Array(frame.byteLength + 7);
		held.set(frame, 5);
		const packed = held.subarray(5, 5 + frame.byteLength);
		expect(Bun.deepEquals(attempt({ packed }).run(), packet)).toBe(true);
	});
});

// ── the whole gather ─────────────────────────────────────────────────────────────────────────────

const OPTS: EngineSearchOptions = {
	filterTreeJson: "{}",
	unique: "printing",
	prefer: "default",
	orderby: "name",
	direction: "asc",
	limit: 60,
	offset: 0,
	fields: ["name"],
};

/** ~3KB of card that repeats itself, as a card object's URIs and legalities do. */
const card = (p: number, vpid: number) =>
	new TextEncoder().encode(
		`{"object":"card","name":"p${p}v${vpid}","uris":[${Array.from({ length: 40 }, (_, i) => `"https://x/cards/p${p}v${vpid}/face/${i}?format=image&version=normal"`).join(",")}]}`,
	);

interface Peer {
	/** A build before the encoding: it ignores `accept`. */
	old?: boolean;
	/** Rows too small for the packet to reach the lower bound. */
	small?: boolean;
	/** Answers from this build until refreshed or asked again. */
	staleFor?: number;
	sortKeyVersion?: number;
	shape?: "rows";
}

function fleet(peers: Peer[]) {
	const asks: { p: number; opts: EngineSearchOptions; inlineRows: number; shaping: RowShaping }[] = [];
	const replies: SearchKeysReply[] = [];
	const rowAsks: RowShaping[] = [];
	const clients = peers.map((peer, p): PartitionClient => {
		const row = (vpid: number) =>
			peer.small ? new TextEncoder().encode(`{"object":"card","name":"p${p}v${vpid}"}`) : card(p, vpid);
		let stale = peer.staleFor ?? 0;
		return {
			async searchKeys(opts, inlineRows, shaping) {
				asks.push({ p, opts, inlineRows, shaping });
				const window = Array.from({ length: 40 }, (_, i) => ({
					key: new Uint8Array([i, p]),
					vpid: i,
				})).slice(opts.offset, opts.offset + opts.limit);
				const packed = encodeKeyPacket({
					total: 40,
					entries: window,
					inlineRows: window.slice(0, inlineRows).map((e) => row(e.vpid)),
				});
				const build = stale-- > 0 ? 99 : 100;
				const reply: SearchKeysReply = {
					...(peer.old ? { packed } : encodeReply(packed, inlineRows, shaping, encode)),
					storeKey: `card-store-v1-${build}-p${p}.store`,
					sortKeyVersion: peer.sortKeyVersion ?? 1,
					shape: peer.shape ?? shaping.shape,
				};
				replies.push(reply);
				return reply;
			},
			async fetchRows(vpids, _fields, _storeKey, shaping) {
				rowAsks.push(shaping);
				return { rowsBytes: encodeRowPacket(vpids.map(row)), shape: shaping.shape };
			},
		};
	});
	return { clients, asks, replies, rowAsks };
}

const RAW: GatherShaping = {
	shape: "cards",
	baseUrl: "https://x",
	reshape: () => {
		throw new Error("nothing here is reshaped");
	},
};

/** A gather in the LZ4 arm, counting what it decodes. */
function lz4() {
	const decoded: Uint8Array[] = [];
	const shaping: GatherShaping = {
		...RAW,
		decodeLz4: (frame) => {
			decoded.push(frame);
			return decode(frame);
		},
	};
	return { decoded, shaping };
}

const noWait = async () => {};
async function pageOf(clients: PartitionClient[], shaping: GatherShaping, opts = OPTS) {
	const page = await runTwoPhase(clients, opts, shaping, noWait);
	return { ...page, slots: undefined, bytes: new TextDecoder().decode(joinJsonArray(page.slots)) };
}

describe("the page is the raw page", () => {
	test("from a fleet that compresses, one that does not, and every mixture of the two", async () => {
		const expected = await pageOf(fleet([{}, {}, {}]).clients, RAW);
		for (let mix = 0; mix < 8; mix++) {
			const { clients, replies } = fleet([0, 1, 2].map((p) => ({ old: (mix & (1 << p)) !== 0 })));
			const { decoded, shaping } = lz4();
			expect(await pageOf(clients, shaping)).toEqual(expected);
			const encoded = replies.filter((r) => r.encoding === REPLY_LZ4);
			expect(encoded).toHaveLength([0, 1, 2].filter((p) => (mix & (1 << p)) === 0).length);
			// Once each, from the bytes the reply still holds.
			expect(decoded).toEqual(encoded.map((r) => r.packed));
		}
	});

	test("with a reply too small to compress among them", async () => {
		const peers = [{}, { small: true }, {}];
		const { clients, replies } = fleet(peers);
		const { decoded, shaping } = lz4();
		expect(await pageOf(clients, shaping)).toEqual(await pageOf(fleet(peers).clients, RAW));
		expect(replies.map((r) => r.encoding)).toEqual([REPLY_LZ4, undefined, REPLY_LZ4]);
		expect(decoded).toHaveLength(2);
	});

	test("a straggler's compressed reply from the old build is dropped undecoded, and its second ask offers LZ4 again", async () => {
		const { clients, asks, replies } = fleet([{}, { staleFor: 1 }, {}]);
		const { decoded, shaping } = lz4();
		expect(await pageOf(clients, shaping)).toEqual(await pageOf(fleet([{}, {}, {}]).clients, RAW));
		expect(asks.map((a) => a.p)).toEqual([0, 1, 2, 1]);
		expect(asks.every((a) => a.shaping.accept === REPLY_LZ4)).toBe(true);
		expect(replies.every((r) => r.encoding === REPLY_LZ4)).toBe(true);
		expect(decoded).toHaveLength(3);
		expect(decoded).not.toContain((replies[1] as SearchKeysReply).packed);
	});

	test("through a split gather's relay, which hands frames on as they came", async () => {
		const { clients, asks, replies } = fleet([{}, {}, {}, { old: true }]);
		const sent: RowShaping[] = [];
		const split = splitClients(
			clients,
			[1, 2, 3],
			async (opts, inline, shaping) => {
				sent.push(shaping);
				return {
					calls: await Promise.all(
						[1, 2, 3].map(async (partition): Promise<GroupedKeys> => {
							// Partition 2's entry fails: the gather asks it itself, and offers LZ4 again.
							if (partition === 2) return { partition, ok: false, error: "lost", timing: null };
							const reply = await (clients[partition] as PartitionClient).searchKeys(opts, inline, shaping);
							return { partition, ok: true, reply: structuredClone(reply), timing: null };
						}),
					),
				};
			},
			() => {},
		);
		const { decoded, shaping } = lz4();
		expect(await pageOf(split, shaping)).toEqual(await pageOf(fleet([{}, {}, {}, {}]).clients, RAW));
		expect(sent.map((s) => s.accept)).toEqual([REPLY_LZ4]);
		expect(asks.map((a) => [a.p, a.shaping.accept]).sort()).toEqual([0, 1, 2, 3].map((p) => [p, REPLY_LZ4]));
		expect(replies.filter((r) => r.encoding === REPLY_LZ4)).toHaveLength(3);
		expect(decoded).toHaveLength(3);
	});
});

describe("only the ask that carries whole cards offers LZ4", () => {
	test("off: the ask is exactly what it was, and nothing is encoded", async () => {
		const { clients, asks, replies } = fleet([{}, {}]);
		await pageOf(clients, RAW);
		for (const a of asks) expect(Object.keys(a.shaping).sort()).toEqual(["baseUrl", "reshape", "shape"]);
		expect(replies.every((r) => !("encoding" in r))).toBe(true);
	});

	test("on: no function crosses with the offer, and phase 2 is asked as it always was", async () => {
		// All of one partition's rows are wanted, past what it carried inline: phase 2 fetches them.
		const { clients, asks, rowAsks } = fleet([{}, {}, {}]);
		await runTwoPhase(clients, { ...OPTS, limit: 120 }, lz4().shaping, noWait);
		for (const a of asks) expect(a.shaping).toEqual(ASK);
		const few = fleet([{}, {}, {}]);
		const skewed = few.clients.map((c, p) =>
			p === 0
				? c
				: {
						...c,
						searchKeys: async (): Promise<SearchKeysReply> => ({
							packed: encodeKeyPacket({ total: 0, entries: [] }),
							storeKey: `card-store-v1-100-p${p}.store`,
							sortKeyVersion: 1,
							shape: "cards",
						}),
					},
		);
		await runTwoPhase(skewed, OPTS, lz4().shaping, noWait);
		expect(few.rowAsks).toHaveLength(1);
		for (const s of [...rowAsks, ...few.rowAsks]) {
			expect("accept" in s || "decodeLz4" in s).toBe(false);
		}
	});

	test("a later page, the deep-page probe, rows and columns are asked raw even when it is on", async () => {
		for (const [opts, shape] of [
			[{ ...OPTS, offset: 10 }, "cards"],
			[{ ...OPTS, offset: 20_000 }, "cards"],
			[OPTS, "rows"],
			[OPTS, "columns"],
		] as const) {
			const { clients, asks, replies } = fleet([{}, {}]);
			const { decoded, shaping } = lz4();
			await runTwoPhase(clients, opts, { ...shaping, shape }, noWait);
			expect(asks.length).toBeGreaterThan(0);
			expect(asks.some((a) => "accept" in a.shaping)).toBe(false);
			expect(replies.some((r) => "encoding" in r)).toBe(false);
			expect(decoded).toEqual([]);
		}
	});
});

describe("replies are checked before any of them is decoded", () => {
	const refusal = async (peers: Peer[]) => {
		const { clients } = fleet(peers);
		const { decoded, shaping } = lz4();
		const err = await runTwoPhase(clients, OPTS, shaping, noWait).catch((e) => e as Error);
		return { message: String((err as Error).message), decoded };
	};

	test("generation, sort-key version, shape", async () => {
		for (const [peers, message] of [
			[[{}, { staleFor: 9 }], /another generation/],
			[[{}, { sortKeyVersion: 2 }], /sort-key version 2/],
			[[{}, { shape: "rows" }], /carried rows rows where cards was asked/],
		] as [Peer[], RegExp][]) {
			const got = await refusal(peers);
			expect(got.message).toMatch(message);
			expect(got.decoded).toEqual([]);
		}
	});

	test("the one build the caller can use: any other is reported, with nothing decoded or fetched", async () => {
		const { clients, asks, rowAsks } = fleet([{}, {}, {}]);
		const { decoded, shaping } = lz4();
		const other = await runTwoPhase(clients, OPTS, { ...shaping, onlyBuild: "99" }, noWait);
		expect(other).toMatchObject({ total: 0, slots: [], builtAt: "100" });
		expect(decoded).toEqual([]);
		expect(rowAsks).toEqual([]);
		for (const a of asks) expect(a.shaping).toEqual(ASK);
		expect(await pageOf(clients, { ...shaping, onlyBuild: "100" })).toEqual(await pageOf(clients, RAW));
	});

	test("an encoded reply to an ask that wanted plain bytes: the deep probe, and the rows asked of an older build", async () => {
		const label = (client: PartitionClient): PartitionClient => ({
			...client,
			searchKeys: async (...args) => ({ ...(await client.searchKeys(...args)), encoding: "unknown-v2" as never }),
		});
		const probed = fleet([{}]).clients.map(label);
		await expect(runTwoPhase(probed, { ...OPTS, offset: 20_000 }, lz4().shaping, noWait)).rejects.toThrow(
			/encoded as unknown-v2, which was not asked for/,
		);
		const [plain] = fleet([{}]).clients as [PartitionClient];
		const labelled = label(plain);
		const refuses: PartitionClient = {
			...labelled,
			searchKeys: async (opts, inline, shaping) => {
				if (shaping.shape !== "rows") throw new Error(`unknown row shape "${shaping.shape}": expected "rows"`);
				return labelled.searchKeys(opts, inline, shaping);
			},
		};
		await expect(runTwoPhase([refuses], OPTS, { ...RAW, shape: "columns" }, noWait)).rejects.toThrow(
			/encoded as unknown-v2, which was not asked for/,
		);
	});

	test("a peer that encodes unasked fails the page rather than being read", async () => {
		const { clients } = fleet([{}]);
		const forced: PartitionClient = {
			...(clients[0] as PartitionClient),
			searchKeys: (opts, inline) => (clients[0] as PartitionClient).searchKeys(opts, inline, ASK),
		};
		await expect(runTwoPhase([forced], OPTS, RAW, noWait)).rejects.toThrow(/which was not asked for/);
	});
});
