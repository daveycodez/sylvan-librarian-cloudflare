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
	bundledModules,
	bundleWorker,
	compileEagerly,
	DEFINE_METHODS,
	esbuild,
	type FunctionList,
	functionNamed,
	ROOT,
	readEagerFunctions,
	stripWhitespace,
} from "../../scripts/build-worker";
import { sourceNames } from "../../scripts/eager-functions";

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

	// The bundle alone cannot tell a class C that is gone from one esbuild had to call C2.
	test("is asked only for functions and classes their source files declare", () => {
		const gone = Object.entries(list).flatMap(([module, names]) => {
			const declared = sourceNames(module);
			return names.filter((name) => !declared.has(name.split(".")[0] as string)).map((name) => `${module}: ${name}`);
		});
		expect(gone).toEqual([]);
	});

	test("and a name only a comment, a string, an inner scope or the class itself knows is not declared", () => {
		const text = `
			// class C {}
			/* function C() {} */
			const text = "class C {}";
			const C2 = class C { m() {} };
			function f2() { function f() {} class C {} }
			export class D {}
			export default async function* g() {}
			let E = class {}, h = () => {};
		`;
		expect([...sourceNames("src/e.ts", text)]).toEqual(["C2", "f2", "D", "g", "E"]);
		// Why the source is asked: the bundle has C2.m for a stale C.m, and nothing is missing.
		const code = "// src/e.ts\nvar C2 = class C { m() {} };\n";
		expect(compileEagerly(code, { "src/e.ts": ["C.m"] }).missing).toEqual([]);
	});

	test("differs from the plain one only in where, and how, those functions are written", () => {
		// Put back by hand what compileEagerly moved, last one first, and it is the plain bundle again.
		const modules = bundledModules(bundle);
		const chosen = Object.entries(list)
			.flatMap(([module, names]) => names.map((name) => functionNamed(modules.get(module), name)))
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
		expect(methods.length).toBe(33);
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

// Each of these gave another answer once its method was moved, or could have, so each is bundled as
// the Worker is, moved as the Worker is, and asked. `beside` is an ordinary method of the same class.
describe("a method whose name something else also decides", () => {
	const PLAIN = "beside() { return 'beside'; }";
	const bundleOf = async (contents: string): Promise<string> => {
		const { outputFiles } = await esbuild().build({
			stdin: { contents, sourcefile: "src/e.js", loader: "js" },
			absWorkingDir: ROOT,
			bundle: true,
			write: false,
			format: "esm",
			target: "es2024",
			external: ["cloudflare:*"],
			logLevel: "error", // it warns of the duplicates these are about
		});
		return (outputFiles[0] as { text: string }).text;
	};
	// biome-ignore lint/suspicious/noExplicitAny: an instance of a class made of text
	const instance = (code: string): any => {
		const g = globalThis as { __made?: unknown };
		new Function(`"use strict";${code.replace(/export\s*\{[^}]*\};?/, "").replace(/^export (default )?/gm, "")}`)();
		const made = g.__made;
		delete g.__made;
		return made;
	};
	const moved = async (body: string, list: string[], head = "") => {
		const plain = await bundleOf(`${head}class C { ${body} }\nglobalThis.__made = new C();`);
		const { code, missing, count } = compileEagerly(plain, { "src/e.js": list });
		return { plain, code, missing, count, before: instance(plain), after: instance(await stripWhitespace(code)) };
	};

	for (const [what, again] of [
		["a quoted name", `"m"() { return 2; }`],
		["a computed string", `["m"]() { return 2; }`],
		["a computed template", "[`m`]() { return 2; }"],
	] as const) {
		test(`defined again by ${what}: refused, and the others of its class still move`, async () => {
			const r = await moved(`m() { return 1; } ${again} ${PLAIN}`, ["C.m", "C.beside"]);
			expect(r.before.m()).toBe(2);
			expect(r.after.m()).toBe(2);
			expect(r.after.beside()).toBe("beside");
			expect(r.missing).toEqual(["src/e.js: C.m"]);
			expect(r.count).toBe(1);
		});
	}

	test("defined again by an accessor under a quoted name: refused", async () => {
		const r = await moved(`m() { return 1; } get "m"() { return 2; } ${PLAIN}`, ["C.m", "C.beside"]);
		expect([r.before.m, r.after.m]).toEqual([2, 2]);
		expect(r.missing).toEqual(["src/e.js: C.m"]);
	});

	test("maybe defined again by a name only running it tells: the class is left as it was", async () => {
		const g = globalThis as { __key?: string };
		g.__key = "m";
		try {
			for (const again of ["[globalThis.__key]() { return 2; }", "get [globalThis.__key]() { return () => 2; }"]) {
				const r = await moved(`m() { return 1; } ${again} ${PLAIN}`, ["C.m", "C.beside"]);
				expect([r.before.m(), r.after.m(), r.after.beside()]).toEqual([2, 2, "beside"]);
				expect(r.missing).toEqual(["src/e.js: C.m", "src/e.js: C.beside"]);
				expect(r.code).toBe(r.plain);
			}
		} finally {
			delete g.__key;
		}
	});

	test("a literal name that is another's, a private one and a number do not stand in the way", async () => {
		const r = await moved(`m() { return this.#m(); } #m() { return 1; } "n"() {} ["o"]() {} 7() {} ${PLAIN}`, ["C.m"]);
		expect([r.before.m(), r.after.m()]).toEqual([1, 1]);
		expect(r.missing).toEqual([]);
	});

	test("a class that keeps its methods does not send the list to the next one of its name", async () => {
		const other = `class C2 { m() { return "C2"; } }\nglobalThis.__made = [new C(), new C2()];`;
		for (const first of [
			`class C { m() { return "C"; } [globalThis.__key]() {} }`,
			`class C { m() { return "C"; } "m"() { return "C"; } }`,
			`class C { static m() {} }`,
			`class C {}`,
		]) {
			const plain = await bundleOf(`${first}\n${other}`);
			const { code, missing, count } = compileEagerly(plain, { "src/e.js": ["C.m"] });
			expect({ code, missing, count }).toEqual({ code: plain, missing: ["src/e.js: C.m"], count: 0 });
			// A moved method is an ordinary function, and has a prototype of its own.
			expect(Object.hasOwn(instance(code)[1].m, "prototype")).toBe(false);
		}
		// Asked for by its own name, C2 is moved.
		const { missing, count } = compileEagerly(await bundleOf(`class C {}\n${other}`), { "src/e.js": ["C2.m"] });
		expect({ missing, count }).toEqual({ missing: [], count: 1 });
	});

	test("nor does a name bound any other way: destructured, imported, or a var in a block", async () => {
		for (const bind of [
			(name: string, value: string) => `const { ${name} } = { ${name}: ${value} };`,
			(name: string, value: string) => `const { a: [, { b: ${name} = 1 }] } = { a: [0, { b: ${value} }] };`,
			(name: string, value: string) => `const [...${name}] = [${value}];`,
			(name: string, value: string) => `{ var ${name} = ${value}; }`,
			(name: string, value: string) => `for (var ${name} of [${value}]) globalThis.__last = ${name};`,
			(name: string) => `import { ${name} } from "cloudflare:workers";`,
			(name: string) => `import { other as ${name} } from "cloudflare:workers";`,
			(name: string) => `import ${name} from "cloudflare:workers";`,
			(name: string) => `import * as ${name} from "cloudflare:workers";`,
		]) {
			for (const [name, value, entry, beside] of [
				["C", "class { m() {} }", "C.m", "class C2 { m() {} }"],
				["f", "() => {}", "f", "function f2() {}"],
			] as const) {
				const text = `${bind(name, value)}\n${beside}\nglobalThis.__made = [${name}, ${name}2];`;
				const plain = await bundleOf(text);
				const { code, missing, count } = compileEagerly(plain, { "src/e.js": [entry] });
				expect({ text, code, missing, count }).toEqual({
					text,
					code: plain,
					missing: [`src/e.js: ${entry}`],
					count: 0,
				});
			}
		}
		// A name inside a function is not the module's, and stops nothing.
		const inside = await bundleOf(
			"function g() { const { f } = {}; return f; }\nfunction f2() {}\nglobalThis.__made = [g, f2];",
		);
		expect(compileEagerly(inside, { "src/e.js": ["f"] }).missing).toEqual([]);
	});

	test("nor does a function that cannot be moved, or a class the bundle exports", () => {
		for (const [first, entry] of [
			["export function f() {}", "f"],
			["var f = () => {};", "f"],
			["export class f { m() {} }", "f.m"],
		] as const) {
			const source = `// src/e.js\n${first}\nfunction f2() {}\nclass f3 { m() {} }\n`;
			const { code, missing } = compileEagerly(source, { "src/e.js": [entry] });
			expect({ code, missing }).toEqual({ code: source, missing: [`src/e.js: ${entry}`] });
		}
	});

	test("__proto__ is refused, and an object keeps its methods and its prototype", async () => {
		const proto = "__proto__";
		const r = await moved(`__proto__() { return 1; } ${PLAIN}`, ["C.__proto__", "C.beside"]);
		for (const c of [r.before, r.after]) {
			expect(c[proto]()).toBe(1);
			expect(c.beside()).toBe("beside");
			expect(Object.hasOwn(Object.getPrototypeOf(c), proto)).toBe(true);
		}
		expect(r.missing).toEqual(["src/e.js: C.__proto__"]);
	});

	test("every spelling of an exported class is refused, and its export is left whole", () => {
		const made = "\nglobalThis.__made = new C();\n";
		for (const text of [
			`export class C { m() { return 1; } }${made}`,
			`export default class C { m() { return 1; } }${made}`,
			`export const C = class { m() { return 1; } };${made}`,
			`class C { m() { return 1; } }${made}export default C;\n`,
			`class C { m() { return 1; } }${made}export { C };\n`,
			`var C = class { m() { return 1; } };${made}export { C as Other };\n`,
		]) {
			const source = `// src/e.js\n${text}`;
			const { code, missing, count } = compileEagerly(source, { "src/e.js": ["C.m"] });
			expect({ code, missing, count }).toEqual({ code: source, missing: ["src/e.js: C.m"], count: 0 });
		}
		// The same class unexported is one it moves, so it was the export that stopped it.
		const { missing } = compileEagerly(`// src/e.js\nclass C { m() { return 1; } }${made}`, { "src/e.js": ["C.m"] });
		expect(missing).toEqual([]);
	});
});
