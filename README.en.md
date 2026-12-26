# qqbot-peer-fleet

A slim, open-source **dual-bot social & active-memory shell** built for standard **OneBot v11** (compatible with **NapCat / Lagrange / LLOneBot / SnowLuma**) and DeepSeek Harness (DSH).

> **Code Shell Only — Zero Personal Data**: This repository publishes only the clean source code, neutral demo personas, and fail-closed configuration templates. No personal memories, diaries, token ledgers, private role cards, real account/group IDs, voice/TTS assets, or phone ADB scripts are included.

## Architecture

```mermaid
flowchart LR
  QQ["QQ / OneBot v11 Client<br/>(NapCat / Lagrange / LLOneBot / SnowLuma)"]
  B1["qqbot-peer-fleet Bot 1<br/>Web Console :3200"]
  B2["qqbot-peer-fleet Bot 2<br/>Web Console :3201"]
  FC["Fleet Console<br/>:3202"]
  DSH["DeepSeek Harness (DSH)<br/>Restricted Presets + MCP"]
  MEM["Isolated Memory Dirs<br/>bm-data-peer-bot1 / bot2"]

  QQ <-->|"HTTP / WS (distinct ports)"| B1
  QQ <-->|"HTTP / WS (distinct ports)"| B2
  B1 <-->|"Peer Claim & Events<br/>(coordinatorUrl / peerApiUrl)"| B2
  B1 <--> DSH
  B2 <--> DSH
  B1 --> MEM
  B2 --> MEM
  FC --> B1
  FC --> B2
```

## Highlights

- **Universal OneBot v11 Client (`src/onebot-client.js`)**: Pure `ws` forward WebSocket client with auto-reconnect, echo RPC, `getImage`, and `fetchFaceEntity` — no proprietary SDK required.
- **Dual-Bot Peer Coordination (`src/peer-coordination.js`)**: Explicit `@` priority, shared tie-breaking coordinator, second-after-first wake handoff, banter circuit breaker with 30-minute idle cooldown, and alarm bypass.
- **Social-v2 State Machine (`src/social-v2.js`)**: Unread watermarks (`readThroughSeq`), inbound batching, autonomous wake/sleep control, quote attribution, and natural message pacing.
- **Active Memory v2 (`src/active-memory.js` + `plugins/dsh-memosync/`)**:
  - Event-sourced `raw-events.jsonl` tagged with real `userId` / `isOwner` / `isSelf` / `isPeerBot`;
  - Incremental byte-offset tail reader (`mtime + size + ino`) + 6 deterministic safety gates maintaining `facts.md`, `ephemeral.json`, and `continuity-card.md`;
  - Colloquial synonym recall via `kw:` metadata comments (indexed for search, stripped on prompt injection).
- **Offline Nightly Diary (`src/core/offline-diary.js`)** & **Warm Session Rollover (`src/core/session-rollover.js`)**.
- **Tiered Box-Filter Vision (`src/vision-image.js`)**, **Channel-Isolated History Search (`qq_search_history`)**, **Web Console (`:3200` / `:3201`) + Fleet Console (`:3202`)**, and **Token Ledger** (empty shell, zero bundled data).

## 5-Minute Zero-Risk Local Sandbox

Try all 3 consoles locally using Mock OneBot + Mock DSH without logging into QQ or touching existing ports:

```bash
npm install
npm run demo:local
```

The CLI prints the 3 loopback URLs and ephemeral random console tokens. Press `Ctrl+C` to shut down and clean up temporary directories.

## Real Deployment Guide (4 Commands)

Prerequisites: Node.js `>= 22.13`, a running OneBot v11 client (NapCat / Lagrange / LLOneBot / SnowLuma) with distinct HTTP/WS ports for dual bots (e.g. `3000`/`3001` and `3002`/`3003`), and DeepSeek Harness (DSH).

```bash
npm install        # 1. Install dependencies
npm run init       # 2. Interactive wizard (auto-detects DSH models & SnowLuma, generates peer secret)
npm run setup:dsh  # 3. Install DSH presets & bundles (auto-backups; supports --restore)
npm run up         # 4. Launch Bot 1 + Bot 2 + Fleet Console in one terminal (Ctrl+C stops all)
```

Helpful CLI utilities:

| Command | Purpose |
| --- | --- |
| `npm run doctor` | Read-only 6-layer check (Node, config symmetry, port conflicts, OneBot, DSH, models, utility LLM) |
| `npm run token` | Copy Fleet Console token to clipboard (`-- --bot1` / `-- --bot2` for single bot) |
| `npm run sync:snowluma` | Re-sync ports/tokens from SnowLuma (flags duplicate port conflicts) |
| `npm run setup:dsh -- --restore` | Restore `~/.dsh/profiles/<profile>` from the automatic backup |

<details>
<summary>Advanced: Manual Config Reference</summary>

Local `config.json` and `bots/bot2/config.json` are gitignored. Key fields when copying from `config.example.json`:
- `ownerQQ`: admin account ID
- `allow.private` / `allow.groups`: keep `allowAllWhenEmpty: false` (fail-closed)
- `socialV2.wake.preSleepWaitEnabled`: defaults to `false`
- `socialV2.peer.coordinatorUrl`: must point to the **same** bot on both configs (`http://127.0.0.1:3200`)
- `socialV2.peer.peerApiUrl`: peer bot's console URL (`:3201` on Bot 1, `:3200` on Bot 2)
- `socialV2.peer.secret`: identical random shared secret on both configs
- `memoryV2.active` / `memoryV2.diary`: loopback URLs work out of the box; remote HTTPS APIs require `allowRemote: true` and `apiKey`

Individual launch commands remain available: `npm start` (`:3200`), `npm run start:bot2` (`:3201`), `npm run start:fleet` (`:3202`).

</details>

## Verification & Privacy Gate

| Command | Purpose |
| --- | --- |
| `npm test` | Preset check + core unit tests + sleep timer regression |
| `npm run test:smoke` | Dual real `bridge.js` + peer coordination + Fleet Console E2E on isolated ports |
| `npm run test:privacy` | Verifies 0 repo hits and catches synthetic leaked secrets/IDs/paths |
| `npm run test:setup` | Verifies `setup-dsh.mjs` idempotency in an isolated `DSH_HOME` |
| `npm run privacy-scan` | Scans worktree for real IDs, host paths, credentials, and denied files |
| `node scripts/test-token-economy.mjs` | Watermark, wake snapshot, and dedupe regressions (46 checks) |

## Troubleshooting

- **Console `401`**: paste the exact token from `state/console-token`, `bots/bot2/state/console-token`, or `state/fleet-console-token`.
- **OneBot `EADDRINUSE`**: assign separate HTTP/WS ports to Bot 1 and Bot 2 (`3000`/`3001` vs `3002`/`3003`).
- **SnowLuma cannot detect QQ process**: launch `./index.mjs` using system Node v24 rather than an outdated bundled binary.
- **Bot reads messages but stays quiet**: select a demo persona (`bot-alpha` / `bot-beta`) in the Web Console and consider lowering `reasoningEffort` from `high` to `low`.
- **Remote utility LLM rejected**: set `allowRemote: true` and `apiKey` for non-loopback HTTPS endpoints.

## License

MIT
