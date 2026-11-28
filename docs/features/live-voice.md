# Live voice

## Overview

Live mode lets you have a spoken, interruptible realtime conversation directly inside any chat when you pick a Live-capable model (tagged **LIVE** in the chat model picker). Both sides are transcribed while they speak, completed turns are saved as real chat messages, existing chat history is sent as context when the session opens, and usage/cost are attributed to the chat and project.

It runs on the **Gemini Live API**, through the models a Gemini connection lists as answering `bidiGenerateContent` (for example `gemini-live-2.5-flash` or a `*-native-audio-*` model). Live-only models replace the text composer with the Live bar; dual-mode models show the Live bar alongside the normal composer. A standalone sandbox is also available under **Settings → App defaults → Live voice** (`#/settings/live-voice`) for voice/instructions defaults and quick tests.

The provider key never reaches the browser. The page opens a WebSocket on mouaif (`/api/ai/realtime`), and the server opens the Live session upstream with the connection's key and relays between the two.

## Usage

1. Connect a Gemini provider in **Settings → Providers** if you have not already.
2. Open **Settings → App defaults → Live voice** (or `#/settings/live-voice`).
3. Pick a **Live model**. A remembered model, or the only one offered, is selected for you.
4. Optionally pick a **Voice** and write **Instructions** (sent as the system instruction, for example `Answer briefly. Speak French.`). Both are saved app-wide.
5. Tap **Start talking** and allow the microphone. When the status line says `Connected — start talking.`, speak.
6. While the session is open:
   - **Mute** stops sending the microphone and tells the model the audio has ended. **Unmute** resumes it.
   - **Or type a message…** sends a typed turn, which is useful on a desktop without a microphone.
   - Speaking while the model talks interrupts it: the queued audio is dropped at once.
7. Tap **End session** to close it. The session also ends itself after 10:00.
8. Under **Conversation**, use **Copy**, **Insert in chat** (fills the latest chat's draft), **Open in chat** (fills it and goes there), or **Clear**. Nothing is sent to a chat by itself.

The line under the session controls reports the tokens used so far and what they cost. `--` means the cost is unknown, not free: Gemini's catalog does not publish prices for Live models, so a session is priced only when a pricing record for the model exists (see [Usage metrics](usage-metrics.md)).

## Behavior

- **The model list is the realtime slice only.** `GET /api/ai/realtime/models` reads each connected Gemini connection's catalog and keeps the rows answering `bidiGenerateContent`. A connection of another type is not asked. One unreachable connection is reported by name and does not empty the list.
- **The microphone opens before the session.** A refused permission is reported with nothing sent upstream.
- **Audio formats.** The microphone is captured at the device rate through an AudioWorklet (a ScriptProcessor on browsers without one), averaged down to 16 kHz mono PCM16, and sent in 100 ms frames. The model's speech arrives as 24 kHz mono PCM16 and is played back to back. Echo cancellation, noise suppression and auto gain are requested from the browser, so the model's own voice from the speaker is not heard as the user.
- **Failures name their cause.** A rejected key, an unknown model, or a setup the provider refuses is shown in the provider's own words, and the session closes.
- **A session counts tokens per turn.** The provider may report usage more than once in a turn; the newest report of a turn is counted once, when the turn completes.
- **Leaving the page ends the session** and releases the microphone.
- **Not attributed to a chat.** Like a test run on the Dictation page, a session's cost is shown on the page only and is not added to any chat or project total.

## Related

- [Dictation](dictation.md) — one-way speech-to-text into a chat draft.
- [Model picker](model-picker.md) — the chat models list, which leaves Live models out.
- [Usage metrics](usage-metrics.md) — how a cost is resolved.
- [App and project settings](app-and-project-settings.md) — the `liveVoice` app-level key.
