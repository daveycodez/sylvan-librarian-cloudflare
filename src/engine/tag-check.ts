// Whether a tag search was spelled as the store build that answered it spells its tags.
//
// Tags are resolved in the Worker, through the alias map of the build its manifest names. A publish
// writes that manifest and then tells the engine objects, and the Worker's copy is minutes old on top,
// so for a few minutes the two are on different builds, in either order. A tag that changed its
// spelling in between matches nothing on the other build, and that empty page would be cached.
//
// THE OBJECT THAT ANSWERS DOES THE CHECKING. It knows its build, it is allowed 30 s of CPU where a
// request of the Worker has 10 ms, and reading a second alias map costs about 1 ms of that. So a tag
// search carries what each of its tags was resolved to, and the reply carries the ones this build
// resolves otherwise: nothing at all to read while both are on one build.

import { EMPTY_TAG_ALIASES, spellTags, type TagSpellings } from "../parser/card-query-nodes";
import { ARCHIVE_FORMAT_VERSION } from "./store-kv";
import { liveTagAliases } from "./tag-aliases";
import type { Env, WireTagSpellings } from "./types";

const KINDS = ["oracle", "art"] as const;

export function toWire(build: string, spellings: TagSpellings): WireTagSpellings {
	const list = (kind: "oracle" | "art") => [...spellings[kind]].map(([slug, to]) => ({ slug, to: [...to] }));
	return { build, oracle: list("oracle"), art: list("art") };
}

export function fromWire(spellings: WireTagSpellings): TagSpellings {
	const map = (kind: "oracle" | "art") => new Map(spellings[kind].map(({ slug, to }) => [slug, to]));
	return { oracle: map("oracle"), art: map("art") };
}

/** `spellings` with the tags `corrections` names resolved as it says. */
export function corrected(spellings: TagSpellings, corrections: WireTagSpellings): TagSpellings {
	const over = (kind: "oracle" | "art") => {
		if (corrections[kind].length === 0) return spellings[kind];
		const map = new Map(spellings[kind]);
		for (const { slug, to } of corrections[kind]) map.set(slug, to);
		return map;
	};
	return { oracle: over("oracle"), art: over("art") };
}

export function namesNoTag(spellings: WireTagSpellings): boolean {
	return KINDS.every((kind) => spellings[kind].length === 0);
}

function sameSlugs(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((slug, i) => slug === b[i]);
}

/**
 * The tags of `asked` that build `answeredBuild` resolves to something else, with what it resolves
 * them to: none when the search was spelled right. Undefined when that cannot be told, because the
 * build's alias map cannot be read. Never throws.
 */
export async function checkTagSpellings(
	env: Env,
	asked: WireTagSpellings,
	answeredBuild: string,
): Promise<WireTagSpellings | undefined> {
	if (!answeredBuild) return undefined;
	const check: WireTagSpellings = { build: answeredBuild, oracle: [], art: [] };
	if (answeredBuild === asked.build) return check;
	const tables = await liveTagAliases(env, { format_version: ARCHIVE_FORMAT_VERSION, built_at: answeredBuild });
	if (tables === EMPTY_TAG_ALIASES) return undefined;
	const before = fromWire(asked);
	const theirs = spellTags({ oracle: before.oracle.keys(), art: before.art.keys() }, tables);
	for (const kind of KINDS) {
		for (const [slug, to] of theirs[kind]) {
			if (!sameSlugs(to, before[kind].get(slug) ?? [])) check[kind].push({ slug, to: [...to] });
		}
	}
	return check;
}

/** A check as a header of a streamed page: a slug may hold any letter, and a header may not. */
export function encodeTagCheck(check: WireTagSpellings): string {
	return encodeURIComponent(JSON.stringify(check));
}

export function decodeTagCheck(header: string | null): WireTagSpellings | undefined {
	return header === null ? undefined : (JSON.parse(decodeURIComponent(header)) as WireTagSpellings);
}
