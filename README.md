# CacheShield

CacheShield keeps an Anthropic prompt cache warm between turns and stops commands that would silently discard it. It sends a keepalive ping only when the expected saving exceeds the ping cost, and can compact just before TTL expiry if you opt in.

## What it looks like

```text
Above the prompt:
Cache warm · 120k · 4m12s left · $0.41 rewrite risk · pings 0/3

/cache-shield status:
CacheShield Status (WARM)
  Model:          claude-sonnet-4-6 (Sonnet 4.6, $3/MTok in)
  Cached prefix:  120k tokens (4m12s left)
  TTL window:     5m (auto-env, 1.25x write, lead 30s)
  Rewrite risk:   ~$0.41 (est.)
  Idle pings:     0/3
  Protections:    guard=on, warm-compact=off
  Lifetime (est): $1.20 saved, 4 pings ($0.12), 2 busts prevented, 0 dead-prefix disarms, 0 warm compacts
```

## Install

```text
/plugin install cache-shield --marketplace rahulthakore16/cache-shield
```

## How it works

- **Presence.** `pReturn` combines active turns, shielded subagents and long tools, recent repository edits, and OS idle time. When idle probing is unavailable it falls back to the last user activity.
- **Expected value.** A ping runs inside the TTL lead window only when `pReturn * avoided rewrite - ping cost >= minEvUsd`. The default floor is $0.05.
- **Subagent shielding.** `Agent`, `Task`, `Bash`, and `mcp__*` calls mark the parent cache as shielded. The shield bypasses the idle ping cap and blocks auto-compaction while work is in flight.
- **Cache-bust guard.** `/model`, `/mcp`, `/clear`, and `/rewind` prompt before they invalidate a warm prefix. Proceed resets the cache state; Cancel preserves it. Changes to `CLAUDE.md` or the tool list also raise a warning.
- **TTL detection.** The plugin uses a manual override, then `ANTHROPIC_CACHE_TTL`, `CLAUDE_CODE_CACHE_TTL`, `ENABLE_PROMPT_CACHING_1H`, user settings, usage signals, and finally the 5-minute default.

Costs use Anthropic list prices. Cache reads cost 0.1x input on most models and 0.05x on Opus 5.5 and Sonnet 5.5. A 5-minute cache write costs 1.25x input; a 1-hour write costs 2x.

## Commands

| Command | Effect |
| --- | --- |
| `/cache-shield status` | Model, cached tokens, TTL, rewrite risk, usage stats |
| `/cache-shield on` / `off` | Enable or pause the plugin |
| `/cache-shield compact on` / `off` | Toggle warm-edge `/compact` |
| `/cache-shield guard on` / `off` | Toggle the cache-bust guard |
| `/cache-shield ttl 5m` / `1h` | Override the detected TTL |
| `/cache-shield config` | Show active thresholds |

## Data and privacy

CacheShield runs locally inside Claude Code. It reads `CLAUDE.md`, `.claude/CLAUDE.md`, repository file modification times, and OS idle time through the host's process probe. It sends no telemetry to third-party servers; keepalive pings only call Anthropic through Claude Code's own `$.model.fork()`.

## Development

```bash
./scripts/verify.sh
claude plugin test .
```

`./scripts/verify.sh --strict-directory` adds the plugin-directory catalog checks. `--live-smoke` makes one real headless API call and is off by default.

## License

MIT. See `LICENSE`.
