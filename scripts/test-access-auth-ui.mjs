// Exercise AccessAuth's real component functions with rejected fetchJson
// promises. No server or browser: a small hook harness records each render.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../frontend/src/components/AccessAuth.jsx', import.meta.url), 'utf8')
  .replace(/^import .*;$/gm, '')
  .replace(/^export /gm, '');

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function createView(name, props, fetchJson) {
  const states = [];
  let cursor = 0, first = true, nodes = [], effects = [];
  const context = vm.createContext({
    URLSearchParams,
    window: { location: { hash: '' }, isSecureContext: true },
    navigator: {},
    Icon: 'icon',
    Fragment: 'fragment',
    fetchJson,
    useState: (initial) => {
      const i = cursor++;
      if (first) states[i] = typeof initial === 'function' ? initial() : initial;
      return [states[i], (value) => { states[i] = typeof value === 'function' ? value(states[i]) : value; }];
    },
    useEffect: (effect) => { effects.push(effect); },
    h: (tag, attrs, ...children) => {
      const node = { tag, attrs: attrs || {}, children: children.flat() };
      nodes.push(node);
      return node;
    }
  });
  vm.runInContext(source + '\n;this.AccessGate = AccessGate; this.LoginView = LoginView; this.SetupView = SetupView;', context, {
    filename: 'frontend/src/components/AccessAuth.jsx'
  });

  function render(runEffects = false) {
    cursor = 0; nodes = [];
    if (runEffects) effects = [];
    const result = context[name](props);
    first = false;
    if (runEffects) effects.forEach((effect) => effect());
    return { result, nodes };
  }
  return {
    render,
    flush: () => new Promise((resolve) => setImmediate(resolve))
  };
}

const text = (node) => node.children.flat(Infinity).filter((child) => typeof child === 'string').join(' ');
const find = (nodes, predicate) => nodes.find((node) => node.tag && predicate(node));
const button = (nodes, label) => find(nodes, (node) => node.tag === 'button' && text(node).includes(label));
const input = (nodes, id) => find(nodes, (node) => node.tag === 'input' && node.attrs.id === id);
const form = (nodes) => find(nodes, (node) => node.tag === 'form' && node.attrs.class === 'access-auth__form');
const error = (nodes) => find(nodes, (node) => node.tag === 'p' && node.attrs.class === 'status' && node.attrs['data-state'] === 'error');
const submitEvent = { preventDefault() {} };

// A rejected status request must produce a useful, retryable card rather than
// leaving the protected application blank. A successful retry mounts children.
{
  const first = deferred();
  let responder = () => first.promise;
  const requests = [];
  const protectedUI = { tag: 'protected', attrs: {}, children: [] };
  const gate = createView('AccessGate', { children: protectedUI }, (url, init) => {
    requests.push({ url, init });
    return responder(url, init);
  });
  gate.render(true);
  assert.equal(requests.length, 1);
  first.reject(new Error('offline'));
  await gate.flush();
  let paint = gate.render();
  assert.match(text(error(paint.nodes)), /Could not load access status.*offline/);
  assert.equal(button(paint.nodes, 'Try again').attrs.type, 'button');

  responder = async () => ({ status: 200, body: { enabled: true, configured: true, authenticated: true, user: 'alice', passkeyCount: 0 } });
  await button(paint.nodes, 'Try again').attrs.onClick();
  paint = gate.render();
  assert.equal(paint.result, protectedUI, 'successful retry preserves protected content');
  assert.equal(requests.length, 2, 'retry requests status once more');
}

// Password login clears busy on rejection, shows the network error, and can
// still complete normally on a subsequent submit.
{
  const request = deferred();
  let responder = () => request.promise;
  let authenticated = 0;
  const view = createView('LoginView', {
    status: { user: 'alice', passkeyCount: 0 },
    onAuthenticated: () => { authenticated++; },
    onSetup() {}
  }, () => responder());
  let paint = view.render();
  const pending = form(paint.nodes).attrs.onSubmit(submitEvent);
  paint = view.render();
  assert.equal(button(paint.nodes, 'Signing in…').attrs.disabled, true);
  request.reject(new Error('offline'));
  await pending;
  paint = view.render();
  assert.equal(button(paint.nodes, 'Sign in').attrs.disabled, false, 'login busy state clears');
  assert.match(text(error(paint.nodes)), /Sign-in failed: offline/);
  assert.equal(authenticated, 0);

  responder = async () => ({ status: 200, body: {} });
  await form(paint.nodes).attrs.onSubmit(submitEvent);
  paint = view.render();
  assert.equal(authenticated, 1, 'successful login behavior is preserved');
  assert.equal(button(paint.nodes, 'Sign in').attrs.disabled, false);
  assert.equal(error(paint.nodes), undefined);
}

// Setup verification and save both recover from rejected requests. Their
// existing successful transitions (account form, then Access is ready) remain.
{
  const verification = deferred();
  let responder = () => verification.promise;
  let authenticated = 0;
  const view = createView('SetupView', {
    initialCode: 'ABCD-2345',
    status: { user: 'alice', configured: false },
    onAuthenticated: () => { authenticated++; },
    onCancel() {}
  }, () => responder());
  view.render(true);
  let paint = view.render();
  assert.equal(button(paint.nodes, 'Checking…').attrs.disabled, true);
  verification.reject(new Error('offline'));
  await view.flush();
  paint = view.render();
  assert.equal(button(paint.nodes, 'Continue').attrs.disabled, false, 'verify busy state clears');
  assert.match(text(error(paint.nodes)), /Could not check the setup code: offline/);

  responder = async () => ({ status: 200, body: { valid: true } });
  await button(paint.nodes, 'Continue').attrs.onClick();
  paint = view.render();
  assert.ok(form(paint.nodes), 'valid retry opens the account form');
  input(paint.nodes, 'setup-password').attrs.onInput({ currentTarget: { value: 'correct-horse' } });
  input(paint.nodes, 'setup-confirm').attrs.onInput({ currentTarget: { value: 'correct-horse' } });
  paint = view.render();

  const saving = deferred();
  responder = () => saving.promise;
  const pending = form(paint.nodes).attrs.onSubmit(submitEvent);
  paint = view.render();
  assert.equal(button(paint.nodes, 'Saving…').attrs.disabled, true);
  saving.reject(new Error('offline'));
  await pending;
  paint = view.render();
  assert.equal(button(paint.nodes, 'Save access').attrs.disabled, false, 'save busy state clears');
  assert.match(text(error(paint.nodes)), /Setup failed: offline/);
  assert.ok(form(paint.nodes), 'failed save leaves the account form available to retry');

  responder = async () => ({ status: 200, body: {} });
  await form(paint.nodes).attrs.onSubmit(submitEvent);
  paint = view.render();
  assert.ok(button(paint.nodes, 'Open mouaif'), 'successful save still completes setup');
  assert.match(text(find(paint.nodes, (node) => node.tag === 'p' && node.attrs.role === 'status')), /Password saved/);
  button(paint.nodes, 'Open mouaif').attrs.onClick();
  assert.equal(authenticated, 1);
}

console.log('PASS access auth UI: rejected requests show errors, clear busy, and retry successfully');
