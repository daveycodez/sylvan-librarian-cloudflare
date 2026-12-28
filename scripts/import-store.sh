#!/usr/bin/env bash
# Build the card store and publish it to remote KV. The one implementation
# behind every path that needs an index: `bun run deploy`, and the automatic
# postinstall that Workers Builds triggers.
#
# Ordering is import-THEN-deploy everywhere, which is why this provisions the
# KV namespace itself rather than relying on `wrangler deploy` autoconfig to
# have done it. The payoff is that a Worker is never live without an index:
# by the time the deploy runs, the store is already published.
#
# Failure is always fatal to the caller (set -e, no swallowed errors) — that is
# the entire point. A deploy that cannot build an index must not happen.
#
# ── A RECORDED ONE-TIME COST, ALREADY ACCEPTED — NOT A WARNING TO ACT ON ──────
#
# The deploy that first ships the partitioned store publishes a PARTITIONED
# manifest to `store:manifest` while the previously-deployed Worker is still
# live and still serving. That Worker cannot parse a partitioned manifest, so
# from the moment this script's publish lands until the new code finishes
# deploying — a few minutes — its requests fail.
#
# That is deliberate. There is no dual window BY DESIGN: the partitioned store
# is the setup, not a migration target, so there is no second manifest key to
# stage the new shape behind and no legacy serving path to keep alive while the
# swap happens. The alternative was a rollout flag, two manifest pointers, two
# nightly pipelines and two serving paths — machinery whose whole purpose was
# to avoid these few minutes, and which was deleted for exactly that trade.
#
# It happens ONCE, on the transition deploy. Every deploy after it publishes the
# shape the live Worker already reads, so this paragraph is history, not a
# runbook step. Nothing here needs doing about it.
#
# (The same window used to open on every ARCHIVE FORMAT bump too — generations
# 45, 48 and 53 — because the publish overwrote the one manifest the running
# Worker read. Since backlog x19 each build reads `store:manifest:v<its format>`,
# so a format-bump deploy publishes beside the running build rather than over
# it; see src/engine/store-kv.ts at MANIFEST_KEY.)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

# 1. Create the KV namespace if absent and pin the binding to it, by id,
#    before `wrangler deploy` reads the config. Must come before any early exit
#    below: a skipped import still has to deploy against a binding that
#    resolves, which is what a deleted-and-recreated namespace breaks.
bun scripts/align-kv-binding.ts

if [[ "${SKIP_IMPORT:-}" == "1" ]]; then
    echo "==> SKIP_IMPORT=1 — leaving the card store as it is."
    exit 0
fi

# 2. Decide whether to import at all.
#
#    Skip when a recent store is already live: without that, every routine code
#    push re-downloads ~450MB to republish an identical store, and the nightly
#    in-Worker refresh is what keeps it current between deploys.
#
#    Skip on a PREVIEW build for the same reason but more urgently. Workers
#    Builds runs non-production branches through `wrangler versions upload`, but
#    it runs this script on EVERY branch and every branch shares one namespace — so a
#    pull request would otherwise republish the production card index from
#    unreviewed code. The exception is a deployment with no store at all: a
#    fresh fork whose default branch is not `main` still has to get an index,
#    and shipping nothing is worse than shipping a preview-built one. Override
#    the branch name with PRODUCTION_BRANCH.
#    Whatever it decides, SAY WHY. This check used to run under `2>/dev/null`,
#    which threw away the one line explaining itself — so a store-age query that
#    could not reach KV at all was indistinguishable, in the build log, from a
#    database with nothing published in it, and every deploy re-ran a 450MB
#    import announcing "no current store" while a two-minute-old store sat live.
#    A skipped import is an optimisation; a wrong reason is a lie in the log.
STORE_AGE=""
STORE_AGE_ERR="$(mktemp)"
trap 'rm -f "$STORE_AGE_ERR"' EXIT
STORE_AGE_STATUS=0
age="$(bun scripts/store-age.ts 2>"$STORE_AGE_ERR")" || STORE_AGE_STATUS=$?
if [[ "$STORE_AGE_STATUS" -eq 0 && -n "$age" ]]; then
    STORE_AGE="$age"
    # Says which upstream dump the live store already covers — the reason a
    # skip is a skip, not just the fact of one.
    sed 's/^/    /' "$STORE_AGE_ERR"
