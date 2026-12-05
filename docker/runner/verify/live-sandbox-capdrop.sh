id -u
echo "--- without capdrop"
grep -E '^(CapEff|NoNewPrivs):' /proc/self/status
touch /opt/ai-review-bot/probe; echo "opt=$?"
rm -f /opt/ai-review-bot/probe
echo "--- with capdrop"
capdrop /bin/bash -c '
grep -E "^(CapEff|CapBnd|CapAmb|NoNewPrivs):" /proc/self/status
touch /opt/ai-review-bot/probe 2>/dev/null; echo "opt=$?"
touch /usr/local/bin/probe 2>/dev/null; echo "bin=$?"
touch /etc/probe 2>/dev/null; echo "etc=$?"
touch ~/probe; echo "home=$?"
git --version; pnpm --version; uv --version; rg --version | head -1
/opt/ai-review-bot/serena/bin/serena --help >/dev/null 2>&1; echo "serena=$?"
'
