# Devlog — pi-mono

开发日志。记录每一次对 pi-mono 的改动，保持工程可追溯性。

Format: each entry = date + summary + files + what/why/impact.
Sorted newest-first. Complemented by git conventional commits.

---

## [2026-07-05] — Fix Feishu WS message parsing: flat vs nested event structure

- **Files**: `packages/mom/src/providers/feishu/index.ts` (modified)
- **What**: (1) Fixed `handleWSMessage()` which was reading the WS event data through the wrong structure — EventDispatcher callback receives a **flat** `{ schema, message, sender }` structure but code expected nested HTTP-callback `{ header: { event: { message, sender } } }` format. (2) Fixed all API call parameter structures — SDK v1 uses `params` for query string, `data` for request body; `receive_id`/`msg_type`/`content` were incorrectly placed in `params` instead of `data`.
- **Why**: The WS structure mismatch caused all incoming messages to be silently ignored (senderId always `undefined`). The API params/data mismatch caused all outbound messages to fail with `99992402 field validation failed`.
- **Impact**: Feishu bot now correctly receives messages via WebSocket AND can send responses via REST API.

## [2026-07-04 20:00] — Complete Feishu provider: rich text, image upload, WS reconnect

- **Files**:
  - `packages/mom/src/providers/feishu/format.ts` (rewritten) — Full markdown→Feishu rich text parser (bold, italic, code, code blocks, links)
  - `packages/mom/src/providers/feishu/index.ts` (rewritten) — Rich text (post) messages, image upload via `im.image.create`, WebSocket exponential-backoff reconnect
  - `packages/mom/src/providers/slack/index.ts` (fixed) — `Attachment`→`ChatAttachment` type alignment
  - `packages/mom/src/providers/types.ts` (extended) — `toChatAttachment()` converter, `ChatAttachment` with `name` field
- **What**: Three major completions to the Feishu provider: (1) replaced plain text with full rich text `post` format including code block detection, (2) added image upload path using Feishu's image API, (3) added WebSocket reconnection with exponential backoff (5s→60s). Also fixed Attachment type mismatch across both providers.
- **Why**: The user wanted all three gaps closed before deploying on Linux/WSL.
- **Impact**: Feishu messages now render with formatting; image files are sent as native Feishu images; WebSocket disconnects auto-recover without restarting mom.

## [2026-07-04 15:00] — Unified Chat Provider abstraction (Slack + Feishu)

- **Files**:
  - `packages/mom/src/providers/types.ts` (new) — ChatProvider/ChatContext/ChatEvent interfaces
  - `packages/mom/src/providers/slack/format.ts` (new) — Slack formatting constants
  - `packages/mom/src/providers/slack/index.ts` (new) — SlackChatProvider (extracted from slack.ts)
  - `packages/mom/src/providers/feishu/format.ts` (new) — Feishu formatting constants
  - `packages/mom/src/providers/feishu/index.ts` (new) — FeishuChatProvider (WebSocket + REST API)
  - `packages/mom/src/slack.ts` (deleted) — replaced by providers/slack/
  - `packages/mom/src/agent.ts` (modified) — SlackContext→ChatContext, provider-aware system prompt
  - `packages/mom/src/main.ts` (modified) — provider factory, `--provider=slack|feishu` CLI arg
  - `packages/mom/src/events.ts` (modified) — ChatProvider instead of SlackBot
  - `packages/mom/src/tools/write.ts` (modified) — renamed `path` param to `filePath`, uses `dirname()`
  - `packages/mom/package.json` (modified) — added `@larksuiteoapi/node-sdk`
- **What**: Extracted all Slack-specific code into `providers/slack/`, defined unified interfaces in `providers/types.ts`, and added a Feishu provider stub. The rest of the system (agent.ts, main.ts, events.ts) now only depends on `ChatProvider`/`ChatContext`/`ChatEvent` types instead of concrete Slack types.
- **Why**: The user wants Feishu (飞书) support alongside Slack, modeled after the LLM provider pattern (`getModel("anthropic", ...)` / `getModel("feishu", ...)`). The deep abstraction ensures system prompt, message formatting, and platform limits are all provider-aware.
- **Impact**: Slack flow is preserved (`--provider=slack` default). Feishu flow is ready (`--provider=feishu` + env vars). Adding a new platform (Teams, Discord, etc.) now requires only implementing `ChatProvider` in a new directory.

## [2026-07-04 13:10] — Cross-platform path separator fixes (Windows dev → WSL runtime)

- **Files**: `packages/mom/src/agent.ts` (modified), `packages/mom/src/store.ts` (modified)
- **What**:
  1. `agent.ts:415`: Changed hardcoded `/${channelId}` to use `path.sep + channelId` so `workspacePath` derivation works on Windows (where `path.join()` produces backslashes)
  2. `store.ts:216`: Replaced fragile `localPath.substring(0, localPath.lastIndexOf("/"))` with `path.dirname(filePath)` — clearer, correct on all platforms
  3. Added `sep` import to agent.ts, `dirname` import to store.ts
- **Why**: The user develops on Windows but runs under WSL. The hardcoded `/` in agent.ts:415 was a no-op on Windows host mode (`E:\data\C123`.replace(`/C123`, "")` matches nothing), causing `workspacePath` to point to the channel dir instead of the workspace root. The store.ts issue was functional but fragile.
- **Impact**: mom now works correctly in `--sandbox=host` mode on Windows. Docker mode (primary WSL use case) was already correct since it always uses `/workspace`. All other platform boundaries (shell selection, process killing, build scripts) were already properly guarded.

## [2026-07-04] — Initialize devlog system

- **Files**: `DEVLOG.md` (new)
- **What**: Created DEVLOG.md at project root to serve as the development journal for pi-mono. Established entry format (date, files, what, why, impact). Set up memory so Claude always writes devlog entries on changes.
- **Why**: The user requested a traceable development log for engineering consistency. Git alone doesn't capture intent/context for each change.
- **Impact**: All future changes to pi-mono will be logged here, making the project's evolution fully traceable.