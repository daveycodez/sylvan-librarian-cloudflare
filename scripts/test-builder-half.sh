#!/usr/bin/env bash
# Half of `cargo test -p sylvan-store-builder`, for ci.yml's two builder jobs:
#
#   scripts/test-builder-half.sh 1|2 [cargo flags, e.g. --profile fast-native]
#
# The crate's ~50 integration-test binaries are most of its build, and one job took
# 2m10s with a cold cache. Each half takes every other one, by cargo's own list, so
# a new test file lands in exactly one half without being named anywhere. Half 2
# also runs what is left: the unit tests, the examples' build and the doctests.
set -euo pipefail

cd "$(dirname "$0")/.."

half="${1:-}"
[[ "$half" == 1 || "$half" == 2 ]] || { echo "usage: $0 1|2 [cargo flags]" >&2; exit 2; }
shift

# Any other target (a bench, say, or an example with `test = true`) is an error rather
# than a skip: neither half would run its tests.
tests=$(scripts/with-rust.sh cargo metadata --no-deps --format-version 1 \
    | jq -r '.packages[] | select(.name == "sylvan-store-builder").targets[]
        | if .kind == ["test"] then .name
          elif .kind == ["lib"] or .kind == ["bin"] then empty
          elif .kind == ["example"] and .test == false then empty
          else error("neither half runs this target: \(.)") end' \
    | sort | awk -v half="$half" 'NR % 2 == half % 2 { print "--test", $0 }')
# An empty list would leave half 2 green on the unit tests alone.
[[ -n "$tests" ]] || { echo "$0: cargo lists no integration tests for sylvan-store-builder" >&2; exit 1; }

# $tests is unquoted on purpose: one word per flag and per name.
if [[ "$half" == 1 ]]; then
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
