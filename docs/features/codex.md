# OpenAI Codex

## Overview

Use Codex through your ChatGPT plan, without an OpenAI API key or a local Codex CLI. The **OpenAI Codex** provider uses ChatGPT device authorization and the Codex Responses API, including streamed text, reasoning, images as input, and mouaif tool calls.

## Usage

Tap the **Codex** button in the chat header to see your plan, usage, remaining percentages, reset countdowns and local reset times. The header shows the share **used** in each main window, for example `Codex Plus 5h 62% · 7d 28%`. Durations come from ChatGPT when available; the older format defaults to 5 hours and 7 days. Additional quotas, code review and credits appear separately when reported. Credits are not a dollar balance.

If the account reports only a weekly quota, **5h —** means that Codex did not supply a five-hour percentage. The app can fill it in from an explicit 300-minute usage header on a recent chat response. This sample is scoped to the current credential, workspace and server and expires after five minutes or at reset, whichever comes first. Weekly usage is never converted into a five-hour estimate.

Usage refreshes after a turn finishes in the open chat. Tap **Refresh** to check again, including after a reset. **Near limit** starts at 90% used, and **Limit reached** indicates 100% usage or a restriction reported by ChatGPT. These warnings do not block requests.

1. Enable **Device code authorization** in ChatGPT **Settings → Security**, if your account requires it. A ChatGPT account with Codex access is required; workspace policy may restrict device sign-in.
2. Open mouaif **Settings → Providers → + Add provider** and choose **ChatGPT (Codex)**.
3. Tap **Sign in with ChatGPT code**, copy the displayed code, and open the ChatGPT sign-in link. Only approve a code you requested yourself.
4. Return to mouaif. The provider is added as soon as you approve. When editing an existing connection, tap **Save**.
5. Choose a model from the provider's live catalog in a chat, or configure a project model referencing the `codex` provider.

Device sign-in works from a phone, LAN connection, or reverse proxy: it does not redirect to localhost. Codes expire after 15 minutes. Cancel stops the pending sign-in; leaving the provider editor cancels it too.

If ChatGPT approves the code but mouaif has lost the sign-in session (for example, after a server restart), the editor shows **The sign-in session was lost. Start sign-in again.** instead of staying pending. Start a new attempt and approve the new code. An expired mouaif app login is also reported; temporary network errors, rate limits, and server errors are retried until the code expires.

### Model picker

The model list comes from the Codex catalog endpoint, which answers according to the client version the request advertises — it lists the models that release knows about, rather than the ones your account may use. A version that is too old returns no usable rows, or fewer than the account can reach, so mouaif asks for the newer of its own version and a floor it keeps current (`0.200.0` today). If the catalog still comes back empty the picker reports a model-list failure (`Codex returned no available models for client_version …`) rather than an empty list, which is what a stale version used to look like.

A model typed by hand into a project still works even when the picker is empty, because chat does not read the catalog. Chattable models the catalog marks hidden are not offered.

For API-key access to OpenAI models, use **OpenAI compatible** instead. Codex is OAuth-only. ChatGPT plan limits and model availability are controlled by OpenAI. The generic maximum-output-token setting is not forwarded because the Codex endpoint does not support that field.

## Behavior

- Access and refresh tokens stay in the app SQLite credential table, not the settings JSON returned to clients. Chat, model discovery and plan usage share workspace-aware authentication. Expiring tokens refresh automatically. On HTTP 401, a request can retry once with a replacement token, never after streaming begins. A pending refresh cannot overwrite a new sign-in or restore a signed-out account. See [Credential storage](./credential-storage.md).
- While waiting for device approval, HTTP 408, 429 and server failures back off within the code lifetime. A failed token exchange requires a new sign-in.
- The live catalog excludes hidden models and preserves context windows and reasoning levels when provided. It is read from the Codex catalog endpoint, which selects the model set by the `client_version` the caller advertises, so a pinned version goes stale: releases below roughly `0.150` are answered with the hidden `codex-auto-review` row alone, and `0.150` already omits the newest models the account can chat with. mouaif therefore requests the newer of its own version and a floor that is kept current, and an empty answer is reported as an upstream error instead of "no models".
- Tool calls use mouaif's normal authorization and multi-turn behavior. Cached input tokens are reported separately.
- The plan-window figure is informational and read-only: it never blocks a turn, and a failure to read it hides the chip rather than failing the chat. The percentage is the *used* share, so a growing number means a filling window.
- The ChatGPT backend is distinct from the public OpenAI API; endpoint and sign-in behavior may change upstream. Real-account sign-in and model access depend on your plan and workspace policy.

## Sign-in diagnostics

The server writes a bounded snapshot of the most recent sign-in activity to `<mouaif app home>/codex-sign-in.json` (normally `~/.mouaif/codex-sign-in.json`, or under `MOUAIF_HOME` when overridden). It is overwritten at each stage and created with owner-only permissions. Diagnostic write failures do not interrupt sign-in.

The snapshot contains only the timestamp, local flow ID, status, stage, poll count, HTTP status when available, and a fixed error category or network-failure flag. It never records device codes, upstream device IDs, authorization codes, PKCE verifiers, tokens, account details, headers, upstream response bodies, or raw error messages.

Use it during a fresh attempt to distinguish waiting for approval (`poll_approval_response`, HTTP 403/404), token exchange, account validation, database storage (`store_credentials`), and completion. In-progress requests show their stage before the response arrives. A snapshot survives restart, but the pending sign-in session itself does not; another attempt overwrites the snapshot.

## REST endpoints

`GET /api/ai/provider-credit?provider=<connection-id>` reads `GET https://chatgpt.com/backend-api/wham/usage` for the selected workspace. A successful Codex result includes `label`, `value` and `subscription` (`plan`, `windows`, `limited`, `credits`). Each window includes `group`, `label`, `used` (percent) and `resetAt` (Unix milliseconds or null). A missing primary window hides the indicator.

These endpoints expose only the public flow status, never access/refresh tokens or the private device authorization ID:

- `POST /api/auth/device/codex` starts sign-in and returns `{ id, status, userCode, verificationUri, expiresAt, account, error }`.
- `GET /api/auth/device/codex?id=<id>` returns the same shape. Status is `pending`, `ok`, `expired`, `cancelled`, or `error`.
- `DELETE /api/auth/device/codex?id=<id>` cancels a flow and returns `{ ok }`.

Account listing and local sign-out use the existing `/api/auth/accounts` endpoints. Local sign-out clears the app DB credential; it does not revoke authorization at OpenAI. Live model discovery uses the existing `/api/ai/models/live?provider=codex` endpoint.
