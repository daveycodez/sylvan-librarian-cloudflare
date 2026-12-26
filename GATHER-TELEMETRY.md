# Gather telemetry: where a distributed search spent its time

One gathered search in a hundred ends its ordinary log line with what the gather measured of itself: how long calls waited for a slot, how long they took once sent, which reply everything waited for, what crossed between objects, and what was thrown away. The code is `src/engine/gather-telemetry.ts`.

A "gather" is a search one coordinator object answers by asking its sibling partitions. A search pinned to one partition (`pin=1`) is never measured, because there is nothing to break down.

## Turning it on and off

| `GATHER_SAMPLE_RATE` | Effect |
|---|---|
| unset, blank or not a number | 0.01, one gather in a hundred |
| `0` | off |
| `1` | every gather: for a benchmark, not for a busy deployment |

It is a plain runtime variable (Worker → Settings → Variables). The Worker draws once per gather, and nothing a client sends can turn it on. For a local benchmark: `bunx wrangler dev -c wrangler.dev.jsonc --var GATHER_SAMPLE_RATE:1`.

Sampling adds no RPC and no log line, and it changes no answer, cache header or decision. The stall verdict, the hedges and the autoscaler read the clocks they always read.

## Finding it

The suffix `gather[…]` is on the `cards/search:` line (`/cards/search`) and the `search: via=…` line (`/search` and the pages that search). Filter on ` gather[`:

```
cards/search: shape=… calls=1 gathered=12 status=200 gather[rpc=61 ask=61 sends=1 neighbour=0 moved=0 v=1 total=49 prep=0 keys=44 rows=5 …]
```

Every field is `name=integer`. Times are milliseconds and sizes are bytes. The query is never in it. Two gathered paths write no per-search line, so a sample drawn there is measured and not logged: the bare `/cards` listing and the random-card draws.

## The Worker's half

| Field | Meaning |
|---|---|
| `rpc` | The coordinator call that answered, sent to answered. `-` when none did. For `/cards/search` it ends at the response headers, before the body has streamed. |
| `ask` | From the first send to the end, retries and the hedge included |
| `sends` | Coordinator calls sent: the first, retries, and the neighbour region's |
| `neighbour` | 1 when the neighbour region's coordinator answered |
| `moved` | 1 when a first coordinator failed and another partition's was asked. `rpc`, `ask` and `sends` are then the second one's alone. |

Then comes the coordinator's report, or one of two words. `unreported` means the coordinator sent none: normal for the minutes a deploy takes to reach every object. `failed` means the search threw.

`rpc − total` is what the coordinator call cost outside the gather: the network both ways, waiting for the object to take the call, and assembling the page.

## The coordinator's half

**Elapsed**

| Field | Meaning |
|---|---|
| `v` | Format version of this list |
| `total` | The whole gather |
| `prep` | Before the run that answered began: finding the width, asking the names index, any run thrown away |
| `probe` | A deep page's one-key probe. Present only when there was one. |
| `keys` | Phase 1: every partition's best keys |
| `rows` | Phase 2: rows no reply had carried inline |

**The reply everything waited for**

| Field | Meaning |
|---|---|
| `keys_last` | When the last required key reply arrived, from the start of phase 1 |
| `keys_last_p` | Its partition |
| `keys_last_wait`, `keys_last_call` | How long that call waited for a slot, and how long it took once sent. Absent when the last reply was the coordinator's own. |
| `keys_last_relayed` | 1 when it came through a relay: wait and call are then the relay's |
| `rows_last…` | The same for phase 2, when it asked anyone |
| `own_keys` | When the coordinator's own partition answered |

**Calls**

| Field | Meaning |
|---|---|
| `passes` | Runs of the two phases. More than 1 means a page was thrown away, for the build it came from or for having asked the wrong number of partitions; 0 means the names index answered alone. |
| `asked`, `remote` | Partitions in the last run, and those that are other objects |
| `calls` | Sibling calls the gather wanted |
| `rpcs` | Sibling RPCs sent for them |
| `retries`, `hedges` | Of those, second attempts after a transient failure, and hedges (same object or neighbour region) |
| `hedge_won` | Calls a hedge answered |
| `failed` | Calls that ended in an error |
| `queued`, `wait_max` | Calls that found no free slot, and the longest wait |
| `call_max` | The longest call, from being sent to being answered |

`calls`, `rpcs`, `queued` and the rest cover the whole gather, including probes, passes thrown away and the siblings behind a relay, each counted once.

**Bytes and rows** (the last run's; the coordinator's own partition is never in them)

