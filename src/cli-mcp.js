'use strict';

// One private MCP server per CLI turn. The stdio helper just forwards bytes;
// only this process holds the tool catalog, approval context and chat identity.
const net = require('node:net');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { dataImage } = require('./replayWire.js');

// mouaif already caps what a tool sends the model (toolFeedbackMaxBytes).
// Claude Code would cut again: a long result goes to a file the model cannot
// open, unless its tool declares a higher limit (500,000 is the maximum), and
// the middle of an error result over 10,000 characters is dropped. A long
// failure is therefore sent as a normal result; its text says that it failed.
const MAX_RESULT_CHARS = 500000;
const MAX_ERROR_CHARS = 10000;

async function openBridge(cwd, { specs, invoke }, signal) {
  const address = process.platform === 'win32' ? `\\\\.\\pipe\\mouaif-${randomUUID()}` : path.join(cwd, 'tools.sock');
  // Unix sockets silently truncate paths on some platforms. Never put the
  // listener outside the owner-only mkdtemp directory as a result.
  if (process.platform !== 'win32' && Buffer.byteLength(address) > 102) throw new Error('CLI temporary folder path is too long for MCP.');
  const tools = new Map();
  for (const { function: fn } of specs) {
    if (!fn?.name) continue;
    tools.set(fn.name, { name: fn.name, description: fn.description, inputSchema: fn.parameters || { type: 'object' },
      _meta: { 'anthropic/maxResultSizeChars': MAX_RESULT_CHARS } });
  }
  const sockets = new Set();
  const lifetime = new AbortController();
  let pending = Promise.resolve();
  const listener = net.createServer(socket => {
    const server = new Server({ name: 'mouaif', version: '1.0.0' }, { capabilities: { tools: {} } });
    const session = new AbortController();
    sockets.add(socket);
    socket.on('close', () => {
      sockets.delete(socket);
      session.abort();
      server.close().catch(() => {});
    });
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [...tools.values()] }));
    server.setRequestHandler(CallToolRequestSchema, ({ params }, extra) => {
      if (!tools.has(params.name)) return { isError: true, content: [{ type: 'text', text: 'Tool not enabled for this chat.' }] };
      // Do not interleave approval cards, result pairs or side effects from
      // parallel calls. The client cannot choose a chat or approval ID.
      const task = pending.then(async () => {
        const abort = AbortSignal.any([signal, lifetime.signal, session.signal, extra.signal]);
        abort.throwIfAborted();
        const call = { id: 'cli_' + randomUUID(), name: params.name, arguments: JSON.stringify(params.arguments || {}) };
        const { ok, text, imageParts = [] } = await invoke(call, abort);
        const pictures = imageParts.map(part => {
          const image = dataImage(part);
          return image ? { type: 'image', ...image } : { type: 'text', text: '[This image format cannot be shown to you.]' };
        });
        return { isError: !ok && text.length <= MAX_ERROR_CHARS, content: [{ type: 'text', text }, ...pictures] };
      });
      pending = task.catch(() => {});
      return task;
    });
    server.onerror = () => socket.destroy();
    server.connect(new StdioServerTransport(socket, socket)).catch(() => socket.destroy());
  });
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(address, resolve);
  });
  return {
    config: { command: process.execPath, args: [require.resolve('./cli-mcp-stdio.js'), address] },
    async close() {
      lifetime.abort();
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => listener.close(resolve));
      await pending;
    }
  };
}

module.exports = { openBridge };
