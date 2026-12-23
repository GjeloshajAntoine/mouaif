'use strict';

// Stand in for a provider's MCP client, using the exact server configuration
// passed on its command line or in its workspace. No access to app internals.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

function config(binary, args) {
  if (binary === 'claude') {
    assert.ok(args.includes('mcp__mouaif__*') && args.includes('--strict-mcp-config'));
    return JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers.mouaif;
  }
  if (binary === 'copilot') {
    assert.ok(args.includes('--allow-tool=mouaif') && args.includes('--available-tools=mouaif/*'));
    const prefix = '--additional-mcp-config=';
    return JSON.parse(args.find(a => a.startsWith(prefix)).slice(prefix.length)).mcpServers.mouaif;
  }
  if (binary === 'gemini') {
    assert.equal(args[args.indexOf('--allowed-mcp-server-names') + 1], 'mouaif');
    const server = JSON.parse(fs.readFileSync('.gemini/settings.json')).mcpServers.mouaif;
    assert.equal(server.trust, true);
    return server;
  }
  assert.equal(args.at(-1), '-');
  const server = {};
  for (const arg of args) {
    const match = /^mcp_servers\.mouaif\.(\w+)=(.*)$/.exec(arg);
    if (match) server[match[1]] = JSON.parse(match[2]);
  }
  assert.equal(server.required, true);
  return server;
}

exports.exercise = async (binary, args, rows) => {
  const client = new Client({ name: binary, version: '1' });
  await client.connect(new StdioClientTransport(config(binary, args)));
  try {
    const { tools } = await client.listTools();
    const names = tools.map(t => t.name);
    // Claude Code writes a long result to a file unless its tool allows it.
    for (const tool of tools) assert.equal(tool._meta['anthropic/maxResultSizeChars'], 500000);
    if (args.includes('exercise-image')) {
    const { content } = await client.callTool({ name: 'read_file', arguments: { path: 'pic.png' } });
    assert.deepEqual(content.map(c => [c.type, c.mimeType]), [['text', undefined], ['image', 'image/png']]);
    assert.ok(content[1].data.startsWith('iVBOR') && !content[0].text.includes('iVBOR'));
    for (const row of rows) console.log(JSON.stringify(row));
    return;
    }
    if (args.includes('exercise-large')) {
      const large = await client.callTool({ name: 'shell', arguments: { cmd: "printf '%020000d' 0; exit 3" } });
      // Claude Code drops the middle of a long error result.
      assert.ok(!large.isError && large.content[0].text.length > 20000, 'long failures are sent whole');
      assert.match(large.content[0].text, /"ok":false/);
      for (const row of rows) console.log(JSON.stringify(row));
      return;
    }
    assert.ok(names.includes('read_file') && names.includes('shell') && !names.includes('write_file'), JSON.stringify(names));
    const forged = await client.callTool({ name: 'write_file', arguments: { path: 'unexpected', content: 'no' } });
    assert.equal(forged.isError, true);
    const read = await client.callTool({ name: 'read_file', arguments: { path: 'note.txt' } });
    assert.match(read.content[0].text, /working folder content/);
    if (names.includes('mcp__test__echo')) {
    const echoed = await client.callTool({ name: 'mcp__test__echo', arguments: { text: 'ping' } });
    assert.match(echoed.content[0].text, /pong/);
    }
    const shell = await client.callTool({ name: 'shell', arguments: { cmd: 'printf approved > result.txt' } });
    if (shell.isError) assert.match(shell.content[0].text, /EDENIED/);
    const status = shell.isError ? 'denied' : 'approved';
    // Native status events must not cause duplicate execution.
    const event = {
      claude: { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__mouaif__shell' }] } },
      codex: { type: 'item.completed', item: { type: 'mcp_tool_call', server: 'mouaif', tool: 'shell' } },
      gemini: { type: 'tool_use', tool_name: 'shell' },
      copilot: { type: 'tool.execution_start', data: { toolName: 'mouaif-shell' } }
    }[binary];
    console.log(JSON.stringify(event));
    for (const row of rows) console.log(JSON.stringify(row).replaceAll('answer:', status + ':'));
  } finally { await client.close(); }
};