else
    # Exit 2 is "could not tell", not "no store" — the state that silently
    # costs a full rebuild on every deploy. Exit 3 is "nothing published", which
    # store-age has already said on stderr. Either way, print the reason.
    if [[ "$STORE_AGE_STATUS" -eq 2 ]]; then
        echo "!!! Could not determine whether a store is live — importing to be safe."
    fi
    sed 's/^/    /' "$STORE_AGE_ERR"
fi
BRANCH="${WORKERS_CI_BRANCH:-}"
PRODUCTION_BRANCH="${PRODUCTION_BRANCH:-main}"

# INSIDE WORKERS BUILDS, AN UNKNOWN BRANCH IS TREATED AS A PREVIEW, NOT AS PRODUCTION.
#
# The guard below used to require `-n "$BRANCH"` before it would refuse anything, which made it
# FAIL OPEN: if WORKERS_CI_BRANCH were ever missing — a build image change, an older trigger, a
# manual re-run — every branch silently became "production" and could republish the shared index.
# On 2026-08-27 the guard printed nothing at all and a branch build ran the full import, which is
# what that failure looks like from the log.
#
# WORKERS_CI is set by Workers Builds and nothing else (ci-postinstall.sh gates on the same
# variable), so it is the reliable half of the pair: knowing we are in a build is enough to demand
# a positive match on the branch before touching the shared store. A human running this script
# locally has neither variable and keeps the old behaviour.
if [[ "${WORKERS_CI:-}" == "1" && -z "$BRANCH" ]]; then
    echo "==> Workers Builds did not tell us the branch (WORKERS_CI_BRANCH is unset)."
    echo "    Treating this as a PREVIEW build, which is the safe direction: the cost of being"
    echo "    wrong here is a preview without a fresh store, and the cost of the other guess is"
    echo "    production reading an index this build was not entitled to replace."
    BRANCH="<unknown>"
fi

# A preview build NEVER writes the shared card index. The one exception is a
# namespace nothing has ever been published to (store-age exit 3) — a fresh
# fork whose default branch is not `main` still has to get a first index, and
# shipping nothing is worse than shipping a preview-built one.
#
# The guard used to fire only when the live store was ALSO current for this
# branch's code ([[ -n "$STORE_AGE" ]]), which is exactly never in the case
# that matters: on 2026-08-23 a preview branch carrying a STORE_CONTENT_GENERATION
# bump saw the generation-39 store as "unusable", fell through this check,
# republished the shared index at generation 40, and retention then dropped the
# generation-39 chunks — production, still deployed at 39, lost every /search
# until the branch merged. A preview whose code cannot read the live store gets
# a broken PREVIEW, which is the correct trade: preview versions take no
# traffic, and the fix ships by merging, not by letting the preview redefine
# what production reads.
if [[ -n "$BRANCH" && "$BRANCH" != "$PRODUCTION_BRANCH" ]]; then  # fail-closed: see the WORKERS_CI block above
    if [[ -n "$STORE_AGE" ]]; then
        echo "==> Preview build on '$BRANCH' (production is '$PRODUCTION_BRANCH') and a store"
        echo "    built $STORE_AGE is already live — leaving the shared card index alone."
        exit 0
    elif [[ "$STORE_AGE_STATUS" -eq 3 ]]; then
        echo "==> Preview build on '$BRANCH', but nothing has ever been published to this"
        echo "    namespace — seeding the first card index so the deploy is not empty."
    else
        echo "==> Preview build on '$BRANCH' (production is '$PRODUCTION_BRANCH'): the live store"
        echo "    is not usable by THIS branch's code (reason above), but production still reads"
        echo "    it — REFUSING to overwrite the shared card index from a preview build."
        echo "    This preview's /search may not work until the branch merges and production"
        echo "    rebuilds the store to match. (FORCE_IMPORT=1 overrides, and overwrites it.)"
        if [[ "${FORCE_IMPORT:-}" != "1" ]]; then
            exit 0
        fi
    fi
