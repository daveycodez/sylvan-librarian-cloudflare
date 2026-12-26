// scripts/build-worker.ts reprints the deployed bundle so that V8 compiles a listed function when the
// script loads. What must hold: every listed function is still there to be reprinted, the bundle is
// otherwise untouched, a method means what it meant in its class, and the parentheses that make V8
// do it are in the file wrangler uploads.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import {
	type BundledFunction,
	bundledFunctions,
	bundleWorker,
	compileEagerly,
	DEFINE_METHODS,
	type FunctionList,
	functionNamed,
	ROOT,
	readEagerFunctions,
	stripWhitespace,
} from "../../scripts/build-worker";

const { code: bundle, files } = await bundleWorker();
const list = readEagerFunctions();
const built = compileEagerly(bundle, list);
const EAGER_RE = /^var [\w$]+ = \((?:async )?function\*? ?[\w$]+\(/gm;
const EAGER_METHOD_RE = /^[\w$]+: \((?:async )?function\*? \(/gm;
const uploaded = await stripWhitespace(built.code);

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
		// Put back by hand what compileEagerly moved, last one first, and it is the plain bundle again.
		const functions = bundledFunctions(bundle);
		const chosen = Object.entries(list)
			.flatMap(([module, names]) => {
				const candidates = functions.filter((f) => f.module === module);
				return names.map((name) => functionNamed(candidates, name));
			})
			.filter((f): f is BundledFunction => f !== undefined)
			.sort((a, b) => a.start - b.start);
		let left = bundle;
		for (const f of chosen.toReversed()) left = left.slice(0, f.start) + left.slice(f.end);
		let code = built.code;
		for (const f of chosen) {
			const text = bundle.slice(f.start, f.end);
			const moved =
				f.owner === undefined
					? `var ${f.name} = (${text});\n`
					: `${f.name}: (${text.replace(/^(async )?(\*?)\s*[\w$]+/, "$1function$2 ")})`;
			expect(code.split(moved).length).toBe(2);
			code = code.replace(moved, () => "");
		}
		code = code.replace(/^var __defineMethods = [\s\S]*?^\}\);\n/m, "");
		code = code.replace(/\n {2}static \{\n {4}__defineMethods\(this\.prototype, \{\n[,\n]*\n {4}\}\);\n {2}\}/g, "");
		expect(code === left).toBe(true);
	});

	test("compiles both kinds: top-level functions, and methods of the parser, its nodes and the engine", () => {
		expect(built.code.match(EAGER_RE)?.length).toBe(
			Object.values(list)
				.flat()
				.filter((f) => !f.includes(".")).length + 1,
		);
		const methods = Object.values(list)
			.flat()
			.filter((f) => f.includes("."));
		expect(built.code.match(EAGER_METHOD_RE)?.length).toBe(methods.length);
		expect(new Set(methods.map((m) => m.split(".")[0]))).toContain("Parser");
		expect(methods.length).toBeGreaterThan(25);
	});

	test("keeps the parentheses and the names, loses the indentation, and is one module", () => {
		const eager = uploaded.match(/[=:]\((?:async )?function\b/g)?.length ?? 0;
		expect(eager).toBeGreaterThanOrEqual(built.count + 1);
		expect(uploaded.length).toBeLessThan(built.code.length * 0.75);
		for (const name of ["parseScryfallQueryAst", "RemoteEngine", "pinnedOrGatheredOnce"])
			expect(uploaded).toContain(name);
		// Not a single line: a trace's line number has to lead somewhere.
		expect(uploaded.split("\n").length).toBeGreaterThan(1000);
		expect([...uploaded.matchAll(/\bfrom"([^"]+)"/g)].map((m) => m[1]).sort()).toEqual([
			"./assets.gen.txt",
			"./sylvan_engine_wasm_bg.wasm",
			"./sylvan_wasm_import.wasm",
			...Array(uploaded.match(/\bfrom"cloudflare:workers"/g)?.length ?? 0).fill("cloudflare:workers"),
		]);
		expect([...files.keys()].sort()).toEqual([
			"assets.gen.txt",
			"sylvan_engine_wasm_bg.wasm",
			"sylvan_wasm_import.wasm",
		]);
	});

	test("is what wrangler deploys, and `bun dev` bundles the source by itself", () => {
		const deployed = config("wrangler.jsonc");
		expect(deployed.main).toBe(".worker/index.js");
		expect(deployed.build).toEqual({ command: "bun scripts/build-worker.ts" });
		// Otherwise wrangler prints it again, with the indentation back.
		expect(deployed.no_bundle).toBe(true);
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

describe("a class's methods", () => {
	const SOURCE = `// src/c.ts
function twice(n) {
  return n * 2;
}
var Base = class {
  greet() {
    return "base";
  }
  shout() {
    return this.greet() + "!";
  }
};
var Thing = class _Thing extends Base {
  static made = _Thing.of(3).twice(2);
  static of(n) {
    return new _Thing(n);
  }
  #n;
  constructor(n) {
    super();
    this.#n = n;
  }
  get n() {
    return this.#n;
  }
  twice(times = 1) {
    return times < 1 ? this.#n : twice(this.twice(times - 1));
  }
  async later(...more) {
    await null;
    return [this.#n, ...more, arguments.length];
  }
  *steps() {
    yield this.#n;
    yield* [_Thing.of(9).n];
  }
  async *slowSteps() {
    yield this.#n;
  }
  greet() {
    return super.greet() + this.#n;
  }
  target() {
    return new.target;
  }
  again() {
    return 1;
  }
  again() {
    return 2;
  }
  ["computed"]() {
    return 3;
  }
  #hidden() {
    return 4;
  }
  fail() {
    throw new Error("from fail");
  }
};
var Runtime = class {
  fetch() {
    return 5;
  }
};
globalThis.__built = { Base, Thing, Runtime };
export {
  Runtime as default
};
`;
	const MOVED = [
		"Base.greet",
		"Base.shout",
		"Thing.fail",
		"Thing.later",
		"Thing.slowSteps",
		"Thing.steps",
		"Thing.twice",
	];
	const { code, missing, count } = compileEagerly(SOURCE, { "src/c.ts": ["twice", ...MOVED] });

	// biome-ignore lint/suspicious/noExplicitAny: classes made of the text above
	const load = (text: string): Record<string, any> => {
		new Function(text.replace(/export\s*\{[^}]*\};?/, ""))();
		const g = globalThis as { __built?: Record<string, unknown> };
		const { __built } = g;
		delete g.__built;
		return __built as Record<string, unknown>;
	};
	const thrown = (f: () => unknown) => {
		try {
			return f();
		} catch (err) {
			return (err as Error).constructor.name;
		}
	};
	const describeThing = async (text: string) => {
		const { Base, Thing } = load(text);
		const thing = new Thing(3);
		const slow: unknown[] = [];
		for await (const step of thing.slowSteps()) slow.push(step);
		const shape = (c: { prototype: object }) =>
			Object.fromEntries(
				Object.entries(Object.getOwnPropertyDescriptors(c.prototype))
					.map(([key, d]) => [key, { ...d, value: d.value?.name, length: d.value?.length, get: typeof d.get }] as const)
					.sort(([a], [b]) => (a < b ? -1 : 1)),
			);
		const { greet, shout } = Base.prototype;
		let trace = "";
		try {
			thing.fail();
		} catch (err) {
			trace = (err as Error).stack ?? "";
		}
		return {
			made: Thing.made,
			calls: [thing.twice(), thing.twice(2), thing.shout(), new Base().shout(), thing.again(), thing.computed()],
			later: await thing.later("a", "b"),
			rejects: await Thing.prototype.later.call({}).then(
				() => "resolved",
				(err: Error) => err.constructor.name,
			),
			steps: [...thing.steps()],
			slow,
			enumerable: Object.keys(thing).concat(Object.keys(Thing.prototype)),
			shapes: [shape(Base), shape(Thing)],
			detached: greet(),
			strict: thrown(shout),
			traced: /\bfail\b/.test(trace.split("\n").slice(0, 2).join("\n")),
		};
	};

	test("mean the same as function expressions: this, private names, async, generators, descriptors, names", async () => {
		expect(missing).toEqual([]);
		expect(count).toBe(8);
		expect(code.match(EAGER_METHOD_RE)?.length).toBe(MOVED.length);
		const before = await describeThing(`"use strict";${SOURCE}`);
		expect(before.calls).toEqual([6, 12, "base3!", "base!", 2, 3]);
		expect(before.made).toBe(12);
		expect(before.traced).toBe(true);
		expect(await describeThing(`"use strict";${code}`)).toEqual(before);
		expect(await describeThing(`"use strict";${await stripWhitespace(code)}`)).toEqual(before);
	});

	test("one that only a method can be, or that the runtime calls, is refused and left where it was", () => {
		const refused = ["greet", "target", "again", "computed", "hidden", "n", "of", "constructor", "gone"].map(
			(m) => `Thing.${m}`,
		);
		const only = compileEagerly(SOURCE, { "src/c.ts": [...refused, "Runtime.fetch", "Nothing.fail", "Thing"] });
		expect(only.count).toBe(0);
		expect(only.missing.length).toBe(refused.length + 3);
		expect(only.code).toBe(SOURCE);
	});

	test("a class esbuild numbered is found by the name its source gives it", () => {
		const source = "// src/d.ts\nvar Kept2 = class {\n  m() {\n    return 1;\n  }\n};\n";
		expect(compileEagerly(source, { "src/d.ts": ["Kept.m"] }).missing).toEqual([]);
		// Two could be meant, so neither is.
		const two = source + source.slice(12).replace("Kept2", "Kept3");
		expect(compileEagerly(two, { "src/d.ts": ["Kept.m"] }).missing).toEqual(["src/d.ts: Kept.m"]);
	});

	test("a bundle that already has the helper's name stops the build", () => {
		expect(() => compileEagerly(`${SOURCE}var ${DEFINE_METHODS} = 1;\n`, { "src/c.ts": ["Base.greet"] })).toThrow(
			DEFINE_METHODS,
		);
	});
});
