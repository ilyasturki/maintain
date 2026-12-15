#!/usr/bin/env bash
# Replays .github/workflows/ci.yml on the last commit of this branch, from a clean copy.
set -u

root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

mkdir -p "$work/src" "$work/home" "$work/bin"
git -C "$root" archive HEAD | tar -x -C "$work/src"

tools="bun bunx node git bash sh env taskset tar gzip cat ls cp mv rm ln mkdir rmdir chmod chown stat touch sed grep head tail sort uniq tr wc sleep true false printf echo date dirname basename mktemp uname id cut find xargs diff tee seq readlink realpath nice ionice which test expr"
for tool in $tools; do
    found=$(command -v "$tool") && ln -s "$found" "$work/bin/$tool"
done

e2e=$(awk '/name: E2E/ { found = 1; next } found && /run:/ { sub(/^ *run: /, ""); print; exit }' "$work/src/.github/workflows/ci.yml")
if [ -z "$e2e" ]; then
    echo "ci-replay: no E2E step in ci.yml" >&2
    exit 1
fi

run() {
    local env=(-i "HOME=$work/home" "PATH=$work/bin" CI=true)
    [ -n "${PLAYWRIGHT_BROWSERS_PATH:-}" ] && env+=("PLAYWRIGHT_BROWSERS_PATH=$PLAYWRIGHT_BROWSERS_PATH")
    (cd "$work/src" && env "${env[@]}" taskset -c 0,1 bash -c "$1")
}

run 'bun install --frozen-lockfile && bun run check'
check=$?
echo "ci-replay: bun install --frozen-lockfile && bun run check exited $check"

run "$e2e"
e2e_code=$?
echo "ci-replay: $e2e exited $e2e_code"

[ "$check" -eq 0 ] && [ "$e2e_code" -eq 0 ]