fi

# 2b. The KV data that is NOT in the store: rulings, and the /sets, /catalog/*
#     and /symbology mirrors. Neither comes out of the bulk store build —
#     rulings hang off oracle_id rather than a printing, and the reference data
#     is fetched from api.scryfall.com rather than derived from the corpus — so
#     without this step a deploy leaves those routes answering 503 until the
#     first nightly cron.
#
#     AFTER the branch guard and BEFORE the store-current skip, deliberately, and
#     both halves matter. Before the skip: the common deploy skips the store
#     import entirely because a recent store is already live, and "the store is
#     current" says nothing about whether these were ever published. After the
#     guard: this block used to run first, so a PREVIEW branch carrying a bumped
#     RULINGS_FORMAT_VERSION / REFERENCE_FORMAT_VERSION (or content generation)
#     published the new layout from unreviewed code and then pruned every key
#     under the prefix production was still reading — the 2026-08-23 mechanism,
#     on the two datasets the store guard did not cover. A preview now exits
#     above before it can touch any shared KV layout. The retention sweep moves
#     with it for the same reason: what a preview may not publish it may not
#     retire either.
#
#     `--if-missing` makes each a single KV read when the data is already there,
#     which is the same trade the store gate makes: the deploy guarantees the
#     data EXISTS, the nightly import keeps it CURRENT. FORCE_IMPORT=1
#     republishes them along with the store.
#
#     Never fatal. The store is the index; these back three routes that fail
#     honestly (503) when absent, and losing a deploy because api.scryfall.com
#     was briefly unhappy would be the worse trade — the same call the in-Worker
#     pipeline makes for both of these phases.
IF_MISSING="--if-missing"
if [[ "${FORCE_IMPORT:-}" == "1" ]]; then
    IF_MISSING=""
fi
echo "==> Publishing rulings to KV..."
bun scripts/seed-rulings.ts --remote $IF_MISSING || echo "!!! Rulings publish failed — /cards/*/rulings answers 503 until the nightly import."
echo "==> Publishing sets, catalogs and symbology to KV..."
bun scripts/seed-reference.ts --remote $IF_MISSING || echo "!!! Reference publish failed — /sets, /catalog/* and /symbology answer 503 until the nightly import."

#     And retire superseded store builds, whether or not this deploy publishes one. Cleanup is not
#     part of publishing: the sweep used to live inside the store publisher, so the common deploy —
#     which skips the import because a recent store is already live — skipped the cleanup too, and
#     KV reached 15 builds (~510MB of a 1GB namespace) against a policy of 2.
#
#     The sweep is BY ROLE (src/engine/kv-retention.ts): it keeps the build the manifest names, the
#     build that manifest replaced, and the build holding the upload lease (store:publishing), and
#     retires every other generation. It did not always protect the last: on 2026-09-14/15 two deploys retired
#     the coordinator's half-uploaded generation as "superseded" — its built_at is stamped when the
#     build starts, days before the deploy-built generations that land while it crawls across
#     deploy resets — and the coordinator then published a manifest over the deleted chunks.
echo "==> Retiring superseded store builds..."
bun scripts/prune-kv.ts --remote || echo "!!! Store retention failed — superseded builds stay in KV until the next import."

#     The manifest this build's Worker reads is `store:manifest:v<its archive format>` (backlog x19).
#     On the first deploy of that code the namespace holds only the legacy `store:manifest`; when it
#     is this build's format it is copied to the per-format key here, and the legacy key — what the
#     build still serving reads — is left alone. One read on every later deploy. Not fatal: readers
#     fall back to a same-format legacy manifest while their own key is absent.
echo "==> Making sure this build's archive format has its own manifest key..."
bun scripts/ensure-format-manifest.ts --remote \
    || echo "!!! Per-format manifest not ensured — readers fall back to a same-format store:manifest meanwhile."

