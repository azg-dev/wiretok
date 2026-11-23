# Wiretok for Ash's harnesses: dsh, Command Code, OpenCode, Codex, Claude Code, Antigravity

One dashboard (tokens, cache, cost, context pressure, compaction, model-swap
detection) across every coding harness, 100% local and read-only. This fork
adds two collectors upstream Wiretok does not have:

| Harness | Where Wiretok reads | What you get |
| :--- | :--- | :--- |
| **DeepSeek Harness (dsh)** | `$DSH_HOME/sessions` (default `~/.dsh/sessions`), `session*.jsonl` **and** `session*.jsonl.zstd` | Per-step tokens (input/output/cache read/cache write/reasoning), tok/s from stream spans, compaction events with shadowed-token counts, model switches |
| **Command Code (`cmd`)** | `~/.commandcode/projects/**/*.jsonl` | Per-message tokens, cache read/write, provider/model per message, per-turn latency, session titles |
| OpenCode | `opencode.db` (already upstream) | Tokens, cache, compaction, part timing |
| Codex CLI | `~/.codex/sessions` (already upstream) | Tokens, reasoning, context |
| Claude Code | `~/.claude/projects` (already upstream) | Tokens, cache read/write |
| Antigravity 2.0 | Official plugin hooks (already upstream) | Live sessions, subagent trees, context % |

Nothing is patched, no credential file is ever opened (`$DSH_HOME/.credentials.yaml`,
`~/.commandcode/auth.json`, `providers.json`, `~/.claude/.credentials.json`,
`~/.codex/auth.json` are all off-limits by design and covered by the test suite).

## Install (any machine: Windows PC, Mac, Linux, Proxmox LXC)

Needs Node.js 22+ (22.15+ for the zstd dsh logs; current 22 LTS is fine).

```bash
git clone https://github.com/azjhf-dev/wiretok.git
cd wiretok
node --no-warnings bin/wiretok.mjs init     # discovers every harness on the machine
node --no-warnings bin/wiretok.mjs web      # dashboard on http://127.0.0.1:19840
```

Run it on **each machine that runs harnesses** — Wiretok is local-first and
keeps its own DB per machine (`~/.wiretok/`), there is no cloud sync.

### Windows one-click (English launchers, this fork)

- `Wiretok Start.cmd` — starts detached, opens the browser
- `Wiretok Stop.cmd` — stops the standalone server

(The original Turkish `Wiretok Baslat.cmd` / `Wiretok Durdur.cmd` still ship.)

### Mobile view (phone on same Wi-Fi)

```bash
node --no-warnings bin/wiretok.mjs web --lan
```

Prints a QR code; the mobile view is read-only and PIN-protected (6-digit,
5-attempt lockout). Privacy mask is forced ON for LAN viewers.

## DeepSeek Harness specifics

- Works with both storage encodings: raw JSONL (`compression: 'none'`) and the
  default zstd frames (`session.v3.jsonl.zstd` etc.). Torn frames from a crash
  are skipped, same as dsh's own recovery.
- dsh `outputTokens` includes reasoning; Wiretok reports output **without**
  reasoning and reasoning separately, consistent with the other collectors.
- Extra session roots (e.g. a second `DSH_HOME` on another drive):
  `WIRETOK_DSH_DIRS="D:\\other\\.dsh\\sessions"` (path-delimited).
- TTFT is not derivable from dsh passive logs (they record stream spans, not
  request-send time). For true TTFT/TPOT and live model-swap fingerprinting,
  point a provider's base URL at the tee proxy in
  `$DSH_HOME/profiles/<profile>/cordis.patch.yml`:

  ```yaml
  baseURL: http://127.0.0.1:19841/v1
  ```

  then start the proxy: `node bin/wiretok.mjs tee-proxy`.

## Command Code specifics

- Transcripts are append-only JSONL trees; the collector follows appends
  incrementally and ignores checkpoints/prompts sidecars.
- Multi-root setups: `WIRETOK_COMMANDCODE_DIRS=/extra/path/projects`.
- Live wire capture: route a BYOK provider through the tee proxy by setting its
  `baseURL` in `~/.commandcode/providers.json` to `http://127.0.0.1:19841/v1`.

## Antigravity plugin (once per machine)

Register `plugins/` in `~/.gemini/config/plugins.json`:

```json
{ "entries": [{ "path": "C:/path/to/wiretok/plugins" }] }
```

(Unix path on Mac/Linux.) Antigravity then auto-loads the hooks, the agent
skill, and the Wiretok sidecar panel.

## Tests

```bash
npm test                                    # upstream suite (12 checks)
node --no-warnings ./test/collectors-local.test.mjs   # dsh + cmd fixtures
```
