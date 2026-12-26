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
// observable moves.
//
// A listed method, `m(…) {…}` in class C, leaves the class body for a static block at the top of it:
//
//   static { __defineMethods(this.prototype, { m: (function (…) {…}) }); }
//
// That runs before the class's own static fields and before anything can hold the class, and puts
// `m` on the prototype under the descriptor a method has. Inside the class body, `m` still reaches
// its private names; without a name of its own, it still means the module's `m` when it says `m`,
// and a stack trace still calls it C.m. What no longer holds, and nothing here asks: `new x.m()`
// throws, and a class's own keys come in source order. A method this would change is left alone
// (methodsOf), as is a class the bundle exports.
//
// Then the indentation goes, and wrangler uploads the result as it is (wrangler.jsonc `no_bundle`).
//
//   bun scripts/build-worker.ts             # write .worker/, as wrangler does
//   bun scripts/eager-functions.ts          # remake the list after the search path changes
//
// `bun dev` (wrangler.dev.jsonc) bundles src/index.ts itself and does without this.

import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join, relative, resolve } from "node:path";
import ts from "typescript";

export const ROOT = resolve(import.meta.dir, "..");
export const EAGER_FUNCTIONS_FILE = join(ROOT, "scripts/eager-functions.json");
const OUT_DIR = join(ROOT, ".worker");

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

export interface Bundle {
	code: string;
	/** The wasm and text files `code` imports as `./<name>`, by name: where each one is. */
	files: Map<string, string>;
}

