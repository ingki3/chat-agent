#!/usr/bin/env bash
# CI (#219, #377): the required checks `test` and `e2e`. They pass when every shard passed, or when the shards were
# skipped on purpose — a documentation-only pull request (#219), or a tree that already passed (reused, principle T4).
# Usage: aggregate.sh <changes job result> <docs_only> <reuse> <shards result>. Tested in scripts/test/ci-reuse.test.ts.
set -euo pipefail

changes=${1:-} docs_only=${2:-} reuse=${3:-} shards=${4:-}
echo "changes=$changes docs_only=$docs_only reuse=$reuse shards=$shards"
if [ "$changes" != success ]; then
  echo "the changes job did not pass: nothing tells whether the shards may be skipped" >&2
  exit 1
fi
if [ "$shards" = success ]; then exit 0; fi
if [ "$shards" = skipped ] && [ "$docs_only" = true ]; then
  echo "documentation only: the shards were skipped"
  exit 0
fi
if [ "$shards" = skipped ] && [ "$reuse" = true ]; then
  echo "this tree already passed every shard: the shards were skipped (principle T4)"
  exit 0
fi
echo "a shard did not pass ($shards)" >&2
exit 1
