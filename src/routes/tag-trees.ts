// A parsed query's tree, and the tree the same query has on ANOTHER store build.
//
// Tag spellings are resolved through one build's alias map before the engine is asked, and which
// build answers is only known afterwards: a publish writes the manifest and then tells the engine
// objects, and the router's copy of the manifest is up to three minutes old on top. A tag whose
// spelling moved between the two builds would match nothing, and that page would be cached. So a tag
// search carries what it takes to write its tree for the build that answered
// (EngineSearchOptions.treeForBuild); a search without a tag term carries nothing.

import type { TreeForBuild } from "../engine/types";
import { EMPTY_TAG_ALIASES } from "../parser";
import type { WireParser } from "./parser-bridge";
import type { RouteContext } from "./registry";

export interface ResolvedTags {
	/** The wire tree, its tags resolved through the live build's alias map. */
	tree: unknown;
	/**
	 * `EngineSearchOptions.treeForBuild` for this query, to spread into the options: empty for a query
	 * without a tag term. `write` takes a wire tree the rest of the way to the engine's JSON, exactly
	 * as the route does for `tree`; once it has, the query counts as spelled for that build, so a route
	 * with a further search to make keeps what `write` gave.
	 */
	forBuild(write: (tree: unknown) => Promise<string>): { treeForBuild?: TreeForBuild };
}

export async function resolveTags(
	ctx: Pick<RouteContext, "tagAliases">,
	parsed: Pick<ReturnType<WireParser["parseWithDirectives"]>, "resolveTree">,
): Promise<ResolvedTags> {
	/** The build the query is spelled for now; null when it has no tag term. */
	let spelledFor: string | null = null;
	/** The builds whose map this request could not read: a search in several steps meets one repeatedly,
	 * and asks for its map once. The next request tries again. */
	const unreadable = new Set<string>();
	const aliasesOf = async (build?: string) => {
		const { builtAt, tables } = await ctx.tagAliases(build);
		if (tables === EMPTY_TAG_ALIASES) unreadable.add(builtAt);
		return { builtAt, tables };
	};
	const tree = await parsed.resolveTree(async () => {
		const { builtAt, tables } = await aliasesOf();
		spelledFor = builtAt;
		return tables;
	});
	return {
		tree,
		forBuild: (write) =>
			spelledFor === null
				? {}
				: {
						treeForBuild: async (builtAt, sent) => {
							if (builtAt === spelledFor) return sent;
							if (unreadable.has(builtAt)) return null;
							const { tables } = await aliasesOf(builtAt);
							if (tables === EMPTY_TAG_ALIASES) return null;
							const theirs = await write(await parsed.resolveTree(async () => tables));
							spelledFor = builtAt;
							return theirs;
						},
					},
	};
}
