// Route table contract, mirroring upstream's @route/iter_marked_routes machinery
// (vendor/sylvan_librarian/api/utils/routing.py + api_resource.py __init__).
//
// Keys are upstream's route keys verbatim: a handler's method name ("search",
// "get_catalog", "_root", ...) or an explicit path from @route(paths=...)
// ("index.html", "static/favicon.ico", "robots.txt", ...). Dispatch in
// src/index.ts reproduces upstream _handle/_resolve_action semantics.

import type { Engine, Env } from "../engine/types";
import type { TagAliasTables } from "../parser";

export interface RouteContext {
	env: Env;
	/** Resolves the loaded engine, or throws EngineUnavailableError (503 parity). */
	getEngine(): Promise<Engine>;
	/**
	 * The alias -> slug tables of the store build this request queries, for the parse
	 * (src/engine/tag-aliases.ts). Never rejects on a KV fault: the parse then resolves no aliases
	 * for this one request, which is a plain-slug query rather than an error.
	 *
	 * Read through `resolveTags` (tag-trees.ts) rather than awaited up front: a fresh isolate pays a
	 * read and a ~1.5ms parse for it, and only a query with a tag term needs it.
	 *
	 * `builtAt` asks for that build's tables instead, for a search another build answered. The same
	 * object comes back for the same build while the isolate holds it.
	 */
	tagAliases(builtAt?: string): Promise<TagAliasTables>;
	request: Request;
	/**
	 * The public host absolute URLs address: an ALLOWLISTED `X-Proxy-Host`, else
	 * this request's own Host. See resolveProxyOrigin (src/routes/proxy-origin.ts)
	 * for why the header is not simply trusted the way upstream trusts it.
	 */
	requestHost: string;
	/** The scheme those URLs use, from the same allowlisted proxy or the request. */
	requestScheme: string;
	waitUntil(p: Promise<unknown>): void;
	/**
	 * Run `work` as a named stage of this request (request-deadline.ts RequestStages), so the
	 * deadline's line and the slow-request line can say it was waiting there. Dispatch always
	 * provides it; optional for contexts built by hand (tests, tooling), where `tracked` runs the
	 * work untracked.
	 */
	track?<T>(label: string, work: () => Promise<T>): Promise<T>;
}

/** `work` as the stage `label` of `ctx`'s request — or just `work`, when nothing tracks stages. */
export function tracked<T>(ctx: RouteContext, label: string, work: () => Promise<T>): Promise<T> {
	return ctx.track ? ctx.track(label, work) : work();
}

export interface RouteEntry {
	/**
	 * Handler. positionalArgs are trailing path segments (upstream's action_args);
	 * params are query params minus upstream's DISALLOWED_QUERY_ARGS, uncoerced —
	 * handlers coerce via src/routes/param-binding.ts to mirror upstream errors.
	 */
	handler(ctx: RouteContext, positionalArgs: string[], params: Record<string, string>): Promise<Response> | Response;
	/** Upstream RouteSpec.methods; dispatch answers 405 for others. */
	methods: readonly string[];
	/** Max positional path segments the handler absorbs (upstream positional_capacity). 0 unless noted. */
	positionalCapacity: number;
	/** Entry in the 404 routes listing: upstream _build_routes_listing shape. */
	listing: {
		doc: string;
		args: { name: string; type: string }[];
		kwargs: Record<string, { type: string; default: unknown }>;
	};
}

export type RouteTable = Record<string, RouteEntry>;
