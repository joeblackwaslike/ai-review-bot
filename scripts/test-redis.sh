#!/usr/bin/env bash
set -euo pipefail

container=$(docker run -d --rm redis:7)
trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT

until docker exec "$container" redis-cli ping 2>/dev/null | grep -q PONG; do
	sleep 0.2
done

REDIS_CONTAINER="$container" pnpm exec vitest run src/feedback/kv-contract.test.ts
