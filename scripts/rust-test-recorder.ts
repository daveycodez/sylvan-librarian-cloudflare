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

/**
 * The names in a libtest `--list`, refused unless they add up to the count it ends with.
 *
 * A binary prints one list. Doctests can print several, each with its count: since edition 2024
 * rustdoc merges those it can into one program, runs the rest apart, and may end with a line of
 * timings.
 */
export function parseListing(output: string, from: string, kind: TestRecord["kind"] = "binary"): string[] {
	const names: string[] = [];
	let lists = 0;
	let open = 0;
	for (const line of output.split("\n")) {
		const summary = /^(\d+) tests?, (\d+) benchmarks?$/.exec(line);
		if (summary) {
			const counted = Number(summary[1]) + Number(summary[2]);
			if (counted !== open) throw new Error(`${from}: --list says ${counted} tests and names ${open}`);
			lists++;
			open = 0;
		} else if (/: (test|benchmark)$/.test(line)) {
			names.push(line.replace(/: (test|benchmark)$/, ""));
			open++;
		} else if (kind === "doctests" && /^all doctests ran in \S+; merged doctests compilation took \S+$/.test(line)) {
			// Timings, not tests.
		} else if (line.trim() !== "") {
			throw new Error(`${from}: not a line of a libtest listing: ${JSON.stringify(line)}`);
		}
	}
	if (lists === 0 || open > 0) {
		throw new Error(`${from}: --list ended without a count. Is this target built with \`harness = false\`?`);
	}
	if (lists > 1 && kind === "binary") throw new Error(`${from}: ${lists} listings from one test binary`);
	return names;
}

/**
 * Refuses an argument that changes which tests run without changing the list, `--bench` for one:
 * it turns every test into an ignored one. Filters, `--skip` and `--exact` shorten both alike.
 */
export function checkArguments(args: string[], from: string): void {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		if (arg === "--skip" || arg === "--test-threads") i++;
		else if (arg.startsWith("-") && !/^--(exact|no-?capture|show-output|(skip|test-threads)=.*)$/.test(arg)) {
			throw new Error(`${from}: cannot tell what \`${arg}\` does to the tests that run; teach checkArguments`);
		}
	}
}

/**
 * rustdoc's arguments, apart: those meant for the test harness, and the rest without cargo's runner.
 * The runner is this file, and a merged doctest program is no binary cargo announced.
 */
export function splitRustdocArguments(args: string[]): { rustdoc: string[]; harness: string[] } {
	const rustdoc: string[] = [];
	const harness: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const [, flag, inline] = /^(--test-args|--test-runtool|--test-runtool-arg)(?:=(.*))?$/s.exec(args[i] ?? "") ?? [];
		if (!flag) rustdoc.push(args[i] ?? "");
		else {
			const value = inline ?? args[++i] ?? "";
			if (flag === "--test-args") harness.push(...value.split(/\s+/).filter(Boolean));
		}
	}
	return { rustdoc, harness };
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
	const all = parseListing(list(["--list"]), unit, kind);
	const ignored = parseListing(list(["--list", "--ignored"]), `${unit} --ignored`, kind);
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
		checkArguments(rest, basename(binary));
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
	const { rustdoc: own, harness } = splitRustdocArguments(args);
	checkArguments(harness, `doctests of ${crate}`);
	record("doctests", crate, (flags) =>
		stdoutOf([rustdoc, ...own, ...[...harness, ...flags].flatMap((arg) => ["--test-args", arg])]),
	);
}

if (import.meta.main) {
	try {
		main(process.argv.slice(2));
	} catch (error) {
		console.error(`rust-test-recorder: ${error instanceof Error ? error.message : error}`);
		process.exit(1);
	}
}
