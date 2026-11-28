# Live voice — implementation notes

> Agent-facing reference for [`docs/features/live-voice.md`](../../features/live-voice.md). The human-facing surface lives in that file; the implementation details, wire shapes, and source paths live here.


## Files

| File | Role |
| --- | --- |
| `src/realtime.js` | The Gemini Live adapter: URL, setup frame, audio/text frames, server-message parser, usage meter, browser-frame filter. Pure. |
| `src/server-handlers-realtime.js` | `GET /api/ai/realtime/models` and the WebSocket relay. |
| `src/http-server.js` | Mounts the route and the `/api/ai/realtime` upgrade behind the same origin + session-cookie check as the inspector socket. |
| `src/ai-endpoints.js` | `ENDPOINTS.gemini.listLiveModels`, the `live` catalog slice. |
| `frontend/src/liveVoice.js` | Sample conversion, transcript model, default model, cost line. Pure. |
| `frontend/src/components/LiveVoicePage.jsx` | The page: microphone, playback, socket, hand-off. |
| `frontend/public/audio/pcm-capture-worklet.js` | The microphone tap, served as a plain same-origin file (the CSP's `script-src 'self'` covers worklet modules; an import would be inlined as a refused `data:` URL). |

## The socket protocol

The browser speaks a small mouaif protocol, not the provider's, so a browser frame the provider should not see (a second `setup`, say) is dropped by the server rather than relayed with the server's credential.

```text
browser -> mouaif
  {"type":"start","projectDir","modelId","providerId","voice?","instructions?"}   first frame
  <binary>  PCM16 mono 16 kHz                                                       microphone
  {"type":"text","text"}  {"type":"audioEnd"}  {"type":"stop"}

mouaif -> browser
  {"type":"ready","model":{"id","provider"}}
  <binary>  PCM16 mono 24 kHz                                                       model speech
  {"type":"transcript","role":"user"|"model","text"}                               deltas
  {"type":"interrupted"}  {"type":"turnComplete"}  {"type":"goAway","timeLeft"}
  {"type":"usage","usage":{"promptTokens","completionTokens"},"cost"}              running total
  {"type":"error","code","error"}
```

Upstream, the server connects to `wss://<base>/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent` with the key in the `x-goog-api-key` header (never in the URL), and sends:

```json
{ "setup": {
    "model": "models/gemini-live-2.5-flash",
    "generationConfig": { "responseModalities": ["AUDIO"],
      "speechConfig": { "voiceConfig": { "prebuiltVoiceConfig": { "voiceName": "Kore" } } } },
    "systemInstruction": { "parts": [{ "text": "Answer briefly." }] },
    "inputAudioTranscription": {},
    "outputAudioTranscription": {} } }
```

A connection's configured base URL (a proxy or regional host) is honoured, as for chat.

## Limits

- The browser has 10 s to send `start`, and the provider 15 s to answer `setupComplete`.
- A browser frame is capped at 256 KB; a typed turn at 8000 characters; instructions at 4000.
- Only Gemini connections can open a session today (`ENOREALTIME` otherwise).

## Tests

- `scripts/test-realtime.js` — the adapter frames, the parser, the usage meter, the browser-frame filter, and the page helpers.
- `scripts/test-realtime-http.mjs` — a mock Gemini serving both the catalog and the Live socket: the slice, the 403 without a browser session, the setup, both relay directions, usage, a typed turn, and provider errors.

Run both with `npm run test:live-voice`.
