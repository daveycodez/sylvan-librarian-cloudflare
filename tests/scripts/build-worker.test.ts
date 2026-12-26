// scripts/build-worker.ts reprints the deployed bundle so that V8 compiles a listed function when the
// script loads. What must hold: every listed function is still there to be reprinted, the bundle is
// otherwise untouched, and the parentheses that make V8 do it survive wrangler's own esbuild pass.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import {
	bundleWorker,
	compileEagerly,
	esbuild,
	type FunctionList,
	functionNamed,
	ROOT,
	readEagerFunctions,
	topLevelFunctions,
} from "../../scripts/build-worker";

const bundle = await bundleWorker();
const list = readEagerFunctions();
const built = compileEagerly(bundle, list);
const functions = topLevelFunctions(bundle);
const EAGER_RE = /^var [\w$]+ = \((?:async )?function\*? ?[\w$]+\(/gm;

function config(name: string): Record<string, unknown> {
	return ts.parseConfigFileTextToJson(name, readFileSync(join(ROOT, name), "utf8")).config;
}

describe("the deployed bundle", () => {
	// A renamed or moved function falls out of the list without a trace in what a request answers.
	// Remake the list: bun scripts/eager-functions.ts
	test("has every function of scripts/eager-functions.json", () => {
		expect(built.missing).toEqual([]);
		expect(built.count).toBe(Object.values(list).flat().length);
		expect(built.count).toBeGreaterThan(100);
	});

	test("differs from the plain one only in where, and how, those functions are written", () => {
		const chosen = new Set(
			Object.entries(list).flatMap(([module, names]) => {
				const candidates = functions.filter((f) => f.module === module);
				return names.map((name) => functionNamed(candidates, name)?.start);
			}),
		);
		let head = "";
		let rest = bundle;
		for (const f of functions.toReversed()) {
			if (!chosen.has(f.start)) continue;
			head = `var ${f.name} = (${bundle.slice(f.start, f.end)});\n${head}`;
			rest = rest.slice(0, f.start) + rest.slice(f.end);
		}
		expect(built.code === head + rest).toBe(true);
	});

	test("keeps the parentheses when wrangler's esbuild prints it again", async () => {
		const { code } = await esbuild().transform(built.code, { format: "esm", target: "es2024" });
		expect(code.match(EAGER_RE)?.length).toBe(built.count);
	});

	test("is what wrangler deploys, and `bun dev` bundles the source by itself", () => {
		const deployed = config("wrangler.jsonc");
		expect(deployed.main).toBe(".worker/index.js");
		expect(deployed.build).toEqual({ command: "bun scripts/build-worker.ts" });
		const dev = config("wrangler.dev.jsonc");
		expect(dev.main).toBe("src/index.ts");
		expect(dev.build).toBeUndefined();
		// bundleWorker spells the alias out, so it has to be the one both configs give wrangler.
		expect(deployed.alias).toEqual({ "sylvan-engine-wasm": "./src/engine/wasm-shim.ts" });
		expect(dev.alias).toEqual(deployed.alias);
	});
});

describe("compileEagerly", () => {
	const SOURCE = `// src/a.ts
var early = twice(2);
function twice(n) {
  return n * factor();
}
function factor() {
  return 2;
}

// src/b.ts
function twice2(n) {
  return n < 1 ? 0 : 1 + twice2(n - 1);
}
async function later() {
  return twice2(3);
}
function* steps() {
  yield early;
}
function left() {
  return "left";
}
globalThis.__built = { early, twice, twice2, later, steps, left };
`;
	const run = async (code: string) => {
		new Function(code)();
		const g = globalThis as { __built?: Record<string, (...a: unknown[]) => unknown> };
		const m = g.__built as Record<string, (...a: unknown[]) => unknown>;
		delete g.__built;
		return {
			early: m.early,
			twice: m.twice?.(5),
			twice2: m.twice2?.(4),
			later: await m.later?.(),
			steps: [...(m.steps as () => Iterable<unknown>)()],
			left: m.left?.(),
			names: Object.values(m).map((f) => f.name),
		};
	};
	const EVERY: FunctionList = { "src/a.ts": ["twice", "factor"], "src/b.ts": ["twice", "later", "steps"] };

	test("a function called above its declaration, a recursive, an async and a generator one all still work", async () => {
		const { code, missing, count } = compileEagerly(SOURCE, EVERY);
		expect(missing).toEqual([]);
		expect(count).toBe(5);
		expect(code.match(EAGER_RE)?.length).toBe(5);
		expect(await run(code)).toEqual(await run(SOURCE));
	});

	test("a name esbuild numbered is found by the name the source gives it, in its own module", () => {
		const { code } = compileEagerly(SOURCE, { "src/b.ts": ["twice"] });
		expect(code.startsWith("var twice2 = (function twice2(n) {")).toBe(true);
		expect(code).toContain("\nfunction twice(n) {");
	});

	test("a name the bundle does not have is reported, and the rest are still done", () => {
		const { missing, count } = compileEagerly(SOURCE, { "src/a.ts": ["gone", "factor"], "src/c.ts": ["left"] });
		expect(missing).toEqual(["src/a.ts: gone", "src/c.ts: left"]);
		expect(count).toBe(1);
	});

	test("an empty list leaves the bundle as it was", () => {
		expect(compileEagerly(SOURCE, {}).code).toBe(SOURCE);
	});
});
