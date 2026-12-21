'use strict';

// The CLI spawns this stdio transport. The actual MCP server lives inside the
// chat turn, where tool selection, approvals, cancellation and SSE already live.
const socket = require('node:net').connect(process.argv[2]);
socket.on('error', () => process.exit(1));
socket.on('close', () => process.exit());
process.stdout.on('error', () => socket.destroy());
process.stdin.on('end', () => socket.destroy());
process.stdin.pipe(socket).pipe(process.stdout);
