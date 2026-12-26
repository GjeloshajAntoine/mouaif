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
  const chats = Array.from({ length: 12 }, (_, i) => ({
    ...model, id: 'review' + i, title: i ? `Review ${i}` : long, createdAt: new Date().toISOString(),
    draftSnippet: i === 1 ? 'An unfinished message' : '', messageCount: i ? 0 : 84
  }));
  const messages = Array.from({ length: 80 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user', content: `Example ${i}: verify the checkout summary on a phone.`
  }));
  const tool = { role: 'tool', name: 'read_file', toolCallId: 'review-call' };
  messages.push(
    { role: 'user', content: 'Check the greeting and compare the results.' },
    { ...tool, phase: 'call', args: { path: 'src/greeting.js' }, content: '{}' },
    { ...tool, phase: 'result', ok: true, content: JSON.stringify({ relPath: 'src/greeting.js', body: 'Hello, world!' }) },
    { ...model, role: 'assistant', usage: { promptTokens: 840, completionTokens: 56 },
      content: `**Review complete**\n\n| Check | Result |\n| --- | --- |\n| Greeting | Passed |\n\n\`\`\`js\nconst name = '${long}';\n\`\`\`` }
  );
  const agents = [{ ...model, name: long, content: 'Check the release notes.', tools: ['read_file'] }];
  const actions = [
    { id: 'review', label: long, kind: 'cli', command: 'node --test' },
    { id: 'report', label: 'Report', kind: 'mcp', serverId: 'review', toolName: 'report' }
  ];
  const prompts = [{ id: 'review', title: long, content: 'Review the mobile layout.', scope: 'project' }];
  const servers = [{ id: 'review', name: long, enabled: false, scope: 'project', transport: 'stdio', command: 'example' }];
  const artifacts = [{ name: long + '.md', kind: 'text', size: 800, createdBy: 'agent', description: 'Mobile test results' }];
  let tags = { 'src/greeting.js': { tags: ['greeting', 'public'], includeInChat: true, excerpt: { start: 1, end: 3 } },
    'missing.js': { tags: ['legacy'], includeInChat: false } };
  window.fetch = async (input, init) => {
    const url = new URL(input.url || input, location.href);
    const path = url.pathname;
    if (!path.startsWith('/api/')) return original(input, init);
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
    if (path === '/api/settings' || path === '/api/settings/resolved') {
      const body = await (await original(input, init)).json();
      Object.assign(body.app || body.resolved, { projects, providers, models });
      return Response.json(body);
    }
    if (path === '/api/chats') {
      const list = url.searchParams.get('projectDir') === project.path ? chats : [];
      return Response.json({ chats: list, total: list.length });
    }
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
