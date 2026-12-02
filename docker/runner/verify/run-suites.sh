#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 1 ]; then
	echo "usage: run-suites.sh <test-image>" >&2
	exit 2
fi
image="$1"
pnpm_bin="${PNPM_BIN:-/usr/local/bin/pnpm}"

run_suite() {
	echo "== $*"
	docker run --rm --platform linux/amd64 --pull never --network none \
		-e "PNPM_BIN=${pnpm_bin}" -e "PYTHON_BIN=/opt/ai-review-bot/python/cpython-3.12-linux-x86_64-gnu/bin" "$@"
}

failed=0
run_suite "${image}" pnpm test:hardening || failed=1
run_suite -e REQUIRE_PNPM_BIN=1 "${image}" pnpm test src/materialize/node-install.test.ts || failed=1
run_suite "${image}" sh -c 'PATH="${PYTHON_BIN}:${PATH}" exec pnpm test src/materialize/python-env.test.ts' || failed=1
exit "${failed}"