if [[ "${FORCE_IMPORT:-}" != "1" && -n "$STORE_AGE" ]]; then
    # The live build's tag alias map, for a build that predates the map shipping with the store
#     (src/engine/tag-aliases.ts) or the index in it (src/engine/tag-alias-index.ts), which is added
#     to the map that is there. A no-op once every live build carries one — the import below
#     publishes it beside a fresh store, the nightly beside its own — and it lives HERE, on the
#     skip path, because this is the one deploy that publishes nothing else: Workers Builds runs
#     this script from postinstall and deploys with a bare `wrangler deploy`, never deploy.sh.
#     Not fatal, but loud: the symptom (alias tag spellings match nothing) is silent everywhere else.
echo "==> Ensuring the live store's tag alias map is published..."
bun scripts/publish-tag-aliases.ts --remote \
    || echo "!!! Tag alias map not checked or not updated (above). A map that was live still is; without one, alias tag spellings match nothing until the next import."
echo "==> A store built $STORE_AGE is already live — skipping the import."
    echo "    (FORCE_IMPORT=1 rebuilds it anyway.)"
    exit 0
fi
# Say why the import is running. store-age has already printed the SPECIFIC
# finding on stderr just above — nothing published, a manifest whose chunks are
# gone, a store Scryfall has superseded, or a read that failed — so this line
# must not invent a different one. It used to say "No current store published"
# for every one of those, which reported a stale-but-present store as an absent
# one: the same class of lie the store-age reason text exists to prevent.
if [[ -n "$STORE_AGE" ]]; then
    # Only reachable with FORCE_IMPORT=1; every other path with a live store
    # returned above.
    echo "==> FORCE_IMPORT=1 — rebuilding even though a store built $STORE_AGE is live."
elif [[ "$STORE_AGE_STATUS" -eq 2 ]]; then
    echo "==> Could not read the live store's state — running the full bulk import to be safe."
else
    echo "==> The live store is missing or superseded (reason above) — running the full bulk import."
fi

# 3. Full native import. 20 minutes and 2 vCPU in Workers Builds, versus a 128MB
#    isolate and 30s alarms in the Worker runtime — which is why this lives in
#    the build and the in-Worker pipeline only handles nightly changes. The
#    reason is WALL CLOCK, not memory: the builder streams the corpus to a spill
#    file under store-build/ and builds one partition at a time, so the real
#    517,746-row multilingual corpus measures 451MiB peak RSS in 52s (it held
#    every draft in one Vec until 2026-08-16 and peaked at 7.41GiB, a 1-2 year
#    runway against this environment's 8GB — see engine/builder/src/spill.rs).
#    Memory moved onto scratch disk: ~1.5GB of spill, briefly ~3GB while the
#    demux holds the single spill and its per-partition cut at once, then
#    deleted partition by partition as the loop consumes them (and on every
#    error path). store-build/ still holds rows.jsonl (~1.7GB) as it always has.
#
#    `--partitions auto` makes the builder cut the store into N archives
#    (N = the smallest count whose LARGEST partition projects 5% under the KV
#    chunk cut, engine/builder/src/sizing.rs — twinned with src/import-sizing.ts,
#    so the deploy build and the nightly pick the same N for the same corpus) and emit
#    a v2 manifest skeleton with partition_count/partition_hash/partitions[] —
#    which is the only store shape a generation-20 deployment can serve. The
#    builder REJECTS argv it does not recognise (its parser matches exactly), so
#    if this checkout's builder predates the flag the build FAILS LOUDLY here
#    rather than silently publishing an unpartitioned store that ships the site
#    dark; seed-remote-kv.ts refuses an unpartitioned build dir for the same
#    reason, as the second line of defense.
# 2c. The deploy fence (backlog x3), BEFORE the build: every nightly run that began before this
#     moment retires at its next alarm or KV write and publishes nothing, and seed-remote-kv.ts then
#     takes the upload lease from it and retires its half-uploaded family before this store's first
#     key. The build's minutes are what let KV show the fence everywhere first. Not fatal:
#     seed-remote-kv.ts writes a fence itself (and waits it out) when it finds none this recent.
echo "==> Fencing off any nightly import in flight (the deploy wins)..."
bun scripts/deploy-fence.ts --remote \
    || echo "!!! Deploy fence not written — the store upload writes one and waits for it to settle."

