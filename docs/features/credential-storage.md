# App database credential storage

## Overview

Saved AI-provider OAuth credentials and MCP OAuth tokens/client secrets live in mouaif's app SQLite database, encrypted with AES-256-GCM. API keys remain in app settings. New sign-ins no longer require an OS keychain or desktop Secret Service.

## Usage

Sign in as usual through **Settings → Providers** or **Settings → MCP**. Credentials survive server restarts and token refreshes. If a previous sign-in failed while saving to the keychain, start a new attempt; failed sign-ins did not save a usable credential.

The database is normally `~/.mouaif/store.sqlite`; `MOUAIF_HOME` selects another app home. Saved OAuth credentials use a versioned binary envelope with a fresh nonce and authenticated encryption bound to each provider/account or MCP identity. Existing plaintext rows are migrated automatically when the app opens.

The random 256-bit key is generated on first use in `~/.mouaif/credentials.key` (or the selected `MOUAIF_HOME`). It is separate from the DB and is never included in settings responses. **Back up `store.sqlite` and `credentials.key` together, and protect both plus WAL/SHM sidecars like password files.** A DB-only backup cannot be decrypted. If the key is missing, wrong, or unreadable while encrypted rows exist, mouaif fails closed with `ECREDENTIALS`; it never generates a replacement key or falls back to plaintext. Restore the original key to recover access. Do not run an older mouaif version against the migrated DB: older versions cannot decrypt the new rows, and mixing versions can leave plaintext writes that the current version rejects until migrated again. On POSIX systems the DB and key use owner-only permissions (`0600`). Windows protection depends on the account's filesystem ACLs.

A key beside the DB protects a DB-only disclosure, not theft of the whole app home. Existing API keys, pending OAuth sign-in state, and manually configured MCP authorization headers are not encrypted by this feature. Provider settings and project files are unchanged.

## Migration and sign-out

Accessible legacy keychain credentials are encrypted before being copied into SQLite the first time they are used. Original keychain entries are preserved. If the old keychain is unavailable, sign in again; it is no longer needed to save new credentials.

Disconnect/sign-out clears the DB credential and records a tombstone so an old keychain entry cannot be imported again automatically. Signing in again replaces that tombstone. MCP client secrets retain their existing lifecycle: Disconnect preserves them, while clearing the secret, disabling OAuth, or deleting the server removes them from active storage.

## Behavior

- Credentials are isolated by provider/account or MCP project/server identity. They are not part of settings JSON returned by REST or native settings tools.
- Authorization and token-refresh behavior are unchanged. API keys remain in app settings; AI OAuth credentials and MCP OAuth secrets use a separate table in the same DB.
- AI credential writes and account-list changes are transactional. Legacy rows are re-encrypted in one transaction. Migration does not securely erase previous plaintext from WAL frames, free pages, older backups, or previously copied storage media; protect those copies separately.
- Database credential failures use the fixed `ECREDENTIALS` error category without including secrets in the message. Authentication tags detect modified ciphertext, and record-bound authentication data prevents copying a credential to another account.
- The old keychain is used only to copy accessible legacy credentials; no new credential writes use it.
