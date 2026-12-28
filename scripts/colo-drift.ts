// How far the committed colo table (src/engine/colos.gen.ts) is from the one generated today — the
// weekly check's verdict, `bun scripts/gen-colo-table.ts --check`.
//
// Seven locations came or went between 2026-09-25 and 2026-12-28, and a colo the table does not know
// is still routed, by the client's continent (region.ts regionHint). Failing on the first of them
// turned the workflow red every week from 2026-10-05, which would have hidden a new Durable Object
// region. So a few are a warning, and the check fails once there are enough to be worth a refresh.

/** Locations added, removed or changed at which the check fails instead of warning. */
export const COLO_DRIFT_LIMIT = 10;

export interface ColoDrift {
	added: string[];
	removed: string[];
	/** In both tables, with different coordinates, country or region. */
	changed: string[];
	/** The files differ in something Cloudflare's list does not explain: a hand edit, or a changed generator. */
	edited: boolean;
	fails: boolean;
}

const ROW = /^\t(\w+): (.*)\n/gm;

function split(table: string): { rows: Map<string, string>; rest: string } {
	const rows = new Map([...table.matchAll(ROW)].map((m) => [m[1] as string, m[2] as string]));
	return { rows, rest: table.replace(ROW, "").replace(/^\/\/ \d+ (?=Cloudflare locations)/m, "// ") };
}

export function coloDrift(committed: string, latest: string): ColoDrift {
	const ours = split(committed);
	const theirs = split(latest);
	const added = [...theirs.rows.keys()].filter((c) => !ours.rows.has(c));
	const removed = [...ours.rows.keys()].filter((c) => !theirs.rows.has(c));
	const changed = [...ours.rows.keys()].filter((c) => theirs.rows.has(c) && theirs.rows.get(c) !== ours.rows.get(c));
	const behind = added.length + removed.length + changed.length;
	const edited = ours.rest !== theirs.rest || (behind === 0 && committed !== latest);
	return { added, removed, changed, edited, fails: edited || behind >= COLO_DRIFT_LIMIT };
}
