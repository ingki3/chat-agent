#!/usr/bin/env bash
# CI (#219, #377): the required checks `test` and `e2e`. They pass when every shard passed, or when the shards were
# skipped on purpose — a documentation-only pull request into dev (#219). Reusing a tree that already passed waits for
# #390. Usage: aggregate.sh <changes job result> <docs_only> <shards result>. Tested in scripts/test/ci-rules.test.ts.
set -euo pipefail

changes=${1:-} docs_only=${2:-} shards=${3:-}
echo "changes=$changes docs_only=$docs_only shards=$shards"
if [ "$changes" != success ]; then
  echo "the changes job did not pass: nothing tells whether the shards may be skipped" >&2
  exit 1
fi
if [ "$shards" = success ]; then exit 0; fi
if [ "$shards" = skipped ] && [ "$docs_only" = true ]; then
  echo "documentation only: the shards were skipped"
  exit 0
fi
echo "a shard did not pass ($shards)" >&2
exit 1
