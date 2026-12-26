// The oracle-tags blob (src/engine/oracle-tag-partitions.ts): the one encoder both publishers use,
// the reader's refusals, and the router isolate's copy.

import { afterEach, describe, expect, test } from "bun:test";
import {
	encodeOracleTagPartitions,
	forgetOracleTagPartitions,
	ORACLE_TAGS_HEADER,
	OracleTagPartitions,
	oracleTagPartitionsSoon,
	oracleTagsKey,
	oracleTagsOf,
	writeOracleTags,
} from "../../src/engine/oracle-tag-partitions";
import type { Env, StoreManifest } from "../../src/engine/types";

const enc = new TextEncoder();
const dec = new TextDecoder();
const HASH = "fnv1a64-oracle-id-v1";
const expectN = (partitionCount: number) => ({ partitionCount, partitionHash: HASH });

describe("the encoder", () => {
	test("unions every partition's slugs into one sorted line per slug, order- and repeat-insensitive", () => {
		const a = encodeOracleTagPartitions(
			[enc.encode("0\tramp\n0\tremoval\n2\tremoval\n"), enc.encode("11\tramp\n")],
			12,
			HASH,
		);
		const b = encodeOracleTagPartitions(
			[enc.encode("11\tramp\n2\tremoval\n"), enc.encode("0\tremoval\n0\tramp\n0\tramp\n")],
			12,
			HASH,
		);
		expect(dec.decode(a)).toBe(`${ORACLE_TAGS_HEADER}12\t${HASH}\nramp\t801\nremoval\t5\n`);
		expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
	});

	test("an empty partition contributes nothing, and no tags at all is a valid blob", () => {
		const raw = encodeOracleTagPartitions([enc.encode(""), enc.encode("1\tx\n")], 2, HASH);
		expect(OracleTagPartitions.parse(raw, expectN(2)).partitionsOf("x")).toEqual([1]);
		const none = encodeOracleTagPartitions([enc.encode("")], 2, HASH);
		expect(OracleTagPartitions.parse(none, expectN(2)).slugs()).toEqual([]);
		expect(OracleTagPartitions.parse(none, expectN(2)).partitionsOf("x")).toEqual([]);
	});

	test("refuses what would misplace a tag: a partition past the modulus, a malformed line, an unterminated part", () => {
		expect(() => encodeOracleTagPartitions([enc.encode("12\tramp\n")], 12, HASH)).toThrow();
		expect(() => encodeOracleTagPartitions([enc.encode("ramp\n")], 12, HASH)).toThrow();
		expect(() => encodeOracleTagPartitions([enc.encode("1\t\n")], 12, HASH)).toThrow();
		expect(() => encodeOracleTagPartitions([enc.encode("-1\tramp\n")], 12, HASH)).toThrow();
		expect(() => encodeOracleTagPartitions([enc.encode("1\tramp")], 12, HASH)).toThrow();
		expect(() => encodeOracleTagPartitions([enc.encode("1\tra\rmp\n")], 12, HASH)).toThrow();
		expect(() => encodeOracleTagPartitions([], 54, HASH)).toThrow();
	});

	test("a mask spells every partition up to the ceiling exactly", () => {
		const lines = `${Array.from({ length: 48 }, (_, p) => `${p}\tall\n`).join("")}47\tlast\n0\tfirst\n`;
		const tags = OracleTagPartitions.parse(encodeOracleTagPartitions([enc.encode(lines)], 48, HASH), expectN(48));
		expect(tags.partitionsOf("all")).toEqual(Array.from({ length: 48 }, (_, p) => p));
		expect(tags.partitionsOf("last")).toEqual([47]);
		expect(tags.partitionsOf("first")).toEqual([0]);
	});
});

