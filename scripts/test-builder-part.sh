#!/usr/bin/env bash
# One part of `cargo test -p sylvan-store-builder`, for ci.yml's builder jobs:
#
#   scripts/test-builder-part.sh PART PARTS [cargo flags, e.g. --profile fast-native]
#
# The crate's ~50 integration-test binaries are most of its build, and one job took
# 2m10s with an empty cache. They are dealt out in turn from cargo's own list, so a
# new test file lands in exactly one part without being named anywhere. The last part
# also runs what is left: the unit tests, the examples' build and the doctests.
#
# Built alone, the crate gets flate2's miniz_oxide backend, as the deployed builder
# does (import-store.sh). `cargo test --workspace` gives it zlib-rs, which engine/wasm
# asks for; `bun run gate` still tests that combination.
set -euo pipefail

cd "$(dirname "$0")/.."

part="${1:-}" parts="${2:-}"
if ! [[ "$part" =~ ^[1-9]$ && "$parts" =~ ^[1-9]$ ]] || ((part > parts)); then
    echo "usage: $0 PART PARTS [cargo flags]" >&2
    exit 2
fi
shift 2

# Any other target (a bench, say, or an example with `test = true`) is an error rather
# than a skip: no part would run its tests.
tests=$(scripts/with-rust.sh cargo metadata --no-deps --format-version 1 \
    | jq -r '.packages[] | select(.name == "sylvan-store-builder").targets[]
        | if .kind == ["test"] then .name
          elif .kind == ["lib"] or .kind == ["bin"] then empty
          elif .kind == ["example"] and .test == false then empty
          else error("no part runs this target: \(.)") end' \
    | sort | awk -v part="$part" -v parts="$parts" 'NR % parts == part % parts { print "--test", $0 }')
# An empty list would leave the last part green on the unit tests alone.
[[ -n "$tests" ]] || { echo "$0: no integration tests for part $part of $parts" >&2; exit 1; }

# $tests is unquoted on purpose: one word per flag and per name.
if ((part < parts)); then
    # shellcheck disable=SC2086
    exec scripts/with-rust.sh cargo test "$@" -p sylvan-store-builder $tests
fi
# `cargo test` links the examples as the programs they are; `cargo test --examples`
# would link test harnesses instead and never look at what only their main() reaches.
scripts/with-rust.sh cargo build "$@" -p sylvan-store-builder --examples
# shellcheck disable=SC2086
scripts/with-rust.sh cargo test "$@" -p sylvan-store-builder --lib --bins $tests
# cargo will not mix --doc with other targets.
exec scripts/with-rust.sh cargo test "$@" -p sylvan-store-builder --doc
