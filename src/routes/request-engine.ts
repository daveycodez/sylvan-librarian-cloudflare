import type { Engine } from "../engine/types";

/**
 * `RouteContext.getEngine` for one request: every ask gets the engine the first one resolved.
 *
 * A search asks twice — for the keyword check, then for the search and its extras gate — and an engine
 * of its own for each read the catalog tables twice whenever they could not be kept for the next reader
 * (partitioned-engine.ts CATALOG_TABLES): twice the Durable Object requests, and possibly two builds'
 * tables in one answer. A failure is forgotten, so an ask after it still resolves afresh.
 */
export function engineOfRequest(resolve: () => Promise<Engine>): () => Promise<Engine> {
	let resolved: Promise<Engine> | null = null;
	return () => {
		if (resolved === null) {
			const attempt = resolve();
			resolved = attempt;
			attempt.catch(() => {
				if (resolved === attempt) resolved = null;
			});
		}
		return resolved;
	};
}
