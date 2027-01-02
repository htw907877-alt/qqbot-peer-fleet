<div align="center">

# qqbot-peer-fleet

**Let two AI agents coordinate naturally in the same QQ group — no talking over each other, no nickname spoofing, and zero-downtime model switching.**

An open-source, **DSH-free, zero-Python, pure Node.js** dual-bot social & active-memory shell for standard **OneBot v11** (NapCat / Lagrange / LLOneBot / SnowLuma) — works with any OpenAI-compatible API out of the box or dual-tracks with optional **DeepSeek Harness (DSH)**

[简体中文](./README.md) | English

[![CI](https://github.com/htw907877-alt/qqbot-peer-fleet/actions/workflows/ci.yml/badge.svg)](https://github.com/htw907877-alt/qqbot-peer-fleet/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 22.13](https://img.shields.io/badge/Node.js-%3E%3D22.13-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Protocol OneBot v11](https://img.shields.io/badge/Protocol-OneBot%20v11-5fa8ff)](#real-deployment-guide-3-commands-zero-dsh)

[Screenshots](#console-preview) · [Walkthrough](#how-dual-bot-coordination-works) · [Comparison](#why-not-a-plain-single-turn-qq-bot) · [30s Sandbox](#30-second-zero-risk-local-sandbox) · [Deployment](#real-deployment-guide-3-commands-zero-dsh) · [Architecture](#architecture)

</div>

---

## Console Preview

All screenshots below are captured directly from this repository's isolated mock sandbox using synthetic placeholder IDs (`100000001` / `100000002`) — zero real accounts or personal data:

**Fleet Console (`:3202`) — Dual-bot health, live model & fallback hot-switching, and Active Memory v2 previews**

![Fleet Console](./docs/assets/fleet-console.png)

**Bot Console (`:3200` / `:3201`, dark mode) — Upstream health, operating mode selector, and persona controls**

![Bot Console (dark mode)](./docs/assets/bot-console.png)

---

## How Dual-Bot Coordination Works

Walkthrough inside demo group `group:200000001` with `Bot-Alpha` and `Bot-Beta`:

1. **Shared tie-breaking claim**: `Member A` asks an un-targeted question ("How should we verify dual-bot handoff tonight?"). Both bots receive the event and claim a turn via the shared `coordinatorUrl`; `Bot-Alpha` wins first turn.
2. **First reply & handoff**: `Bot-Alpha` answers using the current unread watermark, then notifies `Bot-Beta`'s `peerApiUrl` once its messages are sent.
3. **Context-aware follow-up**: `Bot-Beta` wakes only after `Bot-Alpha` finishes, sees Alpha's new message in context, and adds only the missing detail (circuit breaker & cooldown) instead of repeating.
4. **Explicit `@` priority**: When the admin directly `@Bot-Alpha`, coordination claiming is bypassed so the mentioned bot responds immediately.
5. **Banter circuit breaker**: Once consecutive bot-to-bot replies hit the limit, banter pauses for a 30-minute idle cooldown (scheduled alarms are exempt).
6. **Anti-spoofing memory & warm rollover**: Every event is logged to `raw-events.jsonl` with verified `userId` / `isOwner` / `isPeerBot` flags. Idle sessions drain pending distillation and verify a non-empty continuity card before performing a non-destructive soft rollover.

---

## Why Not a Plain Single-Turn QQ Bot?

| Dimension | Plain Single-Turn LLM QQ Bot | `qqbot-peer-fleet` |
| --- | --- | --- |
| **Multi-bot group chat** | Bots talk over each other or loop endlessly | Shared tie-break coordinator + `@` priority + handoff wake + banter circuit breaker (30-min cooldown) |
| **Chat rhythm & lurking** | Replies mechanically to almost every message | Social-v2 state machine: unread watermarks, inbound batching, autonomous wake/sleep, quote attribution, pacing |
| **Memory & anti-spoofing** | Relies on display nicknames; anyone can rename to impersonate the admin | Event-sourced `userId` / `isOwner` / `isPeerBot` tags + 6 deterministic safety gates over triple-layer memory |
| **Long-session cost** | Context grows unbounded; manual reset wipes recent state | Warm rollover drains distillation and checks card completeness before soft-resetting |
| **Ops & hot-switching** | Changing models usually means editing files and restarting | Fleet Console (`:3202`) hot-switches models/fallback chains, rolls back memory snapshots, and manages cron jobs |
| **Runtime dependencies** | Often tied to a heavy desktop host or Python vector stacks | **DSH-free & zero-Python**: any OpenAI-compatible API + built-in `node:sqlite` FTS5 (optional dual-track DSH) |
| **Trial barrier** | Requires real QQ login, OneBot client, and LLM key first | Built-in `npm run demo:local` boots all 3 consoles locally in ~30s with Mock OneBot + Mock DSH |

---

## 30-Second Zero-Risk Local Sandbox

Try all 3 loopback consoles without logging into QQ, installing DSH, or touching existing ports (uses `3200` / `3201` / `3202` with automatic free-port fallback):

```bash
git clone https://github.com/htw907877-alt/qqbot-peer-fleet.git
cd qqbot-peer-fleet
npm install
npm run demo:local
```

The CLI prints the 3 `127.0.0.1` URLs and ephemeral random tokens. Press `Ctrl+C` to stop cleanly and delete temporary directories.

---

## Real Deployment Guide (3 Commands, Zero DSH)

Prerequisites:
- Node.js `>= 22.13` (includes built-in `node:sqlite` FTS5 — **no Python needed**)
- Any OpenAI-compatible API endpoint (DeepSeek / OpenAI / Ollama / vLLM / etc.) — **no DSH required**
- A running OneBot v11 client (NapCat / Lagrange / LLOneBot / SnowLuma) with distinct HTTP/WS ports for dual bots (e.g. `3000`/`3001` and `3002`/`3003`)

```bash
npm install        # 1. Install dependencies (zero Python / zero proprietary SDK)
npm run init       # 2. Interactive wizard (defaults to Direct mode; supports baseUrl & env var API key)
npm run up         # 3. Launch Bot 1 + Bot 2 + Fleet Console in one terminal (Ctrl+C stops all)
```

Optional **DeepSeek Harness (DSH)** dual-track mode:

```bash
npm run setup:dsh                                       # Optional: install DSH presets & bundles (auto-backups)
npm run switch:runtime -- --bot bot1 --engine direct    # Switch between 'direct' and 'dsh' safely
```

Helpful CLI utilities:

| Command | Purpose |
| --- | --- |
| `npm run doctor` | Read-only check (Direct mode skips DSH scan and checks API endpoints + OneBot directly) |
| `npm run token` | Copy Fleet Console token to clipboard (`-- --bot1` / `-- --bot2` for single bot) |
| `npm run sync:snowluma` | Re-sync ports/tokens from SnowLuma (flags duplicate port conflicts) |
| `npm run switch:runtime -- --bot bot1 --engine direct` | Cross-platform safe engine switch with soft rollover handoff |
| `npm run setup:dsh -- --restore` | Optional: restore `~/.dsh/profiles/<profile>` from automatic backup |

<details>
<summary>Advanced: Manual Config Reference</summary>

Local `config.json` and `bots/bot2/config.json` are gitignored. Key fields when copying from `config.example.json`:
- `ownerQQ`: admin account ID
- `allow.private` / `allow.groups`: keep `allowAllWhenEmpty: false` (fail-closed)
- `socialV2.wake.preSleepWaitEnabled`: defaults to `false`
- `socialV2.peer.coordinatorUrl`: must point to the **same** bot on both configs (`http://127.0.0.1:3200`)
- `socialV2.peer.peerApiUrl`: peer bot's console URL (`:3201` on Bot 1, `:3200` on Bot 2)
- `socialV2.peer.secret`: identical random shared secret on both configs
- `memoryV2.active` / `memoryV2.diary`: loopback URLs (`127.0.0.1:11434`) work out of the box; remote HTTPS APIs require `allowRemote: true` and `apiKey`

Individual launch commands remain available: `npm start` (`:3200`), `npm run start:bot2` (`:3201`), `npm run start:fleet` (`:3202`).

</details>

---

## Architecture

```mermaid
flowchart LR
  QQ["QQ / OneBot v11 Client<br/>(NapCat / Lagrange / LLOneBot / SnowLuma)"]
  B1["qqbot-peer-fleet Bot 1<br/>Web Console :3200"]
  B2["qqbot-peer-fleet Bot 2<br/>Web Console :3201"]
  FC["Fleet Console<br/>:3202"]
  LLM["Any OpenAI-Compatible API<br/>(Direct default · zero DSH)"]
  DSH["DeepSeek Harness (optional dual-track)<br/>Restricted Presets + MCP"]
  MEM["Isolated Memory Dirs<br/>bm-data-peer-bot1 / bot2<br/>(node:sqlite FTS5 · zero Python)"]

  QQ <-->|"HTTP / WS (distinct ports)"| B1
  QQ <-->|"HTTP / WS (distinct ports)"| B2
  B1 <-->|"Peer Claim & Handoff<br/>(coordinatorUrl / peerApiUrl)"| B2
  B1 <-->|"Direct"| LLM
  B2 <-->|"Direct"| LLM
  B1 -.->|"Optional dual-track"| DSH
  B2 -.->|"Optional dual-track"| DSH
  B1 --> MEM
  B2 --> MEM
  FC --> B1
  FC --> B2
```

### Key Modules & Highlights

- **DSH-Free Direct Runtime (`src/runtime/direct-runtime.js` + `src/runtime/tool-registry.js`)**: Implements the full 18-method `RuntimeAdapter` contract over any OpenAI-compatible API; zero-IPC in-process `InMemoryTransport` tools; canonicalized frozen `tools[]` & static system prefix for cache stability; dynamic `contextWindow`-scaled hard rollover tokens, automatic 400 vision-rejection strip-and-retry, and dangling `tool_calls` crash recovery.
- **Pure-Node Memory Tools Engine (`src/runtime/native-memory-tools.js` + `src/runtime/memosync-bridge.js`)**: Built-in `node:sqlite` + FTS5 (CJK bigram + short-word tokenizer) delivering all 5 note tools, 6 `edit_note` operations, `expected_checksum` optimistic locking, and atomic writes with zero Python subprocess overhead.
- **Universal OneBot v11 Client (`src/onebot-client.js`)**: Pure `ws` forward WebSocket client — no proprietary SDK required.
- **Dual-Bot Peer Coordination (`src/peer-coordination.js`)**: Explicit `@` priority, shared tie-breaking coordinator, second-after-first wake handoff, banter circuit breaker with 30-minute idle cooldown, and alarm bypass.
- **Social-v2 State Machine (`src/social-v2.js`)**: Unread watermarks (`readThroughSeq`), inbound batching, autonomous wake/sleep control, quote attribution, and natural message pacing.
- **Active Memory v2 (`src/active-memory.js` + `plugins/dsh-memosync/`)**:
  - Event-sourced `raw-events.jsonl` tagged with real `userId` / `isOwner` / `isSelf` / `isPeerBot`;
  - Incremental byte-offset tail reader (`mtime + size + ino`) + 6 deterministic safety gates maintaining `facts.md`, `ephemeral.json`, and `continuity-card.md`;
  - Colloquial synonym recall via `kw:` metadata comments (indexed for search, stripped on prompt injection).
- **Offline Nightly Diary (`src/core/offline-diary.js`) & Warm Session Rollover (`src/core/session-rollover.js`)**: First-person notes decoupled from core memory; drains distillation before soft-resetting idle sessions.
- **Security & Vision (`src/vision-image.js` + `src/safe-fetch.js`)**: Worker-isolated box-filter decoding with pixel/RGBA budgets, DNS and redirect SSRF guards, loopback `Host` / `Origin` / `timingSafeEqual` checks, and private-IP protection for remote Utility LLM calls.
- **Channel-Isolated History Search (`qq_search_history`) & Token Ledger**: Exact single-channel filtering; ledger ships empty with zero bundled data.

---

## Verification & Privacy Gate

GitHub Actions runs automatically on `ubuntu-latest` and `windows-latest`, with `macos-latest` available on demand via `workflow_dispatch`. Locally:

| Command | Purpose |
| --- | --- |
| `npm test` | Preset patch check + full core unit tests and regression suite |
| `npm run test:smoke` | Dual real `bridge.js` + peer coordination + Fleet Console E2E on isolated ports |
| `npm run test:privacy` | Verifies 0 repo hits and catches synthetic leaked secrets/IDs/paths |
| `npm run test:setup` | Verifies `setup-dsh.mjs` idempotency in an isolated `DSH_HOME` |
| `npm run privacy-scan` | Scans worktree for real IDs, host paths, credentials, and denied files |
| `node scripts/test-token-economy.mjs` | Watermark, wake snapshot, and dedupe regressions (46 checks) |

---

## Troubleshooting

- **Console `401`**: paste the exact token from `state/*-token` (no trailing whitespace), or run `npm run token`.
- **OneBot `EADDRINUSE`**: assign separate HTTP/WS ports to Bot 1 and Bot 2 (`3000`/`3001` vs `3002`/`3003`).
- **SnowLuma cannot detect QQ process**: launch `./index.mjs` using system Node v24 rather than an outdated bundled binary.
- **Bot reads messages but stays quiet**: select a demo persona (`bot-alpha` / `bot-beta`) in the Web Console and consider lowering `reasoningEffort` from `high` to `low`.
- **Remote utility LLM rejected**: set `allowRemote: true` and `apiKey` for non-loopback HTTPS endpoints.

---

<details>
<summary>Open-Source Scope (Code Shell Only & Stripped Modules)</summary>

This repository publishes only the clean source code, neutral demo personas, and fail-closed configuration templates. No personal memories, diaries, token ledgers, private role cards, real account/group IDs, private proxy channel names, voice/TTS assets, or phone ADB scripts are included.

Removed relative to the private full build:
- All voice / TTS / ASR / Colab modules;
- All phone ADB control scripts;
- All personal memories, diaries, ledgers, and private personas.

</details>

## License

[MIT](./LICENSE)