| Field | Meaning |
|---|---|
| `key_bytes` | Accepted key packets as they arrived, inline rows and rows sent ahead (`next_bytes`) included, before decoding |
| `inline`, `inline_bytes` | Rows siblings sent along with their keys |
| `inline_used`, `inline_used_bytes` | Of those, the ones on the page |
| `next_known` | Only on a later page that rows could have been sent ahead for (`src/engine/next-page.ts`): 1 when this isolate had cut the page before it |
| `next_asked` | 1 when siblings were asked for rows from that cut on. 0 beside `next_known=1` means there was no room for them, or too few partitions. |
| `next_rows`, `next_bytes` | Rows they sent, and what those took on the wire |
| `next_used`, `next_used_bytes` | Of those, the ones on the page. The bytes are of decoded rows, so they can exceed `next_bytes`. |
| `row_calls`, `row_bytes`, `rows_asked` | Follow-up calls, their packets as they arrived, and the rows they were for |
| `page`, `own_rows` | Rows on the page, and those from the coordinator's own partition |
| `probe_calls`, `probe_bytes` | The deep probe's |
| `old`, `old_bytes` | Replies that arrived and were discarded: from another build, or from a run at the wrong number of partitions |

`page = own_rows + inline_used + next_used + rows_asked`. Everything accepted from siblings is `key_bytes + row_bytes + probe_bytes + old_bytes`.

**Wakes**

| Field | Meaning |
|---|---|
| `own_warm` | 1 when the coordinator held its store before the gather began |
| `warm`, `cold`, `unknown` | Siblings that did, did not, or did not say (a build from before the field). A partition asked more than once, for keys and then for rows say, counts as cold if any answer found it cold. |
| `load` | The longest store load anywhere in the gather, discarded replies and runs included, by a clock that sees only I/O |

`cold` is what the object said before it touched its store. `load=0` alone never means warm: a store reloaded from the object's own SQLite takes no I/O the clock can see.

**The relay** (only when a cold coordinator had a second invocation of itself ask some siblings)

| Field | Meaning |
|---|---|
| `relay_sends` | Calls to itself: 1, or 2 with a retry. Not in `calls` or `rpcs`. |
| `relay_wait`, `relay_ms` | Its wait for a slot, then sent to answered. `relay_ms` is absent when it failed; the gather then asked those siblings directly. |
| `relay_inner` | How long the second invocation spent on its siblings, by its own clock |
| `relay_replies`, `relay_bytes` | Replies it brought back. The same bytes are also counted where the reply ended up: `key_bytes`, `probe_bytes` when the relay carried a deep page's probe, or `old_bytes` when it was discarded. They crossed twice, once from the sibling and once from the relay. |

## Reading it

- **Is the six-call limit costing anything?** Compare `keys_last_wait` with `keys_last_call`. A large `wait_max` with a small `keys_last_wait` cost nothing: the call that queued was not the one the page waited for.
- **Is one sibling slow?** Group by `keys_last_p`. One partition far over its share is an object, not the fan-out.
- **Are inline rows worth sending?** `inline_used_bytes / inline_bytes` is the share that was needed; `row_calls` is what sending fewer would add to.
- **Do later pages find their cut?** Among `cards/search:` lines with `next_known`, its mean is the share of early later pages whose predecessor the same isolate gathered, and `calls` by `next_asked` is what that saved. Page 1 served from the edge cache, another shard replica, a restarted isolate and a page asked for out of turn all read as `next_known=0`.
- **Would a smaller packet help?** Correlate `keys_last_call` with `key_bytes / remote` among samples with `cold=0`, `retries=0` and `hedges=0`. A wake hides everything else.
- **Slow with everything here small?** Look at `rpc − total`, then at `ask − rpc`.

Compare samples only within a group: `own_warm`, `cold > 0`, `probe`, `relay_sends`, `old` present or not, and on a `cards/search:` line its `format`. A `format=csv` gather asks for a few narrow fields where `format=json` asks for whole card objects, so when siblings send rows it usually moves far fewer bytes. When they send none (no match, a page past the end, or every card in the coordinator's own partition) the bytes are the same either way. The coordinator turns a CSV page's rows into cards after `total` ends. A mean over all of them describes no search that happened.

At 1% a quiet hour may hold a handful of samples. Quote medians with their counts, and do not read a p99 from fewer than a few thousand.

## What it cannot say

- **What losers did.** A hedge that lost is counted as sent. What it computed, moved or loaded is not known, so it is not estimated: real sibling traffic is at least the bytes shown. The same goes for a call that failed.
- **CPU.** A Worker's clock moves only across I/O. Decoding and merging show as 0, and CPU time comes from Cloudflare's own metrics.
- **Wire size.** Bytes are packet payloads, without RPC framing. Where key packets are compressed (`src/engine/reply-lz4.ts`: large replies to a first page of cards), `key_bytes` shrinks and the `inline_…bytes` do not, because those are measured on decoded rows. Do not divide one by the other.
- **Everything the coordinator sent.** The refresh told to a sibling on an old build is not counted, nor is the store it then loads. Nor is it separated when rows asked of the neighbour region fell back to this one: `rpcs − calls − retries − hedges` is how many did.