describe("the reader", () => {
	const raw = encodeOracleTagPartitions([enc.encode("3\tramp\n5\tramp\n7\tsynergy-sliver\n")], 12, HASH);

	test("a slug's partitions, ascending; a slug no card carries holds none", () => {
		const tags = OracleTagPartitions.parse(raw, expectN(12));
		expect(tags.partitionsOf("ramp")).toEqual([3, 5]);
		expect(tags.partitionsOf("synergy-sliver")).toEqual([7]);
		expect(tags.partitionsOf("synergy-nothing")).toEqual([]);
		expect(tags.slugs()).toEqual(["ramp", "synergy-sliver"]);
	});

	test("refuses another modulus, another hash, another header or a truncation", () => {
		expect(() => OracleTagPartitions.parse(raw, expectN(11))).toThrow();
		expect(() => OracleTagPartitions.parse(raw, { partitionCount: 12, partitionHash: "other" })).toThrow();
		const text = dec.decode(raw);
		const bad = (s: string) => () => OracleTagPartitions.parse(enc.encode(s), expectN(12));
		expect(bad(text.replace("sylvan-oracle-tags/1", "sylvan-oracle-tags/2"))).toThrow();
		expect(bad(text.slice(0, -1))).toThrow();
		expect(bad(ORACLE_TAGS_HEADER)).toThrow(); // no modulus line
	});

	test("the publisher's walk refuses a line no encoder writes: a bad mask, out of order, repeated, no slug", () => {
		const text = dec.decode(raw);
		const walk = (s: string) => () => OracleTagPartitions.parse(enc.encode(s), expectN(12)).slugs();
		expect(walk(text)()).toEqual(["ramp", "synergy-sliver"]);
		expect(walk(text.replace("ramp\t28", "ramp\t1000"))).toThrow(); // bit 12 of a 12-partition build
		expect(walk(text.replace("ramp\t28", "ramp\t0"))).toThrow();
		expect(walk(text.replace("ramp\t28", "ramp\tzz"))).toThrow();
		expect(walk(text.replace("ramp\t28", "ramp"))).toThrow();
		expect(walk(text.replace("ramp\t28", "\t28"))).toThrow();
		expect(walk(`${text}aaa\t1\n`)).toThrow();
		expect(walk(`${text}synergy-sliver\t1\n`)).toThrow();
		expect(walk(`${text}\n`)).toThrow();
	});

	test("a mask a request cannot read asks every partition, never too few", () => {
		const text = dec.decode(raw);
		const every = Array.from({ length: 12 }, (_, p) => p);
		for (const mask of ["1000", "0", "zz", "", "28 "]) {
			const tags = OracleTagPartitions.parse(enc.encode(text.replace("ramp\t28", `ramp\t${mask}`)), expectN(12));
			expect(tags.partitionsOf("ramp")).toEqual(every);
			expect(tags.partitionsOf("synergy-sliver")).toEqual([7]);
		}
	});

	test("only a whole slug on a slug line matches: not a part of one, the modulus line, or text across lines", () => {
		const lines = "1\tramp\n2\tmana-ramp\n3\tramp-2\n4\t12x\n5\tézé\n";
		const tags = OracleTagPartitions.parse(encodeOracleTagPartitions([enc.encode(lines)], 12, HASH), expectN(12));
		for (const absent of ["", "mana", "ram", "amp", "-2", "12", HASH, "sylvan-oracle-tags/1", "RAMP", "ramp\t2"]) {
			expect({ absent, at: tags.partitionsOf(absent) }).toEqual({ absent, at: [] });
		}
		expect(tags.partitionsOf("ramp\t2\nramp-2")).toEqual([]);
		expect(tags.partitionsOf("ramp")).toEqual([1]);
		expect(tags.partitionsOf("mana-ramp")).toEqual([2]);
		expect(tags.partitionsOf("ramp-2")).toEqual([3]);
		expect(tags.partitionsOf("12x")).toEqual([4]);
		expect(tags.partitionsOf("ézé")).toEqual([5]);
	});

	test("at the size of a real build, every slug reads what was written for it", () => {
		const written = new Map<string, number[]>();
		for (let i = 0; i < 4_600; i++) {
			const mask = ((i * 2_654_435_761) >>> 7) & 0xfff || 1;
			written.set(
				`tag-${(i * 7_919) % 4_600}${i % 3 === 0 ? "-more" : ""}`,
				Array.from({ length: 12 }, (_, p) => p).filter((p) => (mask >> p) & 1),
			);
		}
		const lines = [...written].flatMap(([slug, at]) => at.map((p) => `${p}\t${slug}\n`)).join("");
		const tags = OracleTagPartitions.parse(encodeOracleTagPartitions([enc.encode(lines)], 12, HASH), expectN(12));
		expect(tags.slugs()).toEqual([...written.keys()].sort());
		for (const [slug, at] of written) {
			expect(tags.partitionsOf(slug)).toEqual(at);
			// Its neighbours in the sort, and what sorts before every line or after them all.
			for (const absent of [`${slug}!`, `${slug}~`, slug.slice(0, -1), "!", "~"]) {
				if (!written.has(absent)) expect(tags.partitionsOf(absent)).toEqual([]);
			}
		}
	});

	test("a lookup passes over a few lines, not the blob, however many a query makes", () => {
		const slugs = Array.from({ length: 4_600 }, (_, i) => `synergy-tag-${String(i).padStart(5, "0")}`);
		const lines = slugs.map((slug, i) => `${i % 12}\t${slug}\n`).join("");
		const blob = encodeOracleTagPartitions([enc.encode(lines)], 12, HASH);
		const tags = OracleTagPartitions.parse(blob, expectN(12));
		const { indexOf, lastIndexOf } = String.prototype;
		let passed = 0;
		String.prototype.indexOf = function (this: string, wanted: string, from = 0) {
			const at = indexOf.call(this, wanted, from);
			passed += (at === -1 ? this.length : at) - from;
			return at;
		};
		String.prototype.lastIndexOf = function (this: string, wanted: string, from = this.length) {
			const at = lastIndexOf.call(this, wanted, from);
			passed += from - at;
			return at;
		};
		const most: number[] = [];
		try {
			for (const slug of [slugs[0] as string, slugs[4_599] as string, "synergy-tag-02300x", "zzz", "aaa"]) {
				passed = 0;
				tags.partitionsOf(slug);
				most.push(passed);
			}
		} finally {
			Object.assign(String.prototype, { indexOf, lastIndexOf });
		}
		expect(Math.min(...most)).toBeGreaterThan(0);
		expect(Math.max(...most)).toBeLessThan(blob.byteLength / 50);
	});

	test("slugs outside ASCII are found where the encoder's sort put them", () => {
		const slugs = ["a", "z", "é", "ézé", "\uffee", "\u{1f409}", "\u{1f409}-2"];
		const lines = slugs.map((slug, p) => `${p}\t${slug}\n`).join("");
		const tags = OracleTagPartitions.parse(encodeOracleTagPartitions([enc.encode(lines)], 12, HASH), expectN(12));
		slugs.forEach((slug, p) => {
			expect(tags.partitionsOf(slug)).toEqual([p]);
		});
	});
});

