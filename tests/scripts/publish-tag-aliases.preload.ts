// What scripts/publish-tag-aliases.ts runs against in its test: `wrangler kv` and Scryfall answered from
// the scenario in PUBLISH_SCENARIO, and every dump request and KV write counted. Loaded with --preload,
// before the script, so nothing here reaches wrangler, KV or the network.

import { readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

/** One `wrangler kv key get`, as the process ends. */
export interface Answer {
	exit: number;
	out?: string;
	err?: string;
}

export interface Scenario {
	/** Where the Outcome is written. */
	report: string;
	/** What each key answers. One that is not listed is missing, in wrangler's words. */
	gets: Record<string, Answer>;
	/** `crypto.subtle.digest` throws. */
	digestFails?: boolean;
	/** The KV write fails. */
	putFails?: boolean;
	/** The tag dumps. Without them, a request for one fails. */
	dumps?: Record<"oracle_tags" | "art_tags", object[]>;
}

export interface Outcome {
	fetches: string[];
	puts: { key: string; value: string; metadata: { b?: number } }[];
	other: string[][];
}

/** What wrangler 4.119 says for a remote key that is not there. */
export const missing = (key: string): Answer => ({
	exit: 1,
	err:
		"✘ [ERROR] Failed to fetch https://api.cloudflare.com/client/v4/accounts/a/storage/kv/namespaces/n/values/" +
		`${encodeURIComponent(key)} - 404: Not Found\n`,
});

if (process.env.PUBLISH_SCENARIO) {
	const scenario = JSON.parse(process.env.PUBLISH_SCENARIO) as Scenario;
	const outcome: Outcome = { fetches: [], puts: [], other: [] };
	const report = () => writeFileSync(scenario.report, JSON.stringify(outcome));
	report();

	const ended = ({ exit, out = "", err = "" }: Answer) => ({
		stdout: new Response(out).body,
		stderr: new Response(err).body,
		exited: Promise.resolve(exit),
	});
	Bun.spawn = ((argv: string[]) => {
		const at = argv.indexOf("kv");
		const [, , verb, key] = argv.slice(at) as [string, string, string, string];
		if (verb === "get") return ended(scenario.gets[key] ?? missing(key));
		if (verb !== "put") {
			outcome.other.push(argv);
			report();
			return ended({ exit: 1, err: "not a command this test expects" });
		}
		const after = (flag: string) => argv[argv.indexOf(flag) + 1] as string;
		outcome.puts.push({
			key,
			value: readFileSync(after("--path"), "utf8"),
			metadata: JSON.parse(after("--metadata")),
		});
		report();
		return ended(scenario.putFails ? { exit: 1, err: "✘ [ERROR] the write failed" } : { exit: 0 });
	}) as unknown as typeof Bun.spawn;

	globalThis.fetch = (async (url: string) => {
		outcome.fetches.push(String(url));
		report();
		const { dumps } = scenario;
		if (!dumps) throw new Error("this run must not ask for a dump");
		const kind = Object.keys(dumps).find((name) => String(url).endsWith(name)) as keyof typeof dumps | undefined;
		if (kind) return new Response(gzipSync(dumps[kind].map((tag) => `${JSON.stringify(tag)}\n`).join("")));
		return Response.json({
			data: Object.keys(dumps).map((type) => ({ type, jsonl_download_uri: `https://dumps.invalid/${type}` })),
		});
	}) as unknown as typeof fetch;

	if (scenario.digestFails) {
		crypto.subtle.digest = async () => {
			throw new Error("the digest failed");
		};
	}
}
