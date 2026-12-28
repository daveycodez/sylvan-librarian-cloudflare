// Regenerate src/engine/colos.gen.ts — every Cloudflare location (colo) with its coordinates,
// country and Cloudflare's region name — from Cloudflare's own speed-test endpoint (backlog p4).
//
//   bun scripts/gen-colo-table.ts           write the table
//   bun scripts/gen-colo-table.ts --check   warn if the published list differs, exit 1 if by a lot (platform-drift CI)
//
// How much is a lot, and why a little is not a failure: colo-table.ts. A list that cannot be fetched,
// names a region this script does not know or repeats a location always fails.
//
// speed.cloudflare.com/locations is first-party but undocumented: it answers 403 without a
// Referer of https://speed.cloudflare.com/. The weekly check says so if that ever changes.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { COLO_DRIFT_LIMIT, coloDrift, coloTable, isGenerated, REGION_CODES } from "./colo-table";

const OUT = join(import.meta.dir, "..", "src", "engine", "colos.gen.ts");

interface Location {
	iata: string;
	lat: number;
	lon: number;
	cca2: string;
	region: string;
}

function fail(message: string): never {
	console.error(`::error::${message}`);
	process.exit(1);
}

const res = await fetch("https://speed.cloudflare.com/locations", {
	headers: { Referer: "https://speed.cloudflare.com/" },
});
if (!res.ok) fail(`speed.cloudflare.com/locations answered ${res.status}`);
const locations = (await res.json()) as Location[];
const unknown = [...new Set(locations.map((l) => l.region))].filter((r) => !(r in REGION_CODES));
if (unknown.length) {
	fail(`unknown Cloudflare region name(s): ${unknown.join(", ")} — map them in scripts/colo-table.ts`);
}
const body = coloTable(locations.map((l) => ({ ...l, country: l.cca2, region: REGION_CODES[l.region] as string })));
if (!isGenerated(body)) fail("speed.cloudflare.com/locations repeats a location or has a malformed one");

if (process.argv.includes("--check")) {
	const committed = readFileSync(OUT, "utf-8");
	if (!isGenerated(committed)) {
		fail(
			"src/engine/colos.gen.ts is not what gen-colo-table.ts writes — run `bun scripts/gen-colo-table.ts` and commit",
		);
	}
	const { added, removed, changed, fails } = coloDrift(committed, body);
	const behind = added.length + removed.length + changed.length;
	if (behind) {
		const detail = Object.entries({ added, removed, changed })
			.filter(([, colos]) => colos.length)
			.map(([what, colos]) => `${what} ${colos.join(", ")}`)
			.join("; ");
		console.log(
			`::${fails ? "error" : "warning"}::the colo table is ${behind} location(s) behind Cloudflare's list ` +
				`(${detail}); the check fails at ${COLO_DRIFT_LIMIT} — run \`bun scripts/gen-colo-table.ts\` and commit`,
		);
	} else {
		console.log(`colo table current (${locations.length} locations)`);
	}
	if (fails) process.exit(1);
} else {
	writeFileSync(OUT, body);
	console.log(`wrote ${OUT} (${locations.length} locations, ${body.length} bytes)`);
}
