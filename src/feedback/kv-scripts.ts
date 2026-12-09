const VALID_TTL = (arg: string) =>
	`if not string.match(${arg}, '^[1-9]%d*$') then return redis.error_reply('ERR invalid TTL') end`;

const OWNED_CLAIM = `local v = redis.call('get', KEYS[1])
if not v then return 0 end
local ok, d = pcall(cjson.decode, v)
if not (ok and type(d) == 'table' and d.runId == ARGV[1]) then return 0 end
`;

/** KEYS[1]=claim. ARGV: runId, JSON value, ttl seconds. Sets when absent, or
 * refreshes the TTL when the stored claim already belongs to runId. */
export const CLAIM_ACQUIRE = `${VALID_TTL("ARGV[3]")}
local v = redis.call('get', KEYS[1])
if not v then
  redis.call('set', KEYS[1], ARGV[2], 'EX', ARGV[3])
  return 1
end
local ok, d = pcall(cjson.decode, v)
if ok and type(d) == 'table' and d.runId == ARGV[1] then
  redis.call('expire', KEYS[1], ARGV[3])
  return 1
end
return 0`;

/** KEYS[1]=claim. ARGV: runId. Deletes only a claim owned by runId. */
export const CLAIM_RELEASE = `${OWNED_CLAIM}return redis.call('del', KEYS[1])`;

/** KEYS[1]=claim. ARGV: runId, ttl seconds. Extends only a claim owned by runId. */
export const CLAIM_RENEW = `${VALID_TTL("ARGV[2]")}
${OWNED_CLAIM}return redis.call('expire', KEYS[1], ARGV[2])`;

/** KEYS[1]=key. ARGV: expected value. Deletes only on an exact match. */
export const DEL_IF_EQ = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end
return 0`;

/** KEYS[1]=key. ARGV: expected value, ttl seconds. Extends only on an exact match. */
export const EXPIRE_IF_EQ = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('expire', KEYS[1], ARGV[2]) end
return 0`;

/** KEYS: lease key, target key. ARGV: token, value, ttl seconds. Writes the
 * target only while the lease key still holds token. */
export const SET_IF_HELD = `if redis.call('get', KEYS[1]) == ARGV[1] then
  redis.call('set', KEYS[2], ARGV[2], 'EX', ARGV[3])
  return 1
end
return 0`;

/** KEYS[1]=counter. ARGV: ttl seconds. Adds one, sets the TTL in the same step,
 * and returns the new count. The TTL is checked first (a positive integer of at
 * most 4294967295) so a TTL Redis would refuse cannot leave the counter bumped. */
export const INCR_WITH_TTL = `if not string.match(ARGV[1], '^[1-9]%d*$') or #ARGV[1] > 10 or tonumber(ARGV[1]) > 4294967295 then return redis.error_reply('ERR invalid TTL') end
local n = redis.call('incr', KEYS[1])
redis.call('expire', KEYS[1], ARGV[1])
return n`;

/** KEYS[1]=sorted set. ARGV: member, cutoff. Removes the member only while its score is below the cutoff, so a heartbeat refreshed after the caller read it survives. */
export const ZREM_IF_STALE = `local score = redis.call('zscore', KEYS[1], ARGV[1])
if score and tonumber(score) < tonumber(ARGV[2]) then return redis.call('zrem', KEYS[1], ARGV[1]) end
return 0`;

/** KEYS: lock, record, counter, index, generation. ARGV: token, member. A generation that is not a canonical decimal (no sign, no leading zeros, at most 10 digits) is overwritten with 0 before anything is deleted. Deletes the record and counter, removes the member from the index and bumps the generation, only while the lock still holds the token. */
export const DEL_RECORD_IF_HELD = `if redis.call('get', KEYS[1]) ~= ARGV[1] then return 0 end
local generation = redis.call('get', KEYS[5])
if generation and generation ~= '0' and (#generation > 10 or not string.match(generation, '^[1-9]%d*$')) then redis.call('set', KEYS[5], '0') end
redis.call('del', KEYS[2], KEYS[3])
redis.call('zrem', KEYS[4], ARGV[2])
redis.call('incr', KEYS[5])
redis.call('expire', KEYS[5], 604800)
return 1`;

/** KEYS: lock, index. ARGV: token, member. Removes the member only while the lock still holds the token. */
export const ZREM_IF_HELD = `if redis.call('get', KEYS[1]) ~= ARGV[1] then return 0 end
return redis.call('zrem', KEYS[2], ARGV[2])`;

/** KEYS[1]=sorted set of permits scored by expiry (ms). ARGV: holder, now ms, ttl ms, limit. Drops expired permits, then admits the holder when it already holds one (refreshing it) or the live count is below the limit. Returns 1 when a new permit was taken, 2 when the holder's existing permit was refreshed, 0 when full. Arguments are validated before anything changes. */
export const SEM_ACQUIRE = `if not string.match(ARGV[2], '^%d+$') or #ARGV[2] > 15 then return redis.error_reply('ERR invalid now') end
if not string.match(ARGV[3], '^[1-9]%d*$') or #ARGV[3] > 15 then return redis.error_reply('ERR invalid TTL') end
if not string.match(ARGV[4], '^[1-9]%d*$') or #ARGV[4] > 9 then return redis.error_reply('ERR invalid limit') end
redis.call('zremrangebyscore', KEYS[1], '-inf', ARGV[2])
local expiry = tonumber(ARGV[2]) + tonumber(ARGV[3])
if redis.call('zscore', KEYS[1], ARGV[1]) then
  redis.call('zadd', KEYS[1], expiry, ARGV[1])
  return 2
end
if redis.call('zcard', KEYS[1]) >= tonumber(ARGV[4]) then return 0 end
redis.call('zadd', KEYS[1], expiry, ARGV[1])
return 1`;
