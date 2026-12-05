#!/usr/bin/env bash
set -euo pipefail

container=$(docker run -d --rm redis:7)
trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT

ready=0
for _ in $(seq 100); do
	if docker exec "$container" redis-cli ping 2>/dev/null | grep -q PONG; then
		ready=1
		break
	fi
	sleep 0.2
done
if [ "$ready" -ne 1 ]; then
	echo "redis did not answer PING within 20s" >&2
	exit 1
fi

REDIS_CONTAINER="$container" pnpm exec vitest run src/feedback/kv-contract.test.ts
