# CacheShield

A Claude Code mod that keeps Anthropic prompt caches warm with presence-aware
EV math, guards against accidental prefix invalidation, shields the parent
session during slow subagents and tools, and compacts right before expiry.

## Install

```
/plugin install cache-shield --marketplace rahulthakore16/cache-shield
```

## Commands

- `/cache-shield status` — model, cached tokens, TTL window, rewrite risk, stats
- `/cache-shield on|off` — enable or pause the plugin
- `/cache-shield compact on|off` — opt into warm-edge `/compact`
- `/cache-shield guard on|off` — guard cache-busting commands above the token threshold
- `/cache-shield ttl 5m|1h` — override the detected prompt-cache TTL
- `/cache-shield config` — show effective configuration

`/model`, `/mcp`, `/clear`, and `/rewind` are guarded while the cache is warm.
Choosing **Proceed anyway** resets the cache; choosing **Cancel** preserves it.

## Configuration

TTL is detected in this order: manual override, environment
(`ANTHROPIC_CACHE_TTL`, `CLAUDE_CODE_CACHE_TTL`, `ENABLE_PROMPT_CACHING_1H`),
user settings, usage signals, then the 5-minute default.

## Verify

```
./scripts/verify.sh
```

The verifier is fully offline. Use `--strict-directory` for catalog checks or
`--live-smoke` to include one real headless API call.
