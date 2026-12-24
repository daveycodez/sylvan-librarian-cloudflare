/**
 * LZ4 on the large replies of a gather's first phase, between Durable Objects. OFF unless the
 * SEARCH_REPLY_LZ4 var says otherwise (.env.example has its values and how to compare the arms).
 *
 * WHAT IS COMPRESSED. A first page of card objects comes back from each sibling as one key packet of
 * 32–256KiB, most of it JSON that repeats itself. In the 2026-12-23 lab (43 queries, twelve
 * partitions, Node) one LZ4 frame a reply took 46.6MB to 14.3MB. The work it costs is the sender's
 * encode and the coordinator's decode; whether fewer bytes buy that time back between real objects
 * is NOT known, which is why this is a switch and not the default.
 *
 * HOW IT IS NEGOTIATED. The coordinator names the encoding in the ask (`RowShaping.accept`), and a
 * reply that used it says so (`SearchKeysReply.encoding`); the bytes are never inspected to find
 * out. A sibling on a build before this ignores `accept` and answers raw; a coordinator on one never
 * sends it, so it is never sent a frame. The ask travels inside the shaping, so the retry, the
 * hedge, the neighbour's copy and a split gather's relay all repeat it, and a frame crosses the
 * relay as it was sent.
 *
 * WHAT STAYS RAW: this object's own partition, every page but the first, row and column shapes (a CSV
 * page's among them, csv-page.ts), the deep-page probe, phase 2, a packet with no rows in it or
 * outside the bounds, and one a frame would not shrink.
 *
 * WHERE IT IS UNDONE. Once per accepted reply, in runTwoPhase, after the replies agree on a build (the
 * caller's, where it can use only one), a sort-key version and a shape, and the caller still wants
 * them. `reply.packed` keeps the bytes that crossed the wire.
 */

import type { RowShaping, SearchKeysReply } from "./gather";

/** The one encoding there is: a 12-byte header (raw length with the top bit set, block length, low
 * half of the block's xxh3-64; u32 LE each) and one LZ4 block — engine/wasm `reply_lz4_encode`. A
 * change to either is a new name. */
export const REPLY_LZ4 = "lz4-xxh3-v1";
export type ReplyEncoding = typeof REPLY_LZ4;

/** The raw packets worth a frame, inclusive. Twinned in engine/wasm (REPLY_LZ4_MIN_RAW, _MAX_RAW). */
export const REPLY_LZ4_MIN_RAW = 32 * 1024;
export const REPLY_LZ4_MAX_RAW = 256 * 1024;

/** Where a key packet counts its inline rows (gather.ts decodeKeyPacket). */
const KEY_PACKET_INLINE_AT = 12;
const FRAME_HEADER = 12;
/** The header bit that says the checksum is xxh3, which every reply's is. */
const FRAME_XXH3 = 0x8000_0000;

/**
 * The share of eligible gathers, 0 to 1, that SEARCH_REPLY_LZ4 asks to compress: "on" is all of
 * them, an integer 1–100 that percentage. Unset, "off" and anything unrecognised are none.
 */
export function replyLz4Share(setting: unknown): number {
	const value = String(setting ?? "").trim();
	if (value === "on") return 1;
	return /^\d{1,3}$/.test(value) && Number(value) <= 100 ? Number(value) / 100 : 0;
}

/** What a partition sends for `packed`: a frame, labelled, when it was asked for one and it is smaller. */
export function encodeReply(
	packed: Uint8Array,
	inlineRows: number,
	shaping: RowShaping,
	encode: (packet: Uint8Array) => Uint8Array,
): Pick<SearchKeysReply, "packed" | "encoding"> {
	if (shaping.accept !== REPLY_LZ4 || shaping.shape !== "cards" || inlineRows <= 0) return { packed };
	if (packed.byteLength < REPLY_LZ4_MIN_RAW || packed.byteLength > REPLY_LZ4_MAX_RAW) return { packed };
	// The rows it CARRIES, not the rows asked for: a `unique=art` packet can be all candidates.
	if (new DataView(packed.buffer, packed.byteOffset).getUint32(KEY_PACKET_INLINE_AT, true) === 0) return { packed };
	const frame = encode(packed);
	return frame.byteLength > 0 && frame.byteLength < packed.byteLength
		? { packed: frame, encoding: REPLY_LZ4 }
		: { packed };
}

/**
 * The key packet in `reply`: its own bytes, or what its frame holds. The frame's lengths are checked
 * here, before any of it is copied into wasm or an output is allocated there; the engine checks them
 * again with the checksum. Throws on an encoding `accepted` does not name, and on a bad frame: like
 * every other wire mismatch in the gather, it is a loud failure rather than a page built from it.
 */
export function decodeReply(
	reply: SearchKeysReply,
	accepted: ReplyEncoding | undefined,
	decode: ((frame: Uint8Array) => Uint8Array) | undefined,
): Uint8Array {
	const { packed, encoding } = reply;
	if (encoding === undefined) return packed;
	if (encoding !== accepted || decode === undefined || reply.shape !== "cards") {
		throw new Error(`gather: a ${reply.shape ?? "unshaped"} reply is encoded as ${encoding}, which was not asked for`);
	}
	const size = packed.byteLength;
	if (size <= FRAME_HEADER || size >= REPLY_LZ4_MAX_RAW) throw new Error(`gather: a ${size}-byte ${encoding} reply`);
	const header = new DataView(packed.buffer, packed.byteOffset, FRAME_HEADER);
	const word = header.getUint32(0, true);
	const raw = word - FRAME_XXH3;
	const block = header.getUint32(4, true);
	if (raw < REPLY_LZ4_MIN_RAW || raw > REPLY_LZ4_MAX_RAW || size >= raw || block !== size - FRAME_HEADER) {
		const sum = word < FRAME_XXH3 ? " and no xxh3 sum" : "";
		throw new Error(
			`gather: a ${size}-byte ${encoding} reply declares ${block} bytes of ${word % FRAME_XXH3} raw${sum}`,
		);
	}
	const packet = decode(packed);
	if (packet.byteLength !== raw) {
		throw new Error(`gather: a ${encoding} reply decoded to ${packet.byteLength} bytes, not ${raw}`);
	}
	return packet;
}
