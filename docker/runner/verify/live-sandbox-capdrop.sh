#!/usr/bin/env bash
set -u
failures=0
expect() {
	if [ "$2" != "$3" ]; then
		echo "FAIL $1: got $2, want $3"
		failures=$((failures + 1))
	else
		echo "ok   $1=$2"
	fi
}

cleanup() { rm -f /opt/ai-review-bot/probe /usr/local/bin/probe /etc/probe ~/probe; }

expect uid "$(id -u)" 1000
touch /opt/ai-review-bot/probe 2>/dev/null
expect "opt without capdrop (control: the hole this closes)" "$?" 0
cleanup

result=$(capdrop /bin/bash -c '
	echo "capeff=$(grep ^CapEff: /proc/self/status | tr -d "[:space:]")"
	echo "nonewprivs=$(grep ^NoNewPrivs: /proc/self/status | tr -d "[:space:]")"
	touch /opt/ai-review-bot/probe 2>/dev/null; echo "opt=$?"
	touch /usr/local/bin/probe 2>/dev/null; echo "bin=$?"
	touch /etc/probe 2>/dev/null; echo "etc=$?"
	touch ~/probe 2>/dev/null; echo "home=$?"
	git --version >/dev/null; echo "git=$?"
	pnpm --version >/dev/null; echo "pnpm=$?"
	uv --version >/dev/null; echo "uv=$?"
	rg --version >/dev/null; echo "rg=$?"
	/opt/ai-review-bot/serena/bin/serena --help >/dev/null 2>&1; echo "serena=$?"
')
cleanup
for want in capeff=CapEff:0000000000000000 nonewprivs=NoNewPrivs:1 opt=1 bin=1 etc=1 home=0 git=0 pnpm=0 uv=0 rg=0 serena=0; do
	key=${want%%=*}
	expect "capdrop $key" "$(echo "$result" | grep "^$key=" | cut -d= -f2-)" "${want#*=}"
done
exit "$failures"