/** src/index.ts as one module, its wasm and text files left as imports of a file beside it. */
export async function bundleWorker(): Promise<Bundle> {
	const files = new Map<string, string>();
	const besideIt = {
		name: "files-beside-the-bundle",
		setup(build: {
			onResolve(
				o: { filter: RegExp },
				f: (a: { path: string; resolveDir: string }) => { path: string; external: true },
			): void;
		}) {
			build.onResolve({ filter: /\.(wasm|txt|css|html|ico|webp)$/ }, ({ path, resolveDir }) => {
				const source = resolve(resolveDir, path);
				const name = basename(source);
				if ((files.get(name) ?? source) !== source) throw new Error(`two files named ${name}`);
				files.set(name, source);
				return { path: `./${name}`, external: true };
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
		// wrangler.dev.jsonc's `alias`: wrangler applies its own only to a bundle it makes itself.
		alias: { "sylvan-engine-wasm": "./src/engine/wasm-shim.ts" },
		plugins: [besideIt],
		logLevel: "warning",
	});
	return { code: (outputFiles[0] as { text: string }).text, files };
}

/** A function the bundle can have V8 compile at load: a top-level one, or a method of a top-level class. */
export interface BundledFunction {
	module: string;
	/** As the bundle spells it: esbuild numbers a name two modules share. */
	name: string;
	/** The class whose method this is, as the bundle spells it. */
	owner?: string;
	start: number;
	end: number;
	/** A method written as a function expression without a name. */
	expression?: string;
	/** Where the body of its class starts, after the brace. */
	classBody?: number;
}

/** What the bundle has of one source file. */
export interface BundledModule {
	/** Every name it declares at the top level, whether or not anything of it can be moved. */
	names: Set<string>;
	functions: BundledFunction[];
}

/**
 * Every top-level function declaration of a bundle, and every method of its top-level classes that a
 * function expression can stand in for, by the `// src/…` line esbuild puts over each module.
 */
export function bundledModules(bundle: string): Map<string, BundledModule> {
	const modules = [...bundle.matchAll(/^\/\/ (\S+)$/gm)].map((m) => ({ at: m.index, path: m[1] as string }));
	const file = ts.createSourceFile("worker.js", bundle, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
	const exported = exportedNames(file);
	const found = new Map<string, BundledModule>();
	let m = -1;
	for (const statement of file.statements) {
		const start = statement.getStart(file);
		while (m + 1 < modules.length && (modules[m + 1] as { at: number }).at < start) m++;
		const module = modules[m]?.path ?? "";
		const { names, functions } = found.get(module) ?? { names: new Set(), functions: [] };
		found.set(module, { names, functions });
		for (const name of declaredNames(statement)) names.add(name);
		const declared = topLevelClass(statement);
		// The runtime calls an exported class's methods, so how it finds them is not ours to test.
		if (declared && !exported.has(declared.name) && !hasExport(statement))
			functions.push(...methodsOf(bundle, file, declared.node, module, declared.name));
		// An exported declaration would lose its `export`; esbuild exports by name at the end instead.
		if (!ts.isFunctionDeclaration(statement) || !statement.name || hasExport(statement)) continue;
		functions.push({ module, name: statement.name.text, start, end: statement.end });
	}
	return found;
}

/**
 * Every name a statement binds outside the functions and classes in it: declared, destructured,
 * imported, or a `var` in a block. A block's own `let` is taken too, which can only leave a function
 * where it is and say so.
 */
function declaredNames(statement: ts.Statement): string[] {
	const names: string[] = [];
	const visit = (node: ts.Node): void => {
		const binds =
			ts.isVariableDeclaration(node) ||
			ts.isBindingElement(node) ||
			ts.isFunctionDeclaration(node) ||
			ts.isClassDeclaration(node) ||
			ts.isImportClause(node) ||
			ts.isImportSpecifier(node) ||
			ts.isNamespaceImport(node);
		if (binds && node.name && ts.isIdentifier(node.name)) names.push(node.name.text);
		if (!ts.isFunctionLike(node) && !ts.isClassLike(node)) ts.forEachChild(node, visit);
	};
	visit(statement);
	return names;
}

/** `export class C`, `export default class C`, `export const C = class`, `export function f`. */
function hasExport(statement: ts.Statement): boolean {
	const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
	return modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ?? false;
}

/** What `export { a, b as c }` and `export default d` take from the module, by its name in it. */
function exportedNames(file: ts.SourceFile): Set<string> {
	const defaults = file.statements.flatMap((s) =>
		ts.isExportAssignment(s) && ts.isIdentifier(s.expression) ? [s.expression.text] : [],
	);
	const clauses = file.statements.flatMap((s) => (ts.isExportDeclaration(s) && s.exportClause ? [s.exportClause] : []));
	const names = clauses.flatMap((c) =>
		ts.isNamedExports(c) ? c.elements.map((e) => (e.propertyName ?? e.name).text) : [],
	);
	return new Set([...defaults, ...names]);
}

/** `var C = class … {…}`, which is how esbuild prints a module's class, or `class C {…}`. */
function topLevelClass(statement: ts.Statement): { name: string; node: ts.ClassLikeDeclaration } | undefined {
	if (ts.isClassDeclaration(statement) && statement.name) return { name: statement.name.text, node: statement };
	if (!ts.isVariableStatement(statement) || statement.declarationList.declarations.length !== 1) return undefined;
	const { name, initializer } = statement.declarationList.declarations[0] as ts.VariableDeclaration;
	if (!ts.isIdentifier(name) || !initializer || !ts.isClassExpression(initializer)) return undefined;
	return { name: name.text, node: initializer };
}

/**
 * The methods of a class that mean the same as a function expression put on its prototype. Not among
 * them: a static method, an accessor, one whose name is quoted, computed or private, and one that
 * says `super` or `new.target`, which only a method may say or which reads differently in one. Nor
 * `__proto__`, which an object literal takes for its prototype.
 *
 * Nor one the class names again: its last definition wins, and the static block would move this one
 * past them all. `m`, `"m"`, `["m"]` and an accessor are one name; a computed name that is not
 * a literal could be any, so a class with one keeps all its methods.
 */
function methodsOf(
	bundle: string,
	file: ts.SourceFile,
	node: ts.ClassLikeDeclaration,
	module: string,
	owner: string,
): BundledFunction[] {
	const defined = new Map<string, number>();
	for (const { name } of node.members) {
		if (!name || ts.isPrivateIdentifier(name)) continue;
		const key = propertyKey(name);
		if (key === undefined) return [];
		defined.set(key, (defined.get(key) ?? 0) + 1);
	}
	const found: BundledFunction[] = [];
	for (const method of node.members) {
		if (!ts.isMethodDeclaration(method) || !ts.isIdentifier(method.name) || !method.body) continue;
		const modifiers = method.modifiers ?? [];
		if (modifiers.some((modifier) => modifier.kind !== ts.SyntaxKind.AsyncKeyword)) continue;
		if (method.name.text === "__proto__" || needsMethodSyntax(method)) continue;
		if (defined.get(method.name.text) !== 1) continue;
		const keyword = `${modifiers.length > 0 ? "async " : ""}function${method.asteriskToken ? "*" : ""}`;
		found.push({
			module,
			name: method.name.text,
			owner,
			start: method.getStart(file),
			end: method.end,
			expression: `${keyword} ${bundle.slice(method.name.end, method.end)}`,
			classBody: node.members.pos,
		});
	}
	return found;
}

/** The property a member's name defines; undefined when only running the code would tell. */
function propertyKey(name: ts.PropertyName): string | undefined {
	const key = ts.isComputedPropertyName(name) ? name.expression : name;
	if (ts.isStringLiteralLike(key)) return key.text;
	if (ts.isNumericLiteral(key)) return String(Number(key.text));
	return ts.isIdentifier(key) && key === name ? key.text : undefined;
}

function needsMethodSyntax(node: ts.Node): boolean {
	if (node.kind === ts.SyntaxKind.SuperKeyword || ts.isMetaProperty(node)) return true;
	return ts.forEachChild(node, needsMethodSyntax) ?? false;
}

/** The one of `names` a source file calls `name`, however the bundle had to spell it; undefined when unclear. */
export function spelledInBundle(names: Iterable<string>, name: string): string | undefined {
	const numbered: string[] = [];
	for (const n of names) {
		if (n === name) return n;
		if (n.startsWith(name) && /^\d+$/.test(n.slice(name.length))) numbered.push(n);
	}
	return numbered.length === 1 ? numbered[0] : undefined;
}

/**
 * The function the list calls `entry`: `name`, or `Class.method`. The name is looked for among all the
 * module declares, so that `C.m` never comes to mean `C2.m` because C has no method that can be moved.
 */
export function functionNamed(module: BundledModule | undefined, entry: string): BundledFunction | undefined {
	const [first, method] = entry.split(".") as [string, string | undefined];
	const spelled = module && spelledInBundle(module.names, first);
	if (spelled === undefined) return undefined;
	return module?.functions.find((f) =>
		method === undefined ? f.owner === undefined && f.name === spelled : f.owner === spelled && f.name === method,
	);
}

/** Defines functions as a class body would define methods: writable, configurable, not enumerable. */
export const DEFINE_METHODS = "__defineMethods";
const DEFINE_METHODS_SOURCE = `var ${DEFINE_METHODS} = (function ${DEFINE_METHODS}(prototype, methods) {
  for (const name of Object.keys(methods)) {
    Object.defineProperty(prototype, name, { value: methods[name], writable: true, enumerable: false, configurable: true });
  }
});
`;

/**
 * `bundle` with every function of `list` compiled when it loads. A name the bundle does not have, or
 * has in a form that cannot be rewritten, is returned in `missing` and costs that function its head
 * start, nothing else — so a deploy goes on without it, and tests/scripts/build-worker.test.ts is
 * what fails.
 */
export function compileEagerly(bundle: string, list: FunctionList): { code: string; missing: string[]; count: number } {
	const modules = bundledModules(bundle);
	const chosen = new Set<BundledFunction>();
	const missing: string[] = [];
	for (const [module, names] of Object.entries(list)) {
		for (const name of names) {
			const f = functionNamed(modules.get(module), name);
			if (f) chosen.add(f);
			else missing.push(`${module}: ${name}`);
		}
	}
	let head = "";
	const edits: { at: number; end: number; text: string }[] = [];
	const methods = new Map<number, string[]>();
	for (const f of [...chosen].sort((a, b) => a.start - b.start)) {
		edits.push({ at: f.start, end: f.end, text: "" });
		if (f.classBody === undefined) head += `var ${f.name} = (${bundle.slice(f.start, f.end)});\n`;
		else methods.set(f.classBody, [...(methods.get(f.classBody) ?? []), `${f.name}: (${f.expression})`]);
	}
	if (methods.size > 0) {
		if (bundle.includes(DEFINE_METHODS)) throw new Error(`the bundle already says ${DEFINE_METHODS}`);
		head = DEFINE_METHODS_SOURCE + head;
	}
	for (const [at, properties] of methods) {
		const text = `\n  static {\n    ${DEFINE_METHODS}(this.prototype, {\n${properties.join(",\n")}\n    });\n  }`;
		edits.push({ at, end: at, text });
	}
	edits.sort((a, b) => a.at - b.at || a.end - b.end);
	let rest = "";
	let at = 0;
	for (const edit of edits) {
		rest += bundle.slice(at, edit.at) + edit.text;
		at = edit.end;
	}
	return { code: head + rest + bundle.slice(at), missing, count: chosen.size };
}

/**
 * `code` without its indentation and most of its line breaks: a tenth less for V8 to scan at isolate
 * start (README, "Free-plan fit"). Names stay, and so do lines of about 200 characters, because the
 * stack traces in the logs are read as they come.
 */
export async function stripWhitespace(code: string): Promise<string> {
	return (await esbuild().transform(code, { minifyWhitespace: true, lineLimit: 200, format: "esm", target: "es2024" }))
		.code;
}

export function readEagerFunctions(): FunctionList {
	return JSON.parse(readFileSync(EAGER_FUNCTIONS_FILE, "utf8")) as FunctionList;
}

if (import.meta.main) {
	const bundle = await bundleWorker();
	const { code, missing, count } = compileEagerly(bundle.code, readEagerFunctions());
	// wrangler uploads every module it finds here, so nothing of an earlier build may be left.
	rmSync(OUT_DIR, { recursive: true, force: true });
	mkdirSync(OUT_DIR, { recursive: true });
	writeFileSync(join(OUT_DIR, "index.js"), await stripWhitespace(code));
	for (const [name, source] of bundle.files) copyFileSync(source, join(OUT_DIR, name));
	console.log(`${relative(ROOT, OUT_DIR)}/index.js: ${count} functions compiled at load`);
	if (missing.length > 0) {
		console.warn(`not in the bundle, so left lazy (run bun scripts/eager-functions.ts): ${missing.join(", ")}`);
	}
}
