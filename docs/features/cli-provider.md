# Local command AI provider

## Overview

The **Local command** provider connects an executable you trust to mouaif chats. The command runs on the computer running mouaif, receives one JSON request on standard input, and streams newline-delimited JSON (NDJSON) events on standard output. It uses the existing model picker, streaming chat, native tool approvals, usage accounting, and cancellation.

This is an advanced integration, not a shell terminal. Only configure a command you trust with the chat text, files, and tool results it can receive.

## Usage

1. Open **Settings → Providers → + Add provider**.
2. Under **Run on your own computer**, choose **Local command**.
3. Enter the executable and its arguments, for example:

   ```text
   node /absolute/path/to/adapter.js --model local
   ```

4. Add the chat model ids the command accepts. A label and context window are optional. These declarative rows appear in the normal model picker; discovering them does **not** run the command.
5. Tap **Add provider**, select one of its models in a chat, and send a message.

The saved command is write-only, like an API key. Editing a connection shows **Command · registered** but never reveals the command. Leave the field empty to keep it, or enter a new command to replace it. Provider connections and their commands live in the app store, not in a project’s `.mouaif.json`.

The command starts only when a chat uses the provider. Opening Settings, refreshing model lists, searching models, and checking connection health do not start it. The process works in the chat’s current working folder and receives `MOUAIF_PROVIDER=cli` and `MOUAIF_MODEL_ID=<id>` in its environment.

### Request

Standard input is one JSON document, followed by EOF:

```json
{
  "version": 1,
  "model": "local",
  "stream": true,
  "cwd": "/absolute/project/folder",
  "messages": [
    { "role": "system", "content": "You are a helpful assistant." },
    { "role": "user", "content": "Hello" }
  ],
  "tools": [
    {
      "type": "function",
      "function": {
        "name": "read_file",
        "description": "Read a project file",
        "parameters": { "type": "object", "properties": { "path": { "type": "string" } } }
      }
    }
  ]
}
```

`tools` is present when the chat advertises native tools. Messages use mouaif’s OpenAI-shaped history, including assistant `tool_calls` and `role: "tool"` results after a tool round. Image content blocks, when present, use `image_url` data URLs. The adapter decides which of these its underlying CLI supports.

### Response

Write one JSON object per line to stdout. Stderr is for diagnostics; it is bounded and included in an unsuccessful-exit error.

```ndjson
{"type":"reasoning","delta":"Thinking through the request."}
{"type":"message","delta":"Hello "}
{"type":"message","delta":"from the local command."}
{"type":"done","usage":{"promptTokens":12,"completionTokens":8}}
```

Supported event rows:

| Row | Meaning |
| --- | --- |
| `{"type":"message","delta":"text"}` | Append assistant text. A top-level `delta` string without `type` also works. |
| `{"type":"reasoning","delta":"text"}` | Append reasoning text. |
| `{"type":"tool_call","id":"call_1","name":"read_file","arguments":{"path":"src/app.js"}}` | Request a native tool. `arguments` may be an object or a complete JSON string. |
| `{"type":"done","usage":{"promptTokens":12,"completionTokens":8}}` | Report usage. Cache and reasoning counts are optional. |
| `{"type":"finish","reason":"stop"}` | Report a finish reason. |
| `{"type":"error","code":"EUPSTREAM","message":"Cannot run"}` | Fail the turn with a typed error. |

OpenAI-shaped `choices[0].delta.content`, `choices[0].delta.tool_calls`, and `finish_reason` rows are accepted too, including argument fragments split across rows. Ollama-shaped `message.content`, `message.thinking`, and final `done` rows are accepted as well. Every output line must be valid JSON; malformed output fails with `EBADCLIJSON` rather than being silently ignored.

A minimal adapter looks like this:

```js
let input = '';
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  const request = JSON.parse(input);
  const send = (row) => process.stdout.write(JSON.stringify(row) + '\n');
  send({ type: 'message', delta: 'Received: ' + request.model });
  send({ type: 'done', usage: { promptTokens: 1, completionTokens: 1 } });
});
```

Run it with a command such as `node /absolute/path/to/adapter.js`. Arguments are split on whitespace with single/double-quote grouping; mouaif spawns the executable directly, **without a shell**. Pipes, redirects, globs, environment expansion, and command substitution are not evaluated. Use an adapter script when the underlying CLI needs shell syntax.

### Tools and follow-up rounds

A tool call uses the same authorization cards as every other provider. After approval, mouaif sends another request containing the assistant tool call and its `role: "tool"` result. The command should then emit the final assistant text and usage. Calls are never executed just because an output row names a tool: the existing tool gate still decides whether the call is off, asks, or is allowed.

### Limits and unsupported surfaces

- One output event is at most 1 MiB; total stdout is at most 16 MiB. Stderr is capped at 64 KiB.
- A connection declares at most 50 models. Model ids and labels are at most 200 characters.
- The existing three-minute upstream idle watchdog applies. Stop/cancellation terminates the child’s process group on POSIX. Parser failures and provider error events also cancel the process; they do not leave it running until the watchdog.
- Dictation, image-generation catalogs, realtime voice, and account-balance lookup are not supported. CLI models are excluded from dictation choices as well as rejected if submitted directly.
- Shared projects cannot borrow a Local command provider (`ECLILOCAL`). Use the provider on the computer where it is configured.
- Agent `update_settings` writes and project model records cannot install or replace the command. Only the local provider Settings route can change it.

## How it works

- `src/ai-cli.js` owns argv parsing, declarative catalogs, the JSON/NDJSON protocol, process spawning, bounded output, and cancellation. `src/ai-endpoints.js` registers the `cli` adapter; `src/ai-stream.js` selects its process transport and strict raw-line reader while retaining the shared tool/usage loop.
- `src/modelList.js` supplies the app connection to the declarative catalog adapter. Cache identity includes the command and model rows, so editing one connection invalidates its own catalog without crossing into a sibling connection.
- `src/providerConnections.js` keeps command transport app-scoped and strips the connection’s model catalog before hydrating a request model. Project records continue to use the existing transport allowlist.
- `src/server-handlers-settings.js` validates CLI connections and preserves an omitted command on redacted edits. `src/server-shared.js` returns `hasCommand` but never the command itself. `src/content/registry.js` marks the command secret so agent and remote settings writes refuse it.
- `src/providerShapes.js` distinguishes HTTP `/chat/completions` providers from the broader native tool-history contract. CLI is deliberately absent from the HTTP-shaped lists and included only in the tool-contract list.
- The Settings form reuses `SettingsProviderEditView`; `frontend/src/components/settings/cliProviderModels.js` contains the pure model-row editor helpers. The layout is single-column on phones and uses the existing input, button, touch-target, and theme tokens.
- `scripts/test-cli-provider.js` exercises a real fixture through `streamChat`, including native tool rounds, malformed output, process errors, abort, and proof that parser failures and error events kill a still-running child. `scripts/test-cli-provider-http.js` covers redaction, UI-only command writes, project transport stripping, per-connection catalogs, a real chat request, and unsupported dictation/borrowed paths.

## Related

- [AI providers](./providers.md) — app-scoped connections and credential storage.
- [AI client](./ai-client.md) — the shared streaming and tool loop.
- [Local OpenAI-compatible servers](./local-openai-servers.md) — connect an HTTP model server instead of an executable.
- [Tool authorization](./tool-authorization.md) — Off, Ask, and Allow for native tool calls.
- [Chat working folders](./chat-working-folder.md) — the directory supplied as the command’s working folder.
