'use strict';

// Explicit live opt-in: two subscription requests. No tool execution, project
// files, conversation history or connected MCP schemas in either sample.
const codex = require('../src/ai-codex');
async function main() {
  if (process.argv[2] !== '--live' || !process.argv[3]) throw Error('Usage: node scripts/benchmark-codex-discovery.js --live MODEL_ID');
  const connection = require('../src/providerConnections').findConnection('codex');
  const session = await require('../src/ai-endpoints').codexSession(connection);
  const { visibleToolSpecs } = require('../src/ai-stream').collectToolSpecs({});
  const messages = [{ role: 'user', content: 'Reply OK only. Do not call tools.' }];
  async function measure(flatTools) {
    const request = codex.buildRequest({ id: process.argv[3], provider: 'codex', auth: 'oauth',
      __credential: session.credential, thinkingLevel: 'low' }, messages, true, visibleToolSpecs, { flatTools });
    const response = await session.fetch(request.url, { method: 'POST', headers: request.headers,
      body: JSON.stringify(request.body), signal: AbortSignal.timeout(30000), redirect: 'error' });
    if (!response.ok) throw Error(`HTTP ${response.status}`);
    const lines = require('node:readline').createInterface({ input: require('node:stream').Readable.fromWeb(response.body) });
    for await (const line of lines) {
      if (!line.startsWith('data: {')) continue;
      const event = JSON.parse(line.slice(6));
      if (event.type !== 'response.completed') continue;
      if (event.response.output.some(item => item.type.endsWith('_call'))) throw Error('Unexpected tool call');
      const tokens = event.response.usage?.input_tokens;
      if (Number.isSafeInteger(tokens) && tokens > 0) return tokens;
    }
    throw Error('No completed input token measurement');
  }
  const flat = await measure(true);
  const discovery = await measure(false);
  console.log({ functions: visibleToolSpecs.length, flat, discovery, saved: flat - discovery,
    percent: Math.round(1000 * (flat - discovery) / flat) / 10 });
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
