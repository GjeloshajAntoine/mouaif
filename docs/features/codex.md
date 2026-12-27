# OpenAI Codex

## Overview

The **ChatGPT (Codex)** connection uses [OpenAI's official Sign in with ChatGPT flow](https://developers.openai.com/siwc/token-sharing-open-source) and the public OpenAI Responses API with the user's ChatGPT plan. It does not require a local Codex CLI or a separately billed OpenAI API key. API billing and ChatGPT plan usage are separate and mouaif never switches between them automatically.

This replaces the old device-authorization and `chatgpt.com/backend-api` integration. Legacy credentials are preserved but are not valid for the official flow. Claude subscription OAuth and GitHub Copilot remain disabled.

## Local sign-in

1. Open **Settings → Providers → + Add provider**, choose **ChatGPT**, and start **Sign in with ChatGPT**.
2. For a first-time registration, mouaif uses `client_id=dynamic_agent_client`, `agent_name_hint=mouaif`, and a stable host identifier sent as `ext_agent_host_id`. The identifier is a persistent `urn:uuid` value created before the first sign-in. `dynamic_agent_client` is only the registration entrypoint, not the client ID saved for token exchange.
3. Before opening the browser, mouaif starts a temporary callback listener bound only to `127.0.0.1`, on an ephemeral port, with path `/auth/callback`. It creates fresh `state`, OIDC `nonce`, and PKCE values and retains the exact callback URI. The listener closes after callback, timeout, or cancellation.
4. The browser opens `https://auth.openai.com/api/accounts/authorize` with PKCE S256, `resource=https://api.openai.com/v1`, and the scopes `openid profile email offline_access resource.invoke chatgpt.tokens.use.direct`. Returning sign-in reuses the issued client ID and retained account hints instead of registering again.
5. The callback's state, parameters, and issued client ID are validated. The code is exchanged at `https://auth.openai.com/api/accounts/oauth/token` using the issued client ID, PKCE verifier, the same redirect URI, and resource. No client secret is required.
6. mouaif verifies the ID token's RS256 signature against OpenAI's JWKS, then checks issuer, audience, expiry/not-before, and the attempt's nonce. The validated subject identifies the account. Returning sign-in must match both the selected subject and issued client ID before replacing credentials.

Only the loopback port may vary between attempts. The scheme, host, and path remain `http://127.0.0.1` and `/auth/callback`; `localhost` and the generic `/oauth/callback` route are not substitutes. OpenRouter's existing routes are unchanged.

Local sign-in is offered when the server request is loopback, no non-loopback public origin is configured, the request is not a same-host reverse proxy (a non-loopback `Host`, or standard forwarding headers), and the browser itself is on a loopback hostname. Otherwise mouaif uses the remote sign-in path below: the browser signs in on its own device and the callback URL is pasted back to the server.

### Remote sign-in (a public deployment)

OpenAI requires the callback on `127.0.0.1` of the machine running the browser, so a remote deployment cannot receive it. The browser therefore opens the same official authorization URL with an ephemeral loopback redirect URI reserved on the server, and after signing in the user copies the page address the browser ended on — a `http://127.0.0.1:<port>/auth/callback?code=…&state=…` URL — and pastes it into the form. `POST /api/auth/sign-in/codex/complete` accepts only `flowId` and that URL, rejects any other host, path or scheme, validates `state` exactly as the local listener does, and exchanges the code with the redirect URI reserved for the attempt. Only a flow started in remote mode accepts a paste; a local flow completes through its own listener. The pasted URL contains a one-time authorization code and is only sent to this server.

Paste the complete URL, including the exact port reserved for the attempt. A mismatched address can be corrected before submission to OpenAI. Once a callback is claimed, concurrent submissions cannot exchange the code again.

A reload restores the paste form using only the flow ID and expiry in tab storage. The authorization link is not saved. If the original sign-in tab is gone, cancel and start again for a new link.

### Plan consent

Plan inference requires the exact granted scope `chatgpt.tokens.use.direct`. A valid ID token alone is not plan consent. Only an omitted OAuth scope inherits the requested scopes at sign-in or the previous grant on refresh. Empty, malformed or oversized scope strings disable plan usage. If consent is declined, mouaif retains the validated sign-in but marks plan usage disabled; the account cannot list models or run inference. **Enable ChatGPT plan usage** repeats OAuth for that account with the complete scopes. Ordinary sign-in does not force consent every time. **Use a separate API key** opens the distinct OpenAI API-key provider without changing this connection or its billing.

## Remote VM: protected export and import

A browser's loopback address on a remote deployment refers to the browser user's machine, not the VM running mouaif. The remote UI therefore offers protected credential transfer instead of pretending the browser can reach the VM's listener.

OpenAI's documented remote-VM procedure is to complete OAuth locally with the same tool, account, and workspace, then transfer the protected credential record over a secure channel. mouaif implements that procedure as follows:

1. On the local installation, choose the official account, enter a passphrase of 12–256 characters, and confirm **Export protected file**.
2. `POST /api/auth/codex/export` requires the normal app session and same-origin protections plus confirmation text `EXPORT CHATGPT CREDENTIALS`. It returns a structured `.mouaif-chatgpt` file encrypted with scrypt (N=32768, r=8, p=1) and AES-256-GCM. The passphrase is not included. Transfer KDF work runs asynchronously with bounded concurrency.
3. Copy the file to the remote VM over a secure channel such as SSH. Do not post it to a chat, log, issue tracker, or untrusted storage.
4. On the remote VM, choose the file, enter its passphrase, and confirm **Import protected file**. `POST /api/auth/codex/import` requires confirmation text `IMPORT CHATGPT CREDENTIALS`, enforces a 128 KiB request ceiling and 64 KiB ciphertext ceiling, and authenticates the envelope before parsing it.
5. Import always replaces the source host ID with the destination's persistent host ID. A new account may be imported without replacing an existing one. Replacing an existing registration requires selecting its exact account label and matching both validated subject and issued client ID. Legacy rows and different registrations are never overwritten.

If the saved account is unavailable, the editor leaves **Account** blank rather than switching to another ready account. Select the matching registration before replacing credentials, even if it is signed out or plan usage is disabled. Choose **No account selected (import as new)** only for a new registration. To switch an existing connection, select a ready account and tap **Save**.

If the editor reports that it imported the account but could not refresh the account list, reload the page. The credentials are already saved; do not import the file again.

The transfer is a credential-migration mechanism, not a general mouaif backup. It does not include projects, API keys, MCP secrets, or `credentials.key`, and it does not revoke or erase the source credential.

## Models and public Responses inference

For a valid version-2 credential with the plan grant, mouaif uses only:

- `GET https://api.openai.com/v1/models` with `Authorization: Bearer <access token>`. It reads the `models` array, offers rows with `visibility: "list"`, displays `display_name`, uses `slug` as the model ID, and preserves server ordering. Cache identity includes account, issued client, and access token.
- `POST https://api.openai.com/v1/responses` with the same bearer token, `store: false`, and `stream: true`.

Saved private base URLs cannot redirect these credentials. Requests do not include `ChatGPT-Account-Id`, Codex `client_version`, `originator`, or private-backend headers. The system text is sent as the first `developer` message of `input`, not as `instructions`, so it can be cached (see [Prompt caching](./prompt-caching.md#chatgpt-plan-models)). Native public Responses fields for input, tools, reasoning, prompt-cache routing and prompt-cache diagnostics are used; Chat-Completions-only sampling/output fields are not added. Structured `subscription_sharing_*` errors preserve the provider code, parameter, HTTP status, and request ID where available. Unsupported capabilities are not retried with the same body (a refused cache comparison is resent once without it), and usage-limit errors link to [ChatGPT Settings → Usage](https://chatgpt.com/settings/usage).

HTTP errors before streaming use the same structured ChatGPT error handling as stream events. A plan-limit response is not retried as a transient HTTP 429 by subagents. The transcript receives the diagnostic fields, not the full HTTP body.

A stream succeeds only after `response.completed`. `response.failed`, `response.incomplete`, explicit errors, and EOF before completion are failures. Tool calls continue through mouaif's existing multi-turn loop and return as `function_call_output` on the next public Responses request.

The official token has no supported public quota or balance endpoint: the public API sends no rate-limit headers, and `chatgpt.com/backend-api/wham/usage` rejects it (`401 no_matching_rule`). The chat head still shows the ChatGPT plan's used share of its rate-limit windows (`Codex Pro 7d 85%`, `Codex Plus 5h 62% · 7d 28%`), read from that route with a **preserved legacy device-flow session** on the same host. The legacy session is renewed transparently with its own refresh token when it expires, and the row stays legacy — official inference never uses it. Without a legacy session the chip is hidden: nothing is guessed and no link chip stands in for a number. Public Responses token usage may be displayed, but it is not a plan-percentage reading or a separately billed API dollar cost.

## Credential versioning, refresh, and sign-out

Official credentials are stored in mouaif's encrypted credential table as:

```json
{
  "version": 2,
  "clientId": "<issued client ID>",
  "hostId": "<stable host ID>",
  "account": "<distinct account label>",
  "accountId": "<validated subject>",
  "accessToken": "<access token>",
  "refreshToken": "<refresh token or null>",
  "expiresAt": 0,
  "scope": "<granted scopes>",
  "idToken": "<optional retained ID token>",
  "email": "<optional validated email>"
}
```

Rows without `version: 2` are legacy: preserve them, do not refresh or send them, and require official reauthentication or a validated protected import. Signed-out v2 rows retain only non-secret registration metadata and also require reauthentication. Account labels include the subject and issued client ID so equal email addresses do not merge registrations.

Access tokens are documented as valid for one hour and refresh tokens for 30 days. Each successful refresh returns a replacement refresh token. Refresh is serialized across processes with a SQLite account lock and compare-and-swap persistence; credential, account index, and registration metadata commit in one immediate transaction. Terminal refresh errors clear tokens but retain the client/host registration for reauthentication. Temporary network failures do not erase credentials.

**Revoke ChatGPT access** asks OpenAI's discovered revocation endpoint to revoke the refresh token, with bounded retries. Local tokens are cleared even if remote revocation cannot be confirmed; the UI then says so explicitly and points to ChatGPT Settings. The non-secret account/client mapping and host ID remain for later sign-in. Existing account DELETE is local-only and does not claim remote revocation.

See [Credential storage](./credential-storage.md) for database encryption, backup requirements, and erasure limitations.

## HTTP routes

All routes use the existing app authentication and same-origin protections. Responses containing account or transfer data use `Cache-Control: no-store`.

- `GET /api/auth/codex/runtime` — local/remote capability and public host/transfer metadata.
- `POST /api/auth/sign-in/codex` — start official OAuth. On a loopback deployment the listener starts immediately; on a remote deployment it returns `mode: "remote"` with `pasteRequired: true`.
- `POST /api/auth/sign-in/codex/complete` — complete a remote sign-in with its `flowId` and the pasted callback URL.
- `GET /api/auth/sign-in/codex?flowId=…` — secret-free flow status.
- `DELETE /api/auth/sign-in/codex?flowId=…` — cancel and close the temporary listener.
- `GET /api/auth/accounts` — existing account names plus non-secret `codexAccounts` status.
- `POST /api/auth/codex/export` and `/import` — confirmed, passphrase-protected transfer.
- `POST /api/auth/codex/revoke` — confirmed remote revocation and local sign-out.

The retired `/api/auth/device/codex` and generic Codex `/oauth/callback` paths return `410 EDEVICE_RETIRED`.

## Verification limits

Offline suites cover dynamic registration parameters, real loopback callbacks, generated-JWKS identity validation, consent decline, callback replay, refresh rotation and cross-process exclusion, revocation, encrypted transfer, replacement rules, public request/catalog shapes, structured errors, and terminal stream handling through the real `streamChat()` path. Offline browser tests cover local/remote UI, consent, transfer cleanup, and legacy/signed-out account states.

These tests do **not** prove real ChatGPT authorization, plan eligibility, hosted remote-transfer acceptance, or inference. Validate those with an eligible ChatGPT account before release. Docker/mobile runtime verification was not run because the host lacked disk space and the Buildx endpoint was not accessible; no production server was restarted for this change.

## Tool discovery

With 12 or more visible functions, mouaif keeps core actions such as file editing, shell and approvals immediately available. It groups specialized tools by family or MCP server and lets OpenAI search their definitions as needed. All eligible definitions still go to the provider. This reduces initial model context, not upload size. Actual savings depend on the tools used. The Very small prompt profile keeps its own discovery mechanism.

Search cannot grant permissions or execute a tool. Calls still go through normal approval. If the endpoint rejects the search declarations before streaming, mouaif retries with ordinary functions. It does not retry a partially streamed reply this way.

## Model options

Open a model’s options in the chat picker and expand **Catalog capabilities** to see its advertised inputs, supported options and available plan or upgrade information. Catalog hints are not a guarantee of account access. Refresh the picker to check for changes.

- **Speed** offers Standard (provider default), Fast and, where advertised, Ultrafast. Faster tiers can use more of your allowance. Existing Fast settings carry over.
- **Image detail** offers Auto or Original on compatible models. Original asks the provider to inspect finer detail; it cannot restore pixels already removed during upload.

Set options for the app, project or chat. More specific settings override broader ones.

The reasoning picker excludes catalog levels outside the subscription API’s supported set, including Ultra and Persistent. **Catalog capabilities** still lists those exclusions. Unsupported custom or previously saved levels are not sent, leaving the provider default unless another supported setting applies.

## Audio attachments

When the selected ChatGPT model lists audio input, use the composer’s attachment button to choose WAV or MP3 files. Refresh the model list if the option is missing. Keep each file under 9 MiB and attach up to eight files total. The overall request size limit still applies.

Unlike dictation, this sends the recording itself and keeps it in the chat. A model without audio support cannot replay a conversation containing audio. Start a separate chat to use a text-only model.

## Context window

When Codex lists a larger maximum than its default window, open the model’s options in the chat picker and choose **Context window**. Select either token count for App, Project or Chat, or inherit the broader setting. The chat header and matching assistant footers show prompt usage against that window. This only changes the local meter; it sends no API parameter and does not increase the model’s limit.
