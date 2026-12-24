# Sylvan Librarian on Cloudflare

## Cloudflare Free compatibility is a hard requirement

The complete application must deploy and run on Cloudflare's Free plan without
a payment method. This includes serving searches, building the initial card
index, and refreshing it nightly. Apply this requirement to every feature,
optimization, dependency, and infrastructure change.

- Keep the default deployment fully functional without paid bindings, higher
  quotas, or external infrastructure. A paid account may serve more traffic,
  but the Free account must support the same features and return the same results.
- For changes that affect resource use, check the current Cloudflare limits and
  measure the affected paths. Check Worker CPU and memory, bundle size, Durable
  Object requests and duration, storage, database rows, and KV operations as
  relevant. Count calls across partitions, including retries and cold starts.
- Leave room for normal traffic and the nightly refresh. Preserve the import
  safeguards in [src/import-budget.ts](src/import-budget.ts). Account for the
  quota consumed by benchmarks and repeated deployments, too.
- Report the measurements and any unverified limits. If a change would require
  a paid plan, redesign it before shipping. A successful deploy or a benchmark
  on a paid account alone does not establish Free compatibility.

See the [README](README.md) under **Free-plan fit** for the current design.
