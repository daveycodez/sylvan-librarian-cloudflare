// A parsed query's tree, and the tree the same query has on ANOTHER store build.
//
// Tag spellings are resolved through one build's alias map before the engine is asked, and which
// build answers is only known afterwards: a publish writes the manifest and then tells the engine
// objects, and the router's copy of the manifest is up to three minutes old on top. A tag whose
// spelling moved between the two builds would match nothing, and that page would be cached. So a tag
// search carries what it takes to write its tree for the build that answered
// (EngineSearchOptions.treeForBuild); a search without a tag term carries nothing.

import type { TreeForBuild } from "../engine/types";
import { EMPTY_TAG_ALIASES, type TagAliasTables } from "../parser";
import type { WireParser } from "./parser-bridge";
import type { RouteContext } from "./registry";

export interface ResolvedTags {
	/** The wire tree, its tags resolved through the live build's alias map. */
	tree: unknown;
	/**
	 * `EngineSearchOptions.treeForBuild` for this query, to spread into the options: empty for a query
	 * without a tag term. `write` takes a wire tree the rest of the way to the engine's JSON, exactly
	 * as the route does for `tree`.
	 */
	forBuild(write: (tree: unknown) => Promise<string>): { treeForBuild?: TreeForBuild };
}

export async function resolveTags(
	ctx: Pick<RouteContext, "tagAliases">,
	parsed: Pick<ReturnType<WireParser["parseWithDirectives"]>, "resolveTree">,
): Promise<ResolvedTags> {
	let used: TagAliasTables | null = null;
	const tree = await parsed.resolveTree(async () => {
		used = await ctx.tagAliases();
		return used;
	});
	return {
		tree,
		forBuild: (write) =>
			used === null
				? {}
				: {
						treeForBuild: async (builtAt) => {
							const theirs = await ctx.tagAliases(builtAt);
							// The same build's, or a build whose map cannot be read: the answer stands.
							if (theirs === used || theirs === EMPTY_TAG_ALIASES) return null;
							return write(await parsed.resolveTree(async () => theirs));
						},
					},
	};
}
