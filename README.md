# CacheShield

CacheShield keeps an Anthropic prompt cache warm between turns and stops commands that would silently discard it. It sends a keepalive ping only when the expected saving exceeds the ping cost, and can compact just before TTL expiry if you opt in.

## Install

```
/plugin install cache-shield --marketplace rahulthakore16/cache-shield
```

## Commands

| Command | Effect |
| --- | --- |
| `/cache-shield status` | Model, cached tokens, TTL, rewrite risk, usage stats |
| `/cache-shield on` / `off` | Enable or pause the plugin |
| `/cache-shield compact on` / `off` | Toggle warm-edge `/compact` |
| `/cache-shield guard on` / `off` | Toggle the cache-bust guard |
| `/cache-shield ttl 5m` / `1h` | Override the detected TTL |
| `/cache-shield config` | Show active thresholds |

`/model`, `/mcp`, `/clear`, and `/rewind` are guarded while the cache is warm. Proceed resets the cache; Cancel preserves it.

## How it decides

Presence (`pReturn`) combines active turns, shielded subagents and tools, recent repo edits, and OS idle time. When idle probing is unavailable, it falls back to the last user activity. A ping fires inside the lead window when `pReturn * avoided rewrite cost - ping cost` clears `minEvUsd`.

Costs use Anthropic list prices. Cache reads cost 0.1x input on most models and 0.05x on Opus 5.5 and Sonnet 5.5; a 5-minute cache write costs 1.25x input, a 1-hour write 2x. Haiku 5.5 uses a conservative $0.50/$2.50 per MTok estimate.

TTL comes from a manual override, environment variables (`ANTHROPIC_CACHE_TTL`, `CLAUDE_CODE_CACHE_TTL`, `ENABLE_PROMPT_CACHING_1H`), user settings, usage signals, then the 5-minute default.

## Development

```
./scripts/verify.sh
```

The verifier runs offline. `--strict-directory` adds catalog checks; `--live-smoke` adds one real headless API call.
