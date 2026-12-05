#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 1 ]; then
	echo "usage: run-suites.sh <test-image>" >&2
	exit 2
fi
image="$1"
pnpm_bin=/usr/local/bin/pnpm
python_bin=$(docker run --rm --platform linux/amd64 --pull never --network none "${image}" \
	sh -c 'ls -d /opt/ai-review-bot/python/cpython-3.12.*/bin')

run_suite() {
	echo "== $*"
	docker run --rm --platform linux/amd64 --pull never --network none \
		-e "PNPM_BIN=${pnpm_bin}" -e "PYTHON_BIN=${python_bin}" "$@"
}

leaked=$(docker run --rm --platform linux/amd64 --pull never --network none "${image}" \
	find /repo \( -name node_modules -prune \) -o \( -name .env -o \( -name '.env.*' ! -name .env.example \) \
	-o -name .npmrc -o -name '*.key' -o -name '*.pem' -o -name .git -o -name .superpowers -o -name .worktrees \
	-o -name .claude -o -name .serena -o -name .beads -o -name .dolt -o -name .vercel -o -name .ai-review \) -print)
if [ -n "${leaked}" ]; then
	echo "build context leaked into ${image}; .dockerignore must exclude:" >&2
	echo "${leaked}" >&2
	exit 1
fi

failed=0
run_suite "${image}" pnpm test:hardening || failed=1
run_suite -e REQUIRE_PNPM_BIN=1 "${image}" pnpm test src/materialize/node-install.test.ts || failed=1
run_suite "${image}" sh -c 'PATH="${PYTHON_BIN}:${PATH}" exec pnpm test src/materialize/python-env.test.ts' || failed=1
exit "${failed}"
