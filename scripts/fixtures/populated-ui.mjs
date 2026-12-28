// Installed before the built app starts, in one disposable Docker review tab.
// Keep real file browsing and Inspector discovery; don't persist example data.
export function populateReviewTab() {
  const original = window.fetch;
  const long = 'MobileAccessibilityRegressionReviewForInternationalCheckout';
  const project = { id: 'review', path: '/workspace/example', name: long };
  const projects = [project, { id: 'empty', path: '/workspace/example/test', name: 'No conversations' }];
  const providers = [
    { id: 'review', type: 'openai', name: long, baseUrl: 'https://example.invalid/v1', hasApiKey: true },
    { id: 'offline', type: 'anthropic', name: 'Needs setup' }
  ];
  const model = { providerId: 'review', modelId: 'local/' + long };
  const models = [{ id: model.modelId, providerId: model.providerId }];
  const messages = Array.from({ length: 80 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user', content: `Example ${i}: verify the checkout summary on a phone.`
  }));
  const tool = { role: 'tool', name: 'read_file', toolCallId: 'review-call' };
  const progress = { title: long, current: 3, total: 3, status: 'completed', message: 'Checked all three screens.' };
  const report = { role: 'tool', name: 'report_progress', toolCallId: 'review-progress' };
  const rich = { role: 'tool', name: 'mcp__catalog__lookup', toolCallId: 'review-mcp' };
  messages.push(
    { role: 'user', content: 'Check the greeting and compare the results.' },
    { ...report, phase: 'call', args: progress, content: JSON.stringify(progress) },
    { ...report, phase: 'result', ok: true, content: JSON.stringify(progress) },
    { ...rich, phase: 'call', args: { query: long }, content: '{}' },
    { ...rich, phase: 'result', ok: true, content: JSON.stringify({ content: [{ type: 'text', text: 'Checkout catalogue' }] }) },
    { ...tool, phase: 'call', args: { path: 'src/greeting.js' }, content: '{}' },
    { ...tool, phase: 'result', ok: true, content: JSON.stringify({ relPath: 'src/greeting.js', body: 'Hello, world!' }) },
    { ...model, role: 'assistant', usage: { promptTokens: 840, completionTokens: 56 },
      content: `**Review complete**\n\n| Check | Result |\n| --- | --- |\n| Greeting | Passed |\n\n\`\`\`js\nconst name = '${long}';\n\`\`\`` }
  );
  const chats = Array.from({ length: 12 }, (_, i) => ({
    ...model, id: 'review' + i, title: i ? `Review ${i}` : long, createdAt: new Date().toISOString(),
    draftSnippet: i === 1 ? 'An unfinished message' : '', messageCount: i ? 0 : messages.length
  }));
  const agents = [{ ...model, name: long, content: 'Check the release notes.', tools: ['read_file'] }];
  const actions = [
    { id: 'review', label: long, kind: 'cli', command: 'node --test' },
    { id: 'report', label: 'Report', kind: 'mcp', serverId: 'review', toolName: 'report' }
  ];
  const prompts = [{ id: 'review', title: long, content: 'Review the mobile layout.', scope: 'project' }];
  const servers = [
    { id: 'review', name: long, enabled: false, scope: 'project', transport: 'stdio', command: 'example' },
    { id: 'catalog', slug: 'catalog', name: 'Catalog', status: 'ready', scope: 'project', transport: 'stdio', command: 'example',
      stderr: { text: 'Loaded sample catalog' }, tools: ['lookup', 'report', 'export', 'search', 'lookup_' + long].map(name => ({
        name, composedName: 'mcp__catalog__' + name, description: 'Check the checkout summary for ' + long
      })) },
    { id: 'outage', name: 'Inventory', status: 'errored', scope: 'project', transport: 'http', url: 'https://example.invalid/mcp',
      error: { code: 'EMCP_START', message: 'No response for ' + long } }
  ];
  const mcp = { mode: 'ask', servers: { catalog: { mode: 'ask' } }, tools: {
    mcp__catalog__report: { mode: 'off' }, mcp__catalog__export: { mode: 'allow' },
    mcp__catalog__search: { mode: 'allowlist', allowlist: ['^example$'] }
  } };
  const artifacts = [
    { name: long + '.md', kind: 'text', mimeType: 'text/markdown', size: 800, createdBy: 'agent', description: 'Mobile test results' },
    { name: 'results.zip', kind: 'binary', mimeType: 'application/zip', size: 2200000, createdBy: 'user', description: 'Run logs' },
    { name: 'review.html', app: true, kind: 'text', mimeType: 'text/html', size: 2500, createdBy: 'agent', description: long }
  ].map(item => ({ ...item, link: 'artifact:' + item.name, updatedAt: '2026-02-20T13:45:00Z' }));
  let tags = { 'src/greeting.js': { tags: ['greeting', 'public'], includeInChat: true, excerpt: { start: 1, end: 3 } },
    ['src/' + long + '.js']: { tags: [long, 'checkout', 'mobile', 'review'], includeInChat: false },
    'missing.js': { tags: ['legacy'], includeInChat: false } };
  window.fetch = async (input, init) => {
    const url = new URL(input.url || input, location.href);
    const path = url.pathname;
    if (!path.startsWith('/api/')) return original(input, init);
    if (path === '/api/tools/authorization' && init?.method === 'PUT') {
      const patch = JSON.parse(init.body);
      if (patch.projectDir === project.path && patch.mcp?.tools) {
        for (const [name, value] of Object.entries(patch.mcp.tools)) {
          if (value === null) delete mcp.tools[name];
          else mcp.tools[name] = { ...mcp.tools[name], ...value };
        }
        return Response.json({ mcp });
      }
    }
    if (path === '/api/projects/review/tags' && init?.method === 'PUT') {
      tags = JSON.parse(init.body).tags;
      return Response.json({ tags });
    }
    if (path === '/api/projects/review/tags/files/missing.js' && init?.method === 'DELETE') {
      delete tags['missing.js'];
      return Response.json({ ok: true });
    }
    if (path === '/api/projects/review/tags/scan') return Response.json({ files: [
      { path: 'src/greeting.js' }, { path: 'src/' + long + '.js' }, { path: 'image.png', binary: true },
      ...Array.from({ length: 60 }, (_, i) => ({ path: `test/example-${i}.js` }))
    ] });
    if (path === '/api/git') return Response.json({ ok: true, stdout: '1\t1\tsrc/greeting.js' });
    if (path === '/api/git/info') return Response.json({ ok: true, branch: 'main', branches: ['main', 'feature/' + long], ahead: 2,
      staged: [{ path: 'src/' + long + '.js', status: 'M', diff: '@@ -1 +1 @@\n-hello\n+hello world' }],
      unstaged: [{ path: 'README.md', status: 'M', diff: '+Review notes' }] });
    if (path === '/api/tools/cli/session') return Response.json({ id: 'review', interactive: true, shell: '/bin/sh', projectDir: project.path });
    if (path === '/api/tools/cli/output') return Response.json({ chunks: [{ seq: 1, data: '2 tests passed\r\n$ ', stream: 'stdout' }] });
    if (path === '/api/tools/cli/jobs') return Response.json({ jobs: [] });
    if ((init?.method || input.method || 'GET') !== 'GET') return Response.json({ error: 'Read-only review' }, { status: 403 });

    if (path === '/api/tools/authorization' && !url.searchParams.has('chatId') && url.searchParams.get('projectDir') === project.path) {
      return Response.json({ mcp });
    }
    if (path === '/api/settings' || path === '/api/settings/resolved') {
      const body = await (await original(input, init)).json();
      Object.assign(body.app || body.resolved, { projects, providers, models });
      return Response.json(body);
    }
    if (path === '/api/chats') {
      const list = url.searchParams.get('projectDir') === project.path ? chats : [];
      return Response.json({ chats: list, total: list.length });
    }
    if (path === '/api/chats/review1') return Response.json({ chat: chats[1] });
    if (path === '/api/chats/review1/messages') return Response.json({ messages: messages.map((m, seq) => ({ ...m, seq, ts: Date.now() })), nextSeq: messages.length, base: 0 });
    if (path === '/api/hooks/project' && location.hash.startsWith('#/chat/review1?')) return Response.json({
      hash: 'review', trusted: false, hooks: [{ id: 'check', event: 'turn.end', handler: { kind: 'command', command: 'node check.js' } }]
    });
    if (path === '/api/extensions/context' && url.searchParams.get('chatId') === 'review1') return Response.json({
      entries: [{ key: 'summary', title: 'Review', text: long }]
    });
    if (path === '/api/chats/review1/runs') return Response.json({ runs: [{ seq: 0, run: 1, ts: Date.now() }] });
    if (path === '/api/chats/review1/run') return Response.json({ scheduledRuns: 1, run: {
      kind: 'recurring', status: 'running', goal: long, turnsUsed: 0,
      schedule: { text: 'Every 15m', nextAt: new Date(Date.now() + 360000).toISOString(), prompt: long }
    } });
    if (path === '/api/chats/review1/webhook') return Response.json({ webhook: {
      method: 'POST', path: '/hook/' + long, prompt: long, callCount: 0
    } });
    if (path === '/api/chats/review1/hooks') return Response.json({ hooks: ['active', 'paused'].map(status => ({
      status, createdBy: 'model', hook: { id: status, name: long, ...(status === 'active' ? { event: 'turn.end' } : { event: 'tool.before', match: { family: ['shell'], argText: 'git push.*--force' } }), note: 'Review the checkout summary on every turn.',
        handler: { kind: 'command', command: 'node scripts/review.js' } }
    })) });
    const responses = {
      '/api/projects/registered': { projects }, '/api/actions': { actions }, '/api/agents': { agents },
      ['/api/agents/' + long]: { agent: agents[0] }, '/api/prompts': { prompts }, '/api/mcp/servers': { servers },
      '/api/ai/models': { models, providers }, '/api/ai/models/live': { models }, '/api/ai/models/providers': { providers },
      '/api/projects/review/tags': { tags }, '/api/chats/review0': { chat: chats[0] },
      '/api/chats/review0/messages': { messages: messages.map((m, seq) => ({ ...m, seq, ts: Date.now() })), nextSeq: messages.length, base: 0 },
      '/api/chats/review0/artifacts': { artifacts: url.searchParams.get('prefix') ? [] : artifacts }
    };
    if (responses[path]) return Response.json(responses[path]);
    return original(input, init);
  };
}
