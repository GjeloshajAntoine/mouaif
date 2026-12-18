# App database credential storage

## Overview

Saved AI-provider OAuth credentials and MCP OAuth tokens/client secrets live in mouaif's app SQLite database, encrypted with AES-256-GCM. API keys remain in app settings. New sign-ins no longer require an OS keychain or desktop Secret Service.

## Usage

Sign in through **Settings → Providers** or **Settings → MCP**. Credentials are intended to survive server restarts and token refreshes. If a previous sign-in failed while saving to the keychain, start a new attempt; failed sign-ins did not save a usable credential.

The database is normally `~/.mouaif/store.sqlite`; `MOUAIF_HOME` selects another app home. Saved OAuth credentials use a versioned binary envelope with a fresh nonce and authenticated encryption bound to each provider/account or MCP identity. Existing plaintext rows are migrated automatically when the app opens.

The random 256-bit key is generated on first use in `~/.mouaif/credentials.key` (or the selected `MOUAIF_HOME`). It is separate from the DB and is never included in settings responses. **Back up `store.sqlite` and `credentials.key` together, and protect both plus WAL/SHM sidecars like password files.** A DB-only backup cannot be decrypted. If the key is missing, wrong, or unreadable while encrypted rows exist, mouaif fails closed with `ECREDENTIALS`; it never generates a replacement key or falls back to plaintext. Restore the original key to recover access. Do not run an older mouaif version against the migrated DB: older versions cannot decrypt the new rows, and mixing versions can leave plaintext writes that the current version rejects until migrated again. On POSIX systems the DB and key use owner-only permissions (`0600`). Windows protection depends on the account's filesystem ACLs.

A key beside the DB protects a DB-only disclosure, not theft of the whole app home. Existing API keys, pending OAuth sign-in state, and manually configured MCP authorization headers are not encrypted by this feature. Provider settings and project files are unchanged.

## Official ChatGPT credential records

The intended Codex record is explicitly versioned so that official credentials cannot be confused with the disabled device/private-backend integration:

```json
{
  "version": 2,
  "clientId": "<issued client ID>",
  "hostId": "<stable host ID>",
  "account": "<account label>",
  "accountId": "<validated account identity>",
  "accessToken": "<access token>",
  "refreshToken": "<refresh token>",
  "expiresAt": "<expiry>",
  "scope": "<granted scopes>",
  "idToken": "<optional retained ID token>",
  "email": "<optional validated email>"
}
```

`clientId` is the issued ID returned after dynamic registration, not `dynamic_agent_client`. `hostId` is the stable host identifier sent to OpenAI as `ext_agent_host_id`. `accountId` is based on the validated account identity, and `scope` records the scopes actually granted by the token response. The optional ID token and email support returning-account hints; they do not replace ID-token validation or the required `chatgpt.tokens.use.direct` grant.

Rows without `version: 2` remain preserved but unusable. They must not be refreshed, listed, or used for inference as official credentials. The user must reauthenticate through the official flow or complete a validated protected import. Provider policy must distinguish these legacy/unsupported rows from valid v2 records instead of disabling every Codex connection. Preservation does not mean the old grant is still valid; revoke it at OpenAI if it is no longer needed.

For the official token flow, access tokens are documented as valid for one hour and refresh tokens for 30 days. Each successful refresh returns a replacement refresh token with a fresh lifetime. Refresh saves the access token, replacement refresh token, expiry, and granted scopes together. A SQLite account lock serializes refresh across processes, and credential, account index, and registration metadata commit in one immediate transaction. Never log access tokens, refresh tokens, ID tokens, authorization URLs with hints, or transfer passphrases.

## Remote protected transfer

A remote VM cannot use the browser user's loopback callback as its own callback. The intended alternative is an explicitly confirmed, authenticated, same-origin-protected export on the source installation and an authenticated import on the destination. The transfer file is encrypted with a user-supplied passphrase using scrypt + AES-256-GCM; plaintext JSON and unprotected downloads are not acceptable.

During import, the destination replaces the source host ID with its own persistent host ID and validates the account/client binding and granted scopes before saving. Replacement requires the exact account label plus matching subject and issued client ID; different registrations and legacy rows are not overwritten. If validation fails, perform a fresh official sign-in rather than bypassing checks. Export/import KDF work runs asynchronously with bounded concurrency, and request/ciphertext sizes are capped.

The encrypted transfer file is not a substitute for backups and is not a general export of projects, API keys, MCP secrets, or the database credential key. Its passphrase is not a recovery key for `credentials.key`; losing the required file, passphrase, database, or key can make the corresponding credential unrecoverable.

## Migration and sign-out

Accessible legacy keychain credentials are encrypted before being copied into SQLite the first time they are used. Original keychain entries are preserved. If the old keychain is unavailable, sign in again; it is no longer needed to save new credentials.

Legacy Codex device-flow rows are not silently promoted to official v2 credentials: official dynamic registration, identity validation, and plan-scope consent are required. Disconnect/sign-out clears the active DB credential and records a tombstone so an old keychain entry cannot be imported again automatically. Signing in again replaces that tombstone. Local sign-out does not by itself revoke authorization at OpenAI; the separate **Revoke ChatGPT access** action attempts remote revocation and reports when it could not be confirmed. MCP client secrets retain their existing lifecycle: Disconnect preserves them, while clearing the secret, disabling OAuth, or deleting the server removes them from active storage.

## Backup and erasure limitations

- Keep the DB, `credentials.key`, and relevant WAL/SHM sidecars together in protected backups. A DB-only copy is not usable without the original key, and copying the whole app home may expose both.
- Migration does not securely erase previous plaintext from WAL frames, free pages, older backups, or previously copied storage media. Protect those copies separately; preserving a legacy row also preserves its sensitive material until an explicit deletion/revocation process removes it.
- API keys remain unencrypted in app settings. Protect the DB, its separate credential key, settings, and backups like password files.
- Protected Codex export/import does not erase the source credential, revoke an upstream grant, or back up unrelated app data. Confirm the final deletion and revocation behavior rather than assuming transfer is sign-out.

## Behavior

- Credentials are isolated by provider/account or MCP project/server identity. They are not part of settings JSON returned by REST or native settings tools.
- Authorization and token-refresh behavior for existing providers is unchanged except for the official Codex migration described above. API keys remain in app settings; AI OAuth credentials and MCP OAuth secrets use a separate table in the same DB.
- AI credential writes and account-list changes are transactional. Legacy rows are re-encrypted in one transaction. Authentication tags detect modified ciphertext, and record-bound authentication data prevents copying a credential to another account.
- Database credential failures use the fixed `ECREDENTIALS` error category without including secrets in the message.
- The old keychain is used only to copy accessible legacy credentials; no new credential writes use it.
