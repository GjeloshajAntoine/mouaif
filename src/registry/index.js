'use strict';

// Unified domain registries for mouaif.
//
// Each extensible domain is a registry of named sources ordered by numeric
// priority.
// Built-in, extension, app, and project sources register through the same API:
//
//   registry.agents.registerSource('project', 30, (ctx) => [...]);
//   registry.agents.list({ projectDir });
//
// Higher priority wins when two sources contribute an item with the same key.
// Unregistering a source removes its contributions cleanly.

function createDomainRegistry({ name, keyOf, sort }) {
  if (!name || typeof name !== 'string') throw new Error('registry name is required');
  if (typeof keyOf !== 'function') throw new Error('registry keyOf must be a function');
  const sources = new Map();

  function registerSource(sourceId, priority, provider) {
    if (!sourceId || typeof sourceId !== 'string') throw new Error('sourceId is required');
    if (typeof priority !== 'number' || !Number.isFinite(priority)) throw new Error('priority must be a finite number');
    if (typeof provider !== 'function') throw new Error('provider must be a function');
    sources.set(sourceId, { id: sourceId, priority, provider });
    return () => unregisterSource(sourceId);
  }

  function unregisterSource(sourceId) {
    return sources.delete(sourceId);
  }

  function list(ctx = {}) {
    const ordered = [...sources.values()].sort((a, b) => a.priority - b.priority);
    const merged = new Map();
    for (const src of ordered) {
      const items = src.provider(ctx);
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        if (!item) continue;
        const key = keyOf(item);
        if (key === undefined || key === null || key === '') continue;
        merged.set(key, item);
      }
    }
    const out = [...merged.values()];
    return typeof sort === 'function' ? out.sort(sort) : out;
  }

  function get(key, ctx = {}) {
    if (key === undefined || key === null || key === '') return null;
    const items = list(ctx);
    return items.find((item) => keyOf(item) === key) || null;
  }

  function listSources() {
    return [...sources.values()].sort((a, b) => a.priority - b.priority).map((s) => ({ id: s.id, priority: s.priority }));
  }

  return { name, registerSource, unregisterSource, list, get, listSources };
}

const PRIORITIES = Object.freeze({
  builtin: 0,
  extension: 10,
  app: 20,
  project: 30
});

const agents = createDomainRegistry({
  name: 'agents',
  keyOf: (a) => a.name
});

const skills = createDomainRegistry({
  name: 'skills',
  keyOf: (s) => s.name,
  sort: (a, b) => a.name.localeCompare(b.name)
});

const prompts = createDomainRegistry({
  name: 'prompts',
  keyOf: (p) => p.id
});

const tools = createDomainRegistry({
  name: 'tools',
  keyOf: (t) => t.name
});

const commands = createDomainRegistry({
  name: 'commands',
  keyOf: (c) => c.command
});

// Provider type adapters are trusted server code, not saved connections.
const providers = createDomainRegistry({
  name: 'providers',
  keyOf: (p) => p.id
});

module.exports = {
  providers,
  createDomainRegistry,
  PRIORITIES,
  agents,
  skills,
  prompts,
  tools,
  commands
};
