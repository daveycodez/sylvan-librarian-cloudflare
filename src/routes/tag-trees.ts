// A parsed query's tree, and the tree the same query has on ANOTHER store build.
//
// Tag spellings are resolved through one build's alias map before the engine is asked, and which
// build answers is only known afterwards (src/engine/tag-check.ts). So a tag search carries what its
// tags were resolved to, for the object that answers to check, and what it takes to write its tree
// again with that object's corrections. A search without a tag term carries nothing.

import { corrected, toWire } from "../engine/tag-check";
import type { TagQuery } from "../engine/types";
import type { WireParser } from "./parser-bridge";
import type { RouteContext } from "./registry";

export interface ResolvedTags {
	/** The wire tree, its tags resolved through the live build's alias map. */
	tree: unknown;
	/**
	 * `EngineSearchOptions.tagQuery` for this query, to spread into the options: empty for a query
	 * without a tag term. `write` takes a wire tree the rest of the way to the engine's JSON, exactly
	 * as the route does for `tree`; once it has, the query stays spelled that way, so a route with a
	 * further search to make keeps what `write` gave.
	 */
	forEngine(write: (tree: unknown) => Promise<string>): { tagQuery?: TagQuery };
}

export async function resolveTags(
	ctx: Pick<RouteContext, "tagAliases">,
	parsed: Pick<ReturnType<WireParser["parseWithDirectives"]>, "resolveTree" | "respell">,
): Promise<ResolvedTags> {
	let build = "";
	const { tree, spellings } = await parsed.resolveTree(async () => {
		const { builtAt, tables } = await ctx.tagAliases();
		build = builtAt;
		return tables;
	});
	return {
		tree,
		forEngine: (write) => {
			if (spellings === null) return {};
			let spelled = spellings;
			const tagQuery: TagQuery = {
				spellings: toWire(build, spelled),
				renamed: false,
				respell: async (corrections) => {
					spelled = corrected(spelled, corrections);
					tagQuery.spellings = toWire(corrections.build, spelled);
					tagQuery.renamed = true;
					return write(parsed.respell(spelled));
				},
			};
			return { tagQuery };
		},
	};
}
