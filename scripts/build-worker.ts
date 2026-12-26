// The bundle `wrangler deploy` uploads (wrangler.jsonc `build.command` and `main`): src/index.ts, with
// the functions an isolate's first search runs printed so that V8 compiles them once.
//
// WHY. V8 pre-parses every function when a script loads and parses it again, in full, the first time
// it is called. A first search calls ~235 of ours, and that second parse was over half of its CPU
// (README, "Free-plan fit"). A function expression in parentheses is taken as about to be called, so
// it is compiled when the script loads, INSTEAD of being pre-parsed — less work in all than the two
// passes, but some of it moves into isolate start. scripts/eager-functions.json is therefore held to
// what most searches run, and the module-scope tables that paid for it (src/once.ts) are the other
// half of this change: neither goes in without measuring isolate start.
//
// WHAT CHANGES IN THE BUNDLE. `function f() {…}` becomes `var f = (function f() {…});` ahead of
// every other statement. A top-level function declaration is hoisted, so `f` already held its value
// before the first statement ran, and it closes over module scope wherever it is written: nothing
// observable moves. Only top-level declarations are touched — a class's methods cannot be written
// this way.
//
//   bun scripts/build-worker.ts             # write .worker/index.js, as wrangler does
//   bun scripts/eager-functions.ts          # remake the list after the search path changes
//
// `bun dev` (wrangler.dev.jsonc) bundles src/index.ts itself and does without this.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";

export const ROOT = resolve(import.meta.dir, "..");
export const EAGER_FUNCTIONS_FILE = join(ROOT, "scripts/eager-functions.json");
const OUT_FILE = join(ROOT, ".worker/index.js");

/** Function names by the source file that declares them. */
export type FunctionList = Record<string, string[]>;

interface Esbuild {
	build(options: Record<string, unknown>): Promise<{ outputFiles: { text: string }[] }>;
	transform(code: string, options: Record<string, unknown>): Promise<{ code: string }>;
}

/** wrangler's own esbuild: the version that will print this bundle again, and no dependency of ours. */
export function esbuild(): Esbuild {
	const wrangler = createRequire(import.meta.url).resolve("wrangler/package.json");
	return createRequire(wrangler)("esbuild") as Esbuild;
}

/** src/index.ts as one module, its wasm and text files left as imports relative to `outFile`. */
export async function bundleWorker(outFile: string = OUT_FILE): Promise<string> {
	const files = {
		name: "module-files",
		setup(build: {
			onResolve(
				o: { filter: RegExp },
				f: (a: { path: string; resolveDir: string }) => { path: string; external: true },
			): void;
		}) {
			build.onResolve({ filter: /\.(wasm|txt|css|html|ico|webp)$/ }, ({ path, resolveDir }) => {
				const to = relative(dirname(outFile), resolve(resolveDir, path));
				return { path: to.startsWith(".") ? to : `./${to}`, external: true };
			});
		},
	};
	const { outputFiles } = await esbuild().build({
		absWorkingDir: ROOT,
		entryPoints: ["src/index.ts"],
		bundle: true,
		write: false,
		format: "esm",
		target: "es2024",
		conditions: ["workerd", "worker", "browser"],
		external: ["cloudflare:*"],
		// wrangler.dev.jsonc's `alias`, which wrangler applies to a bundle it makes itself.
		alias: { "sylvan-engine-wasm": "./src/engine/wasm-shim.ts" },
		plugins: [files],
		logLevel: "warning",
	});
	return (outputFiles[0] as { text: string }).text;
}

export interface TopLevelFunction {
	module: string;
	/** As the bundle spells it: esbuild numbers a name two modules share. */
	name: string;
	start: number;
	end: number;
}

/** Every top-level function declaration of a bundle, by the `// src/…` line esbuild puts over each module. */
export function topLevelFunctions(bundle: string): TopLevelFunction[] {
	const modules = [...bundle.matchAll(/^\/\/ (\S+)$/gm)].map((m) => ({ at: m.index, path: m[1] as string }));
	const file = ts.createSourceFile("worker.js", bundle, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
	const found: TopLevelFunction[] = [];
	let m = -1;
	for (const statement of file.statements) {
		const start = statement.getStart(file);
		while (m + 1 < modules.length && (modules[m + 1] as { at: number }).at < start) m++;
		// An exported declaration would lose its `export`; esbuild exports by name at the end instead.
		if (!ts.isFunctionDeclaration(statement) || !statement.name || statement.modifiers?.some(isExport)) continue;
		found.push({ module: modules[m]?.path ?? "", name: statement.name.text, start, end: statement.end });
	}
	return found;
}

function isExport(modifier: ts.ModifierLike): boolean {
	return modifier.kind === ts.SyntaxKind.ExportKeyword;
}

/** The function a source file calls `name`, however the bundle had to spell it; undefined when unclear. */
export function functionNamed(candidates: readonly TopLevelFunction[], name: string): TopLevelFunction | undefined {
	const exact = candidates.find((f) => f.name === name);
	if (exact) return exact;
	const numbered = candidates.filter((f) => f.name.startsWith(name) && /^\d+$/.test(f.name.slice(name.length)));
	return numbered.length === 1 ? numbered[0] : undefined;
}

/**
 * `bundle` with every function of `list` compiled when it loads. A name the bundle does not have is
 * returned in `missing` and costs that function its head start, nothing else — so a deploy goes on
 * without it, and tests/scripts/build-worker.test.ts is what fails.
 */
export function compileEagerly(bundle: string, list: FunctionList): { code: string; missing: string[]; count: number } {
	const byModule = new Map<string, TopLevelFunction[]>();
	for (const f of topLevelFunctions(bundle)) byModule.set(f.module, [...(byModule.get(f.module) ?? []), f]);
	const chosen: TopLevelFunction[] = [];
	const missing: string[] = [];
	for (const [module, names] of Object.entries(list)) {
		for (const name of names) {
			const f = functionNamed(byModule.get(module) ?? [], name);
			if (f) chosen.push(f);
			else missing.push(`${module}: ${name}`);
		}
	}
	chosen.sort((a, b) => a.start - b.start);
	let head = "";
	let rest = "";
	let at = 0;
	for (const f of chosen) {
		head += `var ${f.name} = (${bundle.slice(f.start, f.end)});\n`;
		rest += bundle.slice(at, f.start);
		at = f.end;
	}
	return { code: head + rest + bundle.slice(at), missing, count: chosen.length };
}

export function readEagerFunctions(): FunctionList {
	return JSON.parse(readFileSync(EAGER_FUNCTIONS_FILE, "utf8")) as FunctionList;
}

if (import.meta.main) {
	const { code, missing, count } = compileEagerly(await bundleWorker(), readEagerFunctions());
	mkdirSync(dirname(OUT_FILE), { recursive: true });
	writeFileSync(OUT_FILE, code);
	console.log(`${relative(ROOT, OUT_FILE)}: ${count} functions compiled at load`);
	if (missing.length > 0) {
		console.warn(`not in the bundle, so left lazy (run bun scripts/eager-functions.ts): ${missing.join(", ")}`);
	}
}