describe("the manifest's word and the isolate's copy", () => {
	afterEach(() => forgetOracleTagPartitions());

	const manifest = (extra: Partial<StoreManifest>): StoreManifest =>
		({
			store_key: "store:card-store-v7-1000",
			built_at: "1000",
			format_version: 7,
			partition_count: 12,
			partition_hash: HASH,
			...extra,
		}) as StoreManifest;

	test("the key is in its build's family; a manifest without both fields names none", () => {
		expect(oracleTagsKey(7, "1000")).toBe("store:card-otags-v7-1000.store:0");
		expect(oracleTagsOf(manifest({ otags_key: oracleTagsKey(7, "1000"), otags_bytes: 9 }))).toEqual({
			key: oracleTagsKey(7, "1000"),
			bytes: 9,
		});
		expect(oracleTagsOf(manifest({ otags_key: oracleTagsKey(7, "1000") }))).toBeNull();
		expect(oracleTagsOf(manifest({ otags_key: "store:manifest", otags_bytes: 9 }))).toBeNull();
		expect(oracleTagsOf(manifest({}))).toBeNull();
	});

	function fakeEnv(): { env: Env; reads: string[]; store: Map<string, Uint8Array> } {
		const store = new Map<string, Uint8Array>();
		const reads: string[] = [];
		const kv = {
			async get(key: string) {
				reads.push(key);
				const v = store.get(key);
				return v === undefined ? null : v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength);
			},
			async put(key: string, value: Uint8Array) {
				store.set(key, new Uint8Array(value));
			},
		};
		return { env: { STORE_KV: kv } as unknown as Env, reads, store };
	}

	test("published, read back once per build, and checked against the manifest", async () => {
		const { env, reads, store } = fakeEnv();
		const raw = encodeOracleTagPartitions([enc.encode("4\tramp\n")], 12, HASH);
		const published = await writeOracleTags(env.STORE_KV, 7, "1000", raw);
		expect(published.key).toBe(oracleTagsKey(7, "1000"));
		const m = manifest({ otags_key: published.key, otags_bytes: published.bytes });
		const waits: Promise<unknown>[] = [];
		const first = await oracleTagPartitionsSoon(env, m, (p) => waits.push(p), 5_000);
		expect(first?.partitionsOf("ramp")).toEqual([4]);
		await oracleTagPartitionsSoon(env, m, (p) => waits.push(p), 5_000);
		expect(reads).toEqual([published.key]);
		// Another build's manifest is another key, read on its own.
		const other = { ...m, built_at: "2000", otags_key: oracleTagsKey(7, "2000") };
		store.set(oracleTagsKey(7, "2000"), store.get(published.key) as Uint8Array);
		expect((await oracleTagPartitionsSoon(env, other, () => {}, 5_000))?.partitionsOf("ramp")).toEqual([4]);
		expect(reads).toHaveLength(2);
	});

	test("a blob of the wrong length or modulus is refused, and so is a missing one: the gather asks everyone", async () => {
		const { env } = fakeEnv();
		const raw = encodeOracleTagPartitions([enc.encode("4\tramp\n")], 12, HASH);
		const published = await writeOracleTags(env.STORE_KV, 7, "1000", raw);
		expect(
			await oracleTagPartitionsSoon(
				env,
				manifest({ otags_key: published.key, otags_bytes: published.bytes + 1 }),
				() => {},
			),
		).toBeNull();
		forgetOracleTagPartitions();
		expect(
			await oracleTagPartitionsSoon(
				env,
				manifest({ otags_key: published.key, otags_bytes: published.bytes, partition_count: 11 }),
				() => {},
			),
		).toBeNull();
		forgetOracleTagPartitions();
		expect(
			await oracleTagPartitionsSoon(env, manifest({ otags_key: oracleTagsKey(7, "9"), otags_bytes: 10 }), () => {}),
		).toBeNull();
		expect(await oracleTagPartitionsSoon(env, manifest({}), () => {})).toBeNull();
	});

	test("a read slower than the wait is not waited for; the next request has it", async () => {
		const { env } = fakeEnv();
		const raw = encodeOracleTagPartitions([enc.encode("4\tramp\n")], 12, HASH);
		const published = await writeOracleTags(env.STORE_KV, 7, "1000", raw);
		const slowKv = {
			get: async (key: string, opts: unknown) => {
				await new Promise((r) => setTimeout(r, 50));
				return (env.STORE_KV as unknown as { get: (k: string, o: unknown) => Promise<unknown> }).get(key, opts);
			},
		};
		const slow = { STORE_KV: slowKv } as unknown as Env;
		const m = manifest({ otags_key: published.key, otags_bytes: published.bytes });
		const waits: Promise<unknown>[] = [];
		expect(await oracleTagPartitionsSoon(slow, m, (p) => waits.push(p), 5)).toBeNull();
		await Promise.all(waits);
		expect((await oracleTagPartitionsSoon(slow, m, () => {}, 0))?.partitionsOf("ramp")).toEqual([4]);
	});
});