# 3a. The `is:` lists the last nightly refreshed (src/import-is-lists.ts), handed to the builder so
#     this store is tagged from the lists the nightly's was. Eight `is:` values — covered, intro,
#     invitational, jumpstart, misprint, related, spellbook, spikey — are Scryfall's own record,
#     compiled into the builder as of the day `bun run is-lists` was last committed and refreshed
#     from api.scryfall.com by every nightly, which leaves what it read in KV. This build runs on
#     most pushes (whenever Scryfall has regenerated its dumps since the live store), and without
#     this step each one would take those eight values back to the committed day until 11:17 UTC.
#
#     It asks Scryfall nothing — a deploy's lists are the last night's, never fresher — and it is
#     never fatal: with no file (no nightly yet, a commit that regenerated the compiled table, a KV
#     read that failed) the builder tags from the compiled table and the script has said which.
#     The builder itself refuses a table that was not composed over ITS compiled one.
mkdir -p store-build
IS_LISTS_FLAG=""
bun scripts/is-lists-override.ts --remote --out store-build/is-lists-override.tsv \
    || echo "!!! Could not ask for the nightly's is: lists — building with the compiled table."
if [[ -s store-build/is-lists-override.tsv ]]; then
    IS_LISTS_FLAG="--is-lists store-build/is-lists-override.tsv"
fi

echo "==> Building the card store from Scryfall bulk data (~450MB, a few minutes)..."
"$REPO_ROOT/scripts/with-rust.sh" cargo build --profile fast-native -p sylvan-store-builder
# shellcheck disable=SC2086  # deliberately split: empty, or a flag and its path
./target/fast-native/sylvan-store-builder --out store-build --partitions auto $IS_LISTS_FLAG

# 4. The parser's tag alias map is no longer generated here. It ships WITH the store: the builder
#    wrote it to store-build/tag-aliases.json beside the archives, and seed-remote-kv.ts publishes
#    it to KV under the build's own key (src/engine/tag-aliases.ts) — the same thing the nightly
#    coordinator does for its builds. A committed module could only ever describe the dumps of
#    the last MANUAL import, and the nightly rebuilt the store from newer dumps every day.
#
# 4b. NOT the parser's set release dates (src/parser/set-dates.gen.ts). That table is committed
#     and refreshed by hand with `bun run set-dates`; regenerating it here made the deployed parser
#     differ from the pushed commit — and only on the deploys that rebuilt the store.

echo "==> Publishing the store to KV..."
bun scripts/seed-remote-kv.ts store-build

# 5. The scryfall id → oracle id index behind /cards/:id/rulings (src/engine/oracle-index.ts),
#    from the builder's oracle-pairs.bin sidecar. AFTER the store, and NEVER fatal: without it the
#    rulings route asks the engine, which is what it did before the index existed. Only here, not
#    on the skip path above — the pairs come from this build, so a deploy that skips the import
#    leaves the index to the nightly's `oracle_index` phase (which diffs against the same meta, so
#    whichever runs second writes only the buckets that moved).
# The deploy path has no purge of its own (only the Worker can issue one), so the answers cached
# from the store this one replaced would be served for up to sixteen hours. Ask the Worker.
bun scripts/request-cache-purge.ts --remote "a deploy published a store" \
    || echo "!!! Cache purge not requested — answers cached from the previous store age out over sixteen hours."

echo "==> Publishing the oracle index to KV..."
bun scripts/seed-oracle-index.ts store-build \
    || echo "!!! Oracle index not published — /cards/:id/rulings asks the engine until the nightly import."

echo "==> Card index published."
