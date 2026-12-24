// What an engine object makes of the tags a search was sent with (src/engine/tag-check.ts).

import { afterEach, beforeEach, expect, test } from "bun:test";
import { ARCHIVE_FORMAT_VERSION } from "../../src/engine/store-kv";
import { forgetLiveTagAliases, tagAliasesKey } from "../../src/engine/tag-aliases";
import {
	checkTagSpellings,
	corrected,
	decodeTagCheck,
	encodeTagCheck,
	fromWire,
	namesNoTag,
	toWire,
} from "../../src/engine/tag-check";
import type { Env, WireTagSpellings } from "../../src/engine/types";
import { FakeKV } from "../routes/harness";

const MAP = {
	oracle: { "old-name": "new-name", kept: "same" },
	art: { flames: "fire" },
	oracle_fold_groups: {},
	art_fold_groups: { blackbeard: ["black-beard", "edward-teach"] },
};

let kv: FakeKV;
const env = () => ({ STORE_KV: kv }) as unknown as Env;
const asked = (oracle: [string, string[]][], art: [string, string[]][] = []): WireTagSpellings => {
	const list = (of: [string, string[]][]) => of.map(([slug, to]) => ({ slug, to }));
	return { build: "1000", oracle: list(oracle), art: list(art) };
};

beforeEach(() => {
	forgetLiveTagAliases();
	kv = new FakeKV();
	kv.put(tagAliasesKey(ARCHIVE_FORMAT_VERSION, "2000"), JSON.stringify(MAP));
});
afterEach(() => forgetLiveTagAliases());

test("the same build reads nothing and corrects nothing", async () => {
	const check = await checkTagSpellings(env(), asked([["old-name", ["old-name"]]]), "1000");
	expect(check).toEqual({ build: "1000", oracle: [], art: [] });
	expect(kv.reads).toEqual([]);
});

test("another build names the tags it resolves otherwise, and only those", async () => {
	const check = await checkTagSpellings(
		env(),
		asked(
			[
				["old-name", ["old-name"]],
				["kept", ["same"]],
				["plain", ["plain"]],
				["gone", ["was-an-alias"]],
			],
			[
				["flames", ["fire"]],
				["black-beard", ["black-beard"]],
				["blackbeard", ["black-beard", "edward-teach"]],
				// An oracle alias means nothing among the art tags.
				["old-name", ["old-name"]],
			],
		),
		"2000",
	);
	expect(check).toEqual({
		build: "2000",
		oracle: [
			{ slug: "old-name", to: ["new-name"] },
			{ slug: "gone", to: ["gone"] },
		],
		art: [{ slug: "black-beard", to: ["black-beard", "edward-teach"] }],
	});
});

test("two slugs are not the one slug with a comma in it, nor the same two in another order", async () => {
	const groups = { oracle: {}, art: {}, oracle_fold_groups: { x: ["a", "b"] }, art_fold_groups: {} };
	kv.put(tagAliasesKey(ARCHIVE_FORMAT_VERSION, "4000"), JSON.stringify(groups));
	const theirs = [{ slug: "x", to: ["a", "b"] }];
	for (const [mine, corrections] of [
		[["a,b"], theirs],
		[["a"], theirs],
		[["a", "b", "c"], theirs],
		[["b", "a"], theirs],
		[["a", "b"], []],
	] as const) {
		const check = await checkTagSpellings(env(), asked([["x", [...mine]]]), "4000");
		expect({ mine, oracle: check?.oracle }).toEqual({ mine, oracle: [...corrections] });
	}
});

test("a build whose map is not there, does not read, or is not named says nothing", async () => {
	const one = asked([["old-name", ["old-name"]]]);
	expect(await checkTagSpellings(env(), one, "3000")).toBeUndefined();
	expect(await checkTagSpellings(env(), one, "")).toBeUndefined();
	expect(await checkTagSpellings(env(), { ...one, build: "" }, "")).toBeUndefined();
	kv.failOn.add(tagAliasesKey(ARCHIVE_FORMAT_VERSION, "2000"));
	expect(await checkTagSpellings(env(), one, "2000")).toBeUndefined();
	expect(await checkTagSpellings({} as Env, one, "2000")).toBeUndefined();
});

test("corrections replace the tags they name, of their own kind, and keep the rest", () => {
	const both: [string, string[]][] = [
		["a", ["a"]],
		["b", ["b"]],
	];
	const spellings = fromWire(asked(both, both));
	const now = { build: "2000", oracle: [{ slug: "b", to: ["c", "d"] }], art: [] };
	const fixed: [string, string[]][] = [
		["a", ["a"]],
		["b", ["c", "d"]],
	];
	expect(toWire("1000", corrected(spellings, now))).toEqual(asked(fixed, both));
	expect(toWire("1000", corrected(spellings, { ...now, oracle: [], art: now.oracle }))).toEqual(asked(both, fixed));
	expect([namesNoTag(now), namesNoTag(asked([], [["a", ["b"]]])), namesNoTag(asked([]))]).toEqual([false, false, true]);
});

test("a check crosses as a header whatever letters its slugs hold", () => {
	const check = asked([["éowyn", ["éowyn-剣", "a,b"]]]);
	expect(decodeTagCheck(new Headers({ x: encodeTagCheck(check) }).get("x"))).toEqual(check);
	expect(decodeTagCheck(null)).toBeUndefined();
});
