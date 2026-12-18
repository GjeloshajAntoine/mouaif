'use strict';

// Every subagent budget and bound, declared once.
//
// Each name is a setting under `subagentLimits` (src/content/registry.js, app
// or project scope, validated on write). The table is the single definition of
// the defaults and minimums: the registry declares the fields from it, the
// Scope constructor validates a root turn's values against it, and the
// orchestrator and the Groups store read the caps from `root.limits`.
//
// Changing a default here changes the setting: there is no second copy in the
// code, the schema or the docs (the docs name the defaults once).
const LIMIT_TABLE = Object.freeze({
  // How many levels of subagents one turn may stack. 3 lets a child and a
  // grandchild delegate (root → child → grandchild → leaf); 1 turns nesting
  // off: subagents cannot start their own.
  maxDepth: Object.freeze({ min: 1, def: 3 }),
  // Cooperative groups one root tree may create, summed over its scopes.
  maxGroups: Object.freeze({ min: 1, def: 8 }),
  // Members one group may declare.
  maxGroupMembers: Object.freeze({ min: 1, def: 32 }),
  // Proposed decisions and conflicts one group may hold.
  maxDecisions: Object.freeze({ min: 1, def: 64 }),
  maxConflicts: Object.freeze({ min: 1, def: 64 }),
  // Polling calls (subagent_status / messages / group_status / read) per root.
  maxObservations: Object.freeze({ min: 1, def: 256 }),
  // Shared notes (subagent_publish) and upward conflict escalations per root.
  maxPublications: Object.freeze({ min: 1, def: 64 }),
  maxEscalations: Object.freeze({ min: 1, def: 64 }),
  // Per child: send receipts kept, and messages queued before the next round.
  maxReceipts: Object.freeze({ min: 1, def: 64 }),
  maxInbox: Object.freeze({ min: 1, def: 16 }),
  // Public polling window per child: lines kept, and characters per line.
  maxLines: Object.freeze({ min: 1, def: 128 }),
  maxLineChars: Object.freeze({ min: 1, def: 2048 }),
  // Text budgets: a subagent_send message and the group objective, proposal,
  // contract and conflict summary; one publication summary; and the final
  // answer text subagent_status returns (and a trimmed settled row keeps).
  maxTextChars: Object.freeze({ min: 1, def: 4096 }),
  maxSummaryChars: Object.freeze({ min: 1, def: 8192 }),
  maxStatusChars: Object.freeze({ min: 1, def: 16384 }),
  // Settled runs whose full result a persistent chat scope keeps; older ones
  // drop their nested transcript and keep status-sized fields (0 trims all).
  maxSettledRows: Object.freeze({ min: 0, def: 32 })
});

const LIMIT_NAMES = Object.freeze(Object.keys(LIMIT_TABLE));

// Root-tree budgets when settings omit subagentLimits.
const DEFAULT_LIMITS = Object.freeze(Object.fromEntries(
  LIMIT_NAMES.map((name) => [name, LIMIT_TABLE[name].def])
));

// Accepted integer range of each limit. The Scope constructor and the
// settings registry (src/content/registry.js, checked on write) both read
// this table, as does resolveLimits() below.
const LIMIT_RANGES = Object.freeze(Object.fromEntries(
  LIMIT_NAMES.map((name) => [name, Object.freeze({ min: LIMIT_TABLE[name].min })])
));

const validLimit = (name, value) => Number.isInteger(value) && value >= LIMIT_RANGES[name].min;

// resolveLimits(stored) -> { limits, invalid }
//
// The limits a root turn runs with, from a stored `subagentLimits` value that
// may have been edited by hand. A missing field takes its default; a field
// that is not an integer in range also takes its default and is listed in
// `invalid` ({ name, value, fallback }) so the caller can warn. Never throws:
// a bad project file must not fail turns that never delegate.
function resolveLimits(stored) {
  const source = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
  const limits = {};
  const invalid = [];
  if (stored != null && source !== stored) invalid.push({ name: 'subagentLimits', value: stored, fallback: { ...DEFAULT_LIMITS } });
  for (const name of LIMIT_NAMES) {
    const value = source[name];
    if (value === undefined || value === null) limits[name] = DEFAULT_LIMITS[name];
    else if (validLimit(name, value)) limits[name] = value;
    else {
      limits[name] = DEFAULT_LIMITS[name];
      invalid.push({ name, value, fallback: DEFAULT_LIMITS[name] });
    }
  }
  return { limits, invalid };
}

module.exports = {
  LIMIT_TABLE,
  LIMIT_NAMES,
  DEFAULT_LIMITS,
  LIMIT_RANGES,
  validLimit,
  resolveLimits
};
