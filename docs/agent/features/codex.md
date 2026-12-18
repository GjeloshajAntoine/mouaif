# OpenAI Codex implementation

## Overview

The `codex` provider connects a ChatGPT account through OpenAI's official Sign in with ChatGPT flow and the public Responses API, without a local Codex CLI. It is not an OpenAI Chat Completions provider and must not use the retired device/private-backend flow. Legacy credentials remain stored but unusable until official reauthentication or validated import.

## Usage

Run the isolated backend and mobile UI regressions:

```bash
node scripts/test-codex-provider.js
node scripts/test-chatgpt-credentials.js
node scripts/test-chatgpt-inference.js
node scripts/test-codex-ui.mjs
node scripts/test-provider-choices.mjs
npm run test:credentials
npm run build:web
```

These checks use mock upstream responses and local routing/browser checks. They do not prove real ChatGPT authorization, plan consent, model eligibility, remote-host acceptance, or inference.

## Implementation responsibilities

- `src/oauth-codex.js` implements first-time dynamic registration with `client_id=dynamic_agent_client`, `agent_name_hint=mouaif`, and the host's persistent `ext_agent_host_id`. It saves the issued client ID returned by registration and reuses it for that account/host on later authorization attempts. It never treats `dynamic_agent_client` as the issued ID.
- Each authorization attempt starts a temporary listener bound only to `127.0.0.1` on an ephemeral port with path `/auth/callback`, before opening `https://auth.openai.com/api/accounts/authorize`. Fresh `state`, OIDC `nonce`, and PKCE values are bound to the attempt; the exact redirect URI is reused in the code exchange. Only the port may vary between attempts. The listener closes after callback, timeout, or cancellation. Existing OpenRouter `/api/auth` and `/oauth/callback` routes remain separate.
- The code exchange uses `https://auth.openai.com/api/accounts/oauth/token`, the issued client ID, PKCE verifier, same redirect URI, and `resource=https://api.openai.com/v1`, without a client secret. Callback state/errors and any returned client ID are validated. ID tokens are verified against OpenAI JWKS for RS256 signature, issuer, audience, expiry/not-before, and nonce; returning identities must match the selected subject and client.
- Initial sign-in requests `openid profile email offline_access resource.invoke chatgpt.tokens.use.direct`. Plan eligibility is derived only from the exact granted scope `chatgpt.tokens.use.direct`; no duplicate persisted flag is trusted. A validated identity without that grant is retained but cannot list models or run inference. Explicit plan enable repeats OAuth with complete scopes; ordinary sign-in does not force consent every time.
- `src/chatgptCredentials.js` owns the canonical `{version:2, clientId, hostId, account, accountId, accessToken, refreshToken, expiresAt, scope, idToken?, email?}` parser and non-secret registration metadata. Rows without `version:2` and signed-out rows are rejected for official refresh/catalog/inference. Account labels include subject and issued client ID to keep registrations distinct.
- `src/auth.js` provides explicit-null compare-and-swap and immediate transactions. Credential, account index, and optional registration metadata commit together through the synchronous `beforeCommit` hook. Other providers retain their existing token behavior.
- `src/server-handlers-auth.js` exposes `GET /api/auth/codex/runtime`, local sign-in start/status/cancel, remote sign-in completion (`POST /api/auth/sign-in/codex/complete`), account status, confirmed export/import, and confirmed revocation. A remote deployment starts the flow with `remote: true`: the server reserves an ephemeral loopback port for the redirect URI only (no listener), and the user pastes the callback URL back. `completeAuthorizationFromUrl` parses that URL with `callbackQueryFromUrl` (http(s), `/auth/callback` path or query only), rejects duplicates, validates `state` like the listener, and refuses a non-remote flow so a local attempt stays listener-owned. Generic Codex device/callback routes return `410 EDEVICE_RETIRED`. All transfer routes use existing app authentication and same-origin checks, no-store responses, and bounded JSON bodies. A loopback socket is not enough to be local: a non-loopback `Host` or standard forwarding headers (a same-host reverse proxy) also classify the request as remote, so the credential routes cannot skip authentication without `--public-origin`.
- Transfer export requires `EXPORT CHATGPT CREDENTIALS`; import requires `IMPORT CHATGPT CREDENTIALS`. Files use scrypt (N=32768, r=8, p=1) and AES-256-GCM with a user passphrase. Route-facing KDF work is asynchronous and limited to two concurrent operations. Import enforces 128 KiB request and 64 KiB ciphertext ceilings, replaces the source host ID with the destination's, and permits replacement only for an exact account label with matching subject and issued client ID.
- Refresh uses a separate small SQLite database per account as a cross-process mutex, then re-reads and compare-and-swaps the latest credential. It returns the complete v2 record with `persisted: true`, so the generic AI refresh path does not write a second partial blob. Terminal refresh errors clear tokens but retain registration metadata; temporary failures preserve credentials.
- Revocation uses the discovered endpoint with refresh-token hint and issued client ID, bounded backoff, and explicit unconfirmed-remote sign-out reporting. Local tokens are cleared while non-secret registration metadata remains.
- `src/ai-codex.js`, `src/ai-endpoints.js`, and `src/modelList.js` use only `GET https://api.openai.com/v1/models` and `POST https://api.openai.com/v1/responses` with bearer authorization. Saved private base URLs and unofficial headers are ignored. The catalog filters `visibility == "list"`, uses `display_name`/`slug`, preserves server order, and keys cache entries by account, client, and access token.
- Responses requests use `store: false` and `stream: true`. Native public Responses instruction/input/tool/reasoning/prompt-cache fields are retained. Structured provider errors preserve code, parameter, status, and request ID where available. `src/ai-stream.js` creates a per-turn parser and calls its finish hook after EOF, so ChatGPT succeeds only on `response.completed`; other providers keep their previous EOF behavior.
- The plan-window balance chip is read by `src/providerCredit.js` from `GET https://chatgpt.com/backend-api/wham/usage` with the preserved **legacy** device-flow row only (`src/chatgptCredentials.js`: `legacySessionOf` / `refreshLegacySession`), never with the official v2 token (the route rejects it with `401 no_matching_rule`). The origin is fixed at `chatgpt.com` and ignores the connection's saved `baseUrl` (the official connection stores `api.openai.com/v1`, which 404s that path). The legacy row is renewed under the account lock with its own refresh token and the legacy client id, written back through compare-and-swap, and stays legacy (no v2 fields are added); a failed renewal or a concurrent row change never overwrites it. Without a legacy session the route answers `{ supported: false }` and makes no request — no percentage is guessed and no link chip stands in for a number. `rememberCodexSession` (the 5h header sampler) stays removed.
- `frontend/src/api.js`, `frontend/src/providerChoices.js`, and `frontend/src/components/SettingsProviders.jsx` extend the existing provider editor with official sign-in, flowId polling, account status, explicit plan enable, and protected transfer. Missing account metadata fails closed. Consent-declined and signed-out accounts are not presented as inference-ready. Passphrases and transfer contents are cleared in `finally` blocks and never placed in URLs or logs.

## Credential and backup boundaries

Official access tokens are documented as one-hour credentials; refresh tokens last 30 days and are replaced on each successful refresh. The database and `credentials.key` must be backed up together with relevant sidecars; a DB-only backup cannot be decrypted. Protected transfer files are not full backups and do not remove the need to protect old plaintext copies, WAL frames, or legacy credentials. See [Credential storage](../../features/credential-storage.md).

## Verification limits

Real ChatGPT authorization and inference must be verified with a user's eligible account. In particular, validate dynamic registration and issued-client reuse, loopback matching, OIDC and plan-scope checks, rotating refresh, legacy rejection, remote host-ID replacement and upstream acceptance, authenticated transfer protections, public request/tool compatibility, terminal stream handling, and the absence of private endpoint/header/quota calls. Docker/mobile runtime verification was not run because of host disk and Buildx access limits; no production restart was performed.
