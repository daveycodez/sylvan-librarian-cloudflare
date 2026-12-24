#!/usr/bin/env bun
/**
 * Stands between cargo and a test binary, and writes down which tests it holds instead of running
 * them. scripts/rust-test-parity.ts points cargo here twice:
 *
 *   CARGO_TARGET_<triple>_RUNNER="<this file> run"   cargo calls: run <test binary> [its arguments]
 *   RUSTDOC=<this file>                              cargo calls: [rustdoc's own arguments]
 *
 * The binary is asked with the arguments cargo gave it, so a filter or a `--skip` on the command
 * line shortens the list exactly as it would have shortened the run.
 */
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";

export type RecordedTest = { name: string; ignored: boolean };
/** One test binary, or one crate's doctests. `unit` is the binary's file name, or the crate's name. */
export type TestRecord = { kind: "binary" | "doctests"; package: string; unit: string; tests: RecordedTest[] };

/** The names in a libtest `--list`, refused unless they add up to the count it ends with. */
export function parseListing(output: string, from: string): string[] {
	const names: string[] = [];
	let counted: number | undefined;
	for (const line of output.split("\n")) {
		const summary = /^(\d+) tests?, (\d+) benchmarks?$/.exec(line);
		if (summary) counted = Number(summary[1]) + Number(summary[2]);
		else if (/: (test|benchmark)$/.test(line)) names.push(line.replace(/: (test|benchmark)$/, ""));
		else if (line.trim() !== "") throw new Error(`${from}: not a line of a libtest listing: ${JSON.stringify(line)}`);
	}
	if (counted === undefined) {
		throw new Error(`${from}: --list ended without a count. Is this target built with \`harness = false\`?`);
	}
	if (counted !== names.length) throw new Error(`${from}: --list says ${counted} tests and names ${names.length}`);
	return names;
}

/** Every test of one binary with its ignored flag, from its two listings. */
export function markIgnored(all: string[], ignored: string[], from: string): RecordedTest[] {
	const left = new Map<string, number>();
	for (const name of ignored) left.set(name, (left.get(name) ?? 0) + 1);
	const tests = all.map((name) => {
		const n = left.get(name) ?? 0;
		if (n > 0) left.set(name, n - 1);
		return { name, ignored: n > 0 };
	});
	const unknown = [...left].filter(([, n]) => n > 0).map(([name]) => name);
	if (unknown.length > 0) throw new Error(`${from}: ignored but not listed: ${unknown.join(", ")}`);
	return tests;
}

function env(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is not set: only scripts/rust-test-parity.ts runs this file`);
	return value;
}

function stdoutOf(command: string[]): string {
	const child = Bun.spawnSync(command, { stdout: "pipe", stderr: "inherit" });
	if (child.exitCode !== 0) throw new Error(`exit ${child.exitCode} from: ${command.join(" ")}`);
	return child.stdout.toString();
}

function record(kind: TestRecord["kind"], unit: string, list: (flags: string[]) => string): void {
	const all = parseListing(list(["--list"]), unit);
	const ignored = parseListing(list(["--list", "--ignored"]), `${unit} --ignored`);
	const entry: TestRecord = {
		kind,
		package: env("CARGO_PKG_NAME"),
		unit,
		tests: markIgnored(all, ignored, unit),
	};
	writeFileSync(join(env("RUST_TEST_RECORDS"), `${randomUUID()}.json`), JSON.stringify(entry));
}

function main(args: string[]): void {
	if (args[0] === "run") {
		const [binary, ...rest] = args.slice(1);
		if (!binary) throw new Error("run: no test binary");
		record("binary", basename(binary), (flags) => stdoutOf([binary, ...rest, ...flags]));
		return;
	}
	const rustdoc = env("REAL_RUSTDOC");
	if (!args.includes("--test")) {
		// cargo asking for the version, or building documentation: not a test run.
		process.exit(Bun.spawnSync([rustdoc, ...args], { stdio: ["inherit", "inherit", "inherit"] }).exitCode);
	}
	const crate = args[args.indexOf("--crate-name") + 1];
	if (!args.includes("--crate-name") || !crate) throw new Error("rustdoc --test without --crate-name");
	record("doctests", crate, (flags) => stdoutOf([rustdoc, ...args, "--test-args", flags.join(" ")]));
}

if (import.meta.main) {
	try {
		main(process.argv.slice(2));
	} catch (error) {
		console.error(`rust-test-recorder: ${error instanceof Error ? error.message : error}`);
		process.exit(1);
	}
}
