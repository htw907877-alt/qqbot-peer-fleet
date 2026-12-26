# Contributing to qqbot-peer-fleet

Thanks for contributing to **qqbot-peer-fleet**. Please keep the repository clean, portable, and free of personal data.

## Workflow

1. Fork the repository and create a feature branch from `main`.
2. Make focused changes. If you edit anything under `dsh/agent-presets/`, regenerate the portable patch templates:
   ```bash
   npm run build:presets
   ```
   Do **not** commit machine-resolved paths inside `plugins/qq-agent-presets/presets/`.
3. Run the verification suite before opening a pull request:
   ```bash
   npm run check:presets
   npm run privacy-scan
   npm test
   npm run test:smoke
   node scripts/test-token-economy.mjs
   ```

## Data Hygiene Rules

- Never commit real QQ numbers, group IDs, host usernames, absolute local paths, API keys, tokens, memories, diaries, or logs.
- Use synthetic placeholder IDs (such as `100000001`, `100000002`, `200000001`) in tests and docs.
- `npm run privacy-scan` must exit `0` with `0` findings.
