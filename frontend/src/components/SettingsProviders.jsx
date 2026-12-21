// mouaif web — SettingsProvidersView, SettingsProviderNewView + SettingsProviderEditView
import { h, Fragment } from 'preact';
import { confirmAction } from './ActionConfirmation.jsx';
import { useEffect, useRef, useState } from 'preact/hooks';
import { fetchJson, loadApp, saveApp, appProviders, loadAccounts, loadCodexRuntime, codexAccountLabel, codexAccountStatus, codexTransferEligible, codexLocalRuntime, checkConnection, providerDef, connectionType, authNsForProvider } from '../api.js';
import { baseUrlProblem, keyIsRequired, providerChoice, uniqueName } from '../providerChoices.js';
import { back, replace } from '../router.js';
import { SettingsProviderPicker } from './SettingsProviderPicker.jsx';
import { addCliModelRow, cliModelPayload, cliModelRows, removeCliModelRow, updateCliModelRow } from './settings/cliProviderModels.js';

const HEALTH_STATE = { ok: 'success', error: 'error' };
const CODEX_FLOW_KEY = 'codexRemoteFlow';

// A remote ChatGPT sign-in keeps its attempt across page loads: the user signs
// in on another device and returns to paste the callback URL. Only the public
// flow fields are stored — never a state, nonce, verifier, code or token.
function readStoredCodexFlow() {
  try {
    const raw = window.sessionStorage.getItem(CODEX_FLOW_KEY);
    if (!raw) return null;
    // Drop legacy records containing the authorization URL before restoring
    // only the two fields needed to complete the paste on this tab.
    window.sessionStorage.removeItem(CODEX_FLOW_KEY);
    const { flowId, expiresAt } = JSON.parse(raw);
    if (typeof flowId !== 'string' || !flowId || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return null;
    const flow = { flowId, expiresAt, remote: true };
    storeCodexFlow(flow);
    return flow;
  } catch { return null; }
}

function storeCodexFlow(flow) {
  try {
    if (!flow || !flow.remote) window.sessionStorage.removeItem(CODEX_FLOW_KEY);
    else window.sessionStorage.setItem(CODEX_FLOW_KEY, JSON.stringify({ flowId: flow.flowId, expiresAt: flow.expiresAt }));
  } catch { /* private mode: the attempt still works until the page unloads */ }
}

export function SettingsProvidersView() {
  const [list, setList] = useState(null);
  const [health, setHealth] = useState({});
  const [loadError, setLoadError] = useState('');
  const alive = useRef(true);

  async function load() {
    try {
      await loadApp({ force: true });
    } catch (e) {
      setLoadError('Couldn\'t load providers: ' + e.message);
      return;
    }
    const providers = appProviders();
    setList(providers);
    // Rows appear at once and each fills in its own status as the answer arrives.
    for (const connection of providers) {
      checkConnection(connection).then((result) => {
        if (alive.current) setHealth((all) => ({ ...all, [connection.id]: result }));
      });
    }
  }

  useEffect(() => {
    load();
    return () => { alive.current = false; };
  }, []);

  return h(Fragment, null,
    h('div', { class: 'view-head' },
      h('a', { href: '#/settings', class: 'view-back', 'aria-label': 'Back to settings' }, '←'),
      h('h2', { class: 'view-title' }, 'Providers'),
      h('a', { href: '#/settings/providers/new', class: 'page-bar__add tap-target' }, '+ Add provider')
    ),
    // The scroll container. Flush routes (no tab bar) only scroll when
    // <main> has a single root <section> child — `.app__main--flush >
    // section` is the rule that turns it into the internal scroll
    // container. A bare Fragment left a long provider list clipped with
    // no way to reach it.
    h('section', null,
    h('p', { class: 'hint hint--compact' }, 'All your projects share these. Keys stay on the computer running mouaif.'),
    h('ul', { class: 'providers__list', 'aria-label': 'Configured providers' },
      list === null ? null :
      list.length === 0 ? h('li', { class: 'providers__empty' }, 'No providers yet. Add one to start chatting.') :
      list.map(p => {
        const type = connectionType(p);
        const def = providerDef(type);
        const name = p.name || (def && def.label) || p.id;
        const result = health[p.id];
        const bits = [];
        // Tells apart two unnamed connections of the same type.
        if (!p.name && p.id !== type) bits.push(p.id);
        if (p.baseUrl && p.baseUrl !== (def && def.defaultBaseUrl)) bits.push(p.baseUrl);
        if (type === 'cli') bits.push((Array.isArray(p.models) ? p.models.length : 0) + (p.models?.length === 1 ? ' model' : ' models'));
        if (p.auth === 'oauth' && p.oauthAccount) bits.push(type === 'codex' ? codexAccountLabel(p.oauthAccount) : p.oauthAccount);
        if (p.hasApiKey) bits.push('API key: ••••••••');
        return h('li', { class: 'provider-row', key: p.id },
          h('a', { class: 'provider-row__main', href: '#/settings/providers/' + encodeURIComponent(p.id) },
            h('div', { class: 'provider-row__body' },
              h('div', { class: 'provider-row__name' }, name),
              bits.length ? h('div', { class: 'provider-row__meta' }, bits.join('  ·  ')) : null,
              h('div', { class: 'status provider-row__health', 'data-state': result ? HEALTH_STATE[result.state] : undefined }, result ? result.text : 'Checking…')
            ),
            h('div', { class: 'provider-row__chev' }, '›')
          )
        );
      })
    ),
    h('div', { class: 'status list-status', 'data-state': loadError ? 'error' : undefined, 'aria-live': 'polite' }, loadError)
    )
  );
}

// #/settings/providers/new asks how to connect. With a choice in the route it
// opens that choice's form; `key` gives each choice its own form state, so
// nothing typed for one provider can reach another.
export function SettingsProviderNewView({ type }) {
  return providerChoice(type)
    ? h(SettingsProviderEditView, { key: type, type })
    : h(SettingsProviderPicker);
}

export function SettingsProviderEditView(props) {
  // `id` is the connection being edited ('' when adding one). `choice` is what
  // was picked when adding. `currentId` is the connection's type, which picks
  // its sign-in flow and account list.
  const id = props.id || '';
  const choice = id ? null : providerChoice(props.type);
  const initialType = () => {
    if (!id) return choice ? choice.type : '';
    const known = appProviders().find(p => p && p.id === id);
    return known ? connectionType(known) : id;
  };
  const startingUrl = (pid) => {
    if (pid === 'codex') return providerDef('codex').defaultBaseUrl;
    if (choice && choice.baseUrl !== undefined) return choice.baseUrl;
    const d = providerDef(pid);
    return (d && d.defaultBaseUrl) || '';
  };

  const [currentId, setCurrentId] = useState(initialType);
  const [current, setCurrent] = useState(null);

  const reservedFor = (pid) => { const d = providerDef(pid); return !!(d && d.reserved); };
  const [authMode, setAuthMode] = useState(() => choice ? choice.auth : (reservedFor(initialType()) ? 'oauth' : 'apikey'));
  const [baseUrlVal, setBaseUrlVal] = useState(() => startingUrl(initialType()));

  const [nameVal, setNameVal] = useState('');
  const [commandValue, setCommandValue] = useState('');
  const [cliModels, setCliModels] = useState([]);
  const [apiKeyValue, setApiKeyValue] = useState('');
  const [oauthAccountVal, setOauthAccountVal] = useState('');
  const [copilotClientIdVal, setCopilotClientIdVal] = useState('');

  const [isSaving, setIsSaving] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);

  const [statusMsg, setStatusMsg] = useState('');
  const [statusType, setStatusType] = useState('');
  // The id names no saved connection (an old #/settings/copilot link, or one
  // deleted in another tab): show that instead of a form whose Save, Test
  // and Delete have nothing to act on.
  const [missing, setMissing] = useState(false);

  const [signInStatusMsg, setSignInStatusMsg] = useState('');
  const [signInStatusType, setSignInStatusType] = useState('');

  const [copilotStatusMsg, setCopilotStatusMsg] = useState('');
  const [copilotStatusType, setCopilotStatusType] = useState('');

  const [accountsMap, setAccountsMap] = useState({});
  const [codexRuntime, setCodexRuntime] = useState(null);
  const [codexRuntimeError, setCodexRuntimeError] = useState('');
  const [transferPassphrase, setTransferPassphrase] = useState('');
  const [transferFile, setTransferFile] = useState(null);
  const [transferBusy, setTransferBusy] = useState(false);
  const [transferStatus, setTransferStatus] = useState('');
  const [transferStatusType, setTransferStatusType] = useState('');
  const transferFileRef = useRef(null);
  const [health, setHealth] = useState(null);
  const [isChecking, setIsChecking] = useState(false);

  // A sign-in can finish long after it started, so it reads these rather than
  // the values from when it began, and stops if you have left the form.
  const alive = useRef(true);
  const latest = useRef({});
  latest.current = { name: nameVal, baseUrl: baseUrlVal, key: apiKeyValue, command: commandValue, models: cliModels };
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      // Do not retain credential-transfer material after leaving the form.
      setTransferPassphrase('');
      setTransferFile(null);
    };
  }, []);

  async function runCheck(connection, { force = false } = {}) {
    setIsChecking(true);
    const result = await checkConnection(connection, { force });
    if (!alive.current) return result;
    setHealth(result);
    setIsChecking(false);
    return result;
  }

  async function load() {
    let app;
    let nextAccounts;
    try {
      app = await loadApp({ force: true });
      nextAccounts = await loadAccounts({ force: true });
      setAccountsMap(nextAccounts);
      if ((id ? connectionType(appProviders().find(p => p && p.id === id)) : currentId) === 'codex' || (!id && choice && choice.type === 'codex')) {
      try {
      setCodexRuntime(await loadCodexRuntime({ force: true }));
      setCodexRuntimeError('');
      } catch (e) {
      // Unknown deployment capabilities fail closed to protected transfer,
      // never to a callback on the browser's own loopback interface.
      setCodexRuntime(null);
      setCodexRuntimeError('Local sign-in availability could not be confirmed. Use protected transfer or try again.');
      }
      }
    } catch (e) {
      setStatusMsg('Couldn\'t load this provider: ' + e.message);
      setStatusType('error');
      return;
    }
    const found = id ? appProviders().find(p => p && p.id === id) : null;
    if (id && !found) {
      setMissing(true);
      return;
    }
    setMissing(false);
    setCurrent(found || null);
    const pid = found ? connectionType(found) : currentId;
    setCurrentId(pid);
    setNameVal((found && found.name) || '');

    if (app && app.app && app.app.githubCopilot && app.app.githubCopilot.clientId) {
      setCopilotClientIdVal(app.app.githubCopilot.clientId);
    } else {
      setCopilotClientIdVal('');
    }

    setAuthMode(choice ? choice.auth : resolveAuthMode(pid, found));
    setBaseUrlVal(pid === 'codex' ? startingUrl(pid) : ((found && found.baseUrl) || startingUrl(pid)));

    syncOauthAccount(pid, nextAccounts, found);
    setCommandValue('');
    setCliModels(cliModelRows(found && found.models));
    setApiKeyValue('');

    setStatusMsg('');
    setStatusType('');
    setTransferPassphrase('');
    setTransferFile(null);
    setTransferStatus('');
    setTransferStatusType('');
    if (found) runCheck(found);
  }

  const oauthCapable = (pid) => { const d = providerDef(pid); return !!(d && (d.oauth || d.reserved)); };

  function resolveAuthMode(pid, record) {
    if (reservedFor(pid)) return 'oauth';
    if (record && connectionType(record) === pid && record.auth === 'oauth' && oauthCapable(pid)) return 'oauth';
    return 'apikey';
  }

  function syncOauthAccount(pid = currentId, accs = accountsMap, record = current) {
    const list = accs[authNsForProvider(pid)] || [];
    const saved = (record && record.oauthAccount) || '';
    if (pid === 'codex') {
      // Legacy and consent-declined accounts stay visible below, but neither
      // is silently selected as an inference-ready account.
      const official = list.filter((account) => {
        const status = codexAccountStatus(account, accs);
        return status.detail && status.state !== 'legacy';
      });
      const ready = official.filter((account) => codexAccountStatus(account, accs).usable);
      if (saved && codexAccountStatus(saved, accs).usable) setOauthAccountVal(saved);
      else setOauthAccountVal(ready.length === 1 ? ready[0] : '');
      return;
    }
    if (saved && list.includes(saved)) setOauthAccountVal(saved);
    else setOauthAccountVal(list.length === 1 ? list[0] : '');
  }

  // Signing in when adding is the whole job, so it creates the connection. When
  // editing, the rest of the form may have unsaved changes, so Save stays yours.
  // A consent-declined Codex sign-in never reaches either path: retain the
  // validated account in the status list without changing connection selection.
  function finishSignIn(account, planEnabled) {
    const shown = codexAccountStatus(account, accountsMap).displayName || account;
    if (currentId === 'codex' && planEnabled !== true) {
      setSignInStatusMsg('Signed in as ' + shown + ', but ChatGPT plan usage is disabled. The sign-in is saved; this connection was not changed. Enable plan usage to use it for inference, or add a separate OpenAI API key.');
      setSignInStatusType('error');
      return;
    }
    if (id) {
      setSignInStatusMsg('Signed in as ' + shown + '. Tap Save to use this account.');
      setSignInStatusType('success');
      return;
    }
    setSignInStatusMsg('Signed in as ' + shown + '.');
    setSignInStatusType('success');
    save({ account });
  }

  async function startSignIn(options = {}) {
    // Preact also supplies the click event; only an explicit options object
    // may alter the ordinary OAuth request.
    const enablePlan = options && options.enablePlan === true;
    const provider = currentId;
    const def = providerDef(provider);
    if (!def) { setSignInStatusMsg('Unknown provider.'); setSignInStatusType('error'); return; }
    if (!oauthCapable(provider)) {
      setSignInStatusMsg(def.label + ' doesn\'t offer sign-in. Use an API key.');
      setSignInStatusType('error');
      return;
    }
    if (provider === 'codex') return startCodexSignIn({ enablePlan, account: options.account || '' });
    setSignInStatusMsg('Starting sign-in…');
    setSignInStatusType('busy');
    let r;
    try {
      r = await fetchJson('/api/auth/sign-in/' + encodeURIComponent(provider), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ redirectUri: new URL('/oauth/callback', window.location.href).toString() })
      });
    } catch (err) { setSignInStatusMsg('Network error. Try again.'); setSignInStatusType('error'); return; }
    if (r.status !== 200) { setSignInStatusMsg('Sign-in failed: ' + ((r.body && r.body.error) || 'HTTP ' + r.status)); setSignInStatusType('error'); return; }
    const authorizeUrl = r.body.authorizeUrl;

    let completedAccount = '';
    let win;
    const onCompletion = (event) => {
    if (event.origin !== window.location.origin || event.source !== win) return;
    const data = event.data;
    if (data?.type === 'mouaif:oauth-complete' && data.state === r.body.state && typeof data.account === 'string') {
      completedAccount = data.account;
    }
    };
    window.addEventListener('message', onCompletion);
    win = window.open(authorizeUrl, '_blank');
    if (!win) {
      window.removeEventListener('message', onCompletion);
      try { sessionStorage.setItem('oauthPending', JSON.stringify({ provider, connection: id, choice: props.type, started: Date.now() })); } catch (_) { }
      window.location.href = authorizeUrl;
      return;
    }
    setSignInStatusMsg('Waiting for you to finish signing in with ' + def.label + '…');
    setSignInStatusType('busy');

    const before = new Set((accountsMap[authNsForProvider(provider)] || []).slice());
    const start = Date.now();
    try {
    while (Date.now() - start < 5 * 60 * 1000) {
      await new Promise(r => setTimeout(r, 1500));
      if (!alive.current) return;
      try {
      const next = await loadAccounts({ force: true });
      if (!alive.current) return;
      setAccountsMap(next);
      const list = (next[authNsForProvider(provider)] || []);
      const fresh = list.filter(a => !before.has(a));
      const account = completedAccount || fresh[0];
      if (account && list.includes(account)) {
        setOauthAccountVal(account);
        finishSignIn(account);
        return;
      }
      } catch { /* keep polling */ }
    }
    } finally {
    window.removeEventListener('message', onCompletion);
    }
    setSignInStatusMsg('Sign-in timed out. Start it again.');
    setSignInStatusType('error');
  }

  // Official Sign in with ChatGPT uses a short-lived loopback listener owned
  // by the server. The browser must be on that same machine: a remote VM's
  // 127.0.0.1 is not the browser user's 127.0.0.1.
  const [codexFlow, setCodexFlow] = useState(null);
  const [codexStarting, setCodexStarting] = useState(false);
  const [codexCallbackUrl, setCodexCallbackUrl] = useState('');
  const [codexCompleting, setCodexCompleting] = useState(false);
  const codexFlowRef = useRef(null);
  // A remote attempt must outlive this page: the user signs in on another tab
  // or a phone Safari reload, then comes back to paste the callback URL.
  useEffect(() => {
    if (currentId !== 'codex' || codexFlowRef.current) return;
    const restoredCodexFlow = readStoredCodexFlow();
    if (!restoredCodexFlow) return;
    codexFlowRef.current = restoredCodexFlow;
    setCodexFlow(restoredCodexFlow);
    setSignInStatusMsg('Paste the address from your sign-in tab. If you need a new link, cancel and start again.');
    setSignInStatusType('busy');
  }, [currentId]);
  useEffect(() => () => {
    const flow = codexFlowRef.current;
    codexFlowRef.current = null;
    // Only a local listener belongs to this page's attempt; a remote attempt
    // stays open on the server so its pasted callback can still complete it.
    if (flow && flow.flowId && !flow.remote) fetchJson('/api/auth/sign-in/codex?flowId=' + encodeURIComponent(flow.flowId), { method: 'DELETE' }).catch(() => {});
  }, []);

  async function startCodexSignIn({ enablePlan = false, account = '' } = {}) {
    if (codexFlowRef.current || codexStarting) return;
    // Both local and remote deployments can sign in: remote gets a pasted
    // callback URL instead of a loopback listener the browser cannot reach.
    if (enablePlan && !account) {
      setSignInStatusMsg('Choose the ChatGPT account for which to enable plan usage.');
      setSignInStatusType('error');
      return;
    }
    setCodexStarting(true);
    setSignInStatusMsg(enablePlan ? 'Starting ChatGPT plan authorization…' : 'Starting ChatGPT sign-in…');
    setSignInStatusType('busy');
    let r;
    const requestBody = enablePlan
      ? { confirmPlanUsage: true, enablePlanUsage: true, account }
      : (account ? { account } : {});
    try {
      r = await fetchJson('/api/auth/sign-in/codex', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(requestBody)
      });
    } catch (_) {
      setSignInStatusMsg('Network error. Try again.'); setSignInStatusType('error'); setCodexStarting(false); return;
    }
    requestBody.confirmPlanUsage = false;
    requestBody.enablePlanUsage = false;
    if (r.status !== 200 || !r.body || !r.body.flowId || typeof r.body.authorizeUrl !== 'string') {
      if (r.status === 409 || (r.body && r.body.transferRequired)) setCodexRuntime((r.body && r.body.runtime) || { mode: 'remote', localLoopback: false });
      setSignInStatusMsg((r.body && r.body.error) || ('Sign-in failed (HTTP ' + r.status + ').'));
      setSignInStatusType('error');
      setCodexStarting(false);
      return;
    }
    const flow = { flowId: r.body.flowId, authorizeUrl: r.body.authorizeUrl, expiresAt: Number(r.body.expiresAt) || Date.now() + 10 * 60 * 1000,
    remote: r.body.mode === 'remote' || r.body.pasteRequired === true, redirectUri: r.body.redirectUri || '' };
    codexFlowRef.current = flow;
    storeCodexFlow(flow);
    setCodexFlow(flow);
    setSignInStatusMsg('');
    setSignInStatusType('');
    setCodexStarting(false);
    let win = null;
    // flowId polling is the only completion channel; no postMessage dependency.
    try { win = window.open(flow.authorizeUrl, '_blank', 'noopener,noreferrer'); } catch (_) { /* the explicit link below remains available */ }
    if (flow.remote) {
    setSignInStatusMsg('After signing in, copy the full page address from the browser and paste it below.');
    } else {
    setSignInStatusMsg(win ? 'Finish sign-in with ChatGPT, then return here.' : 'Open the ChatGPT sign-in link, then return here.');
    }
    setSignInStatusType('busy');

    while (codexFlowRef.current === flow && Date.now() < flow.expiresAt) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      if (!alive.current || codexFlowRef.current !== flow) return;
      let st;
      try { st = await fetchJson('/api/auth/sign-in/codex?flowId=' + encodeURIComponent(flow.flowId)); } catch { continue; }
      if (!alive.current || codexFlowRef.current !== flow) return;
      if (st.status === 408 || st.status === 429 || st.status >= 500) continue;
      if (st.status !== 200 || !st.body) {
        cancelCodexSignIn();
        setSignInStatusMsg((st.body && st.body.error) || 'The sign-in session was lost. Start again.');
        setSignInStatusType('error');
        return;
      }
      if (st.body.status === 'pending') continue;
      codexFlowRef.current = null;
      storeCodexFlow(null);
      setCodexFlow(null);
      if (st.body.status === 'ok' && st.body.account) {
        try {
          const next = await loadAccounts({ force: true });
          if (alive.current) setAccountsMap(next);
        } catch { /* the status response still says whether plan usage was granted */ }
        if (!alive.current) return;
        const enabled = st.body.planEnabled === true;
        if (enabled) setOauthAccountVal(st.body.account);
        finishSignIn(st.body.account, enabled);
      } else {
        setSignInStatusMsg(st.body.error || ('ChatGPT sign-in ' + (st.body.status || 'failed') + '. Start again.'));
        setSignInStatusType('error');
      }
      return;
    }
    if (codexFlowRef.current === flow) {
      cancelCodexSignIn();
      setSignInStatusMsg('Sign-in timed out. Start it again.');
      setSignInStatusType('error');
    }
  }

  function cancelCodexSignIn() {
    const flow = codexFlowRef.current;
    codexFlowRef.current = null;
    storeCodexFlow(null);
    setCodexFlow(null);
    setCodexStarting(false);
    setSignInStatusMsg('');
    setSignInStatusType('');
    setCodexCallbackUrl('');
    if (flow && flow.flowId) fetchJson('/api/auth/sign-in/codex?flowId=' + encodeURIComponent(flow.flowId), { method: 'DELETE' }).catch(() => {});
  }

  // Remote deployments: complete the attempt from the callback URL the browser
  // ended on after the user signed in on their own machine.
  async function completeCodexSignIn() {
    const flow = codexFlowRef.current;
    if (!flow || !flow.flowId || codexCompleting) return;
    if (!codexCallbackUrl.trim()) {
      setSignInStatusMsg('Paste the full callback address from your browser first.');
      setSignInStatusType('error');
      return;
    }
    setCodexCompleting(true);
    setSignInStatusMsg('Completing ChatGPT sign-in…');
    setSignInStatusType('busy');
    let r;
    try {
      r = await fetchJson('/api/auth/sign-in/codex/complete', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ flowId: flow.flowId, callbackUrl: codexCallbackUrl.trim() })
      });
    } catch (_) {
      setCodexCompleting(false);
      setSignInStatusMsg('Network error. Try again.');
      setSignInStatusType('error');
      return;
    }
    setCodexCompleting(false);
    setCodexCallbackUrl('');
    if (r.status !== 200 || !r.body || r.body.ok !== true || !r.body.account) {
      setSignInStatusMsg((r.body && r.body.error) || 'ChatGPT sign-in failed. Start again.');
      setSignInStatusType('error');
      return;
    }
    const remaining = codexFlowRef.current;
    codexFlowRef.current = null;
    storeCodexFlow(null);
    setCodexFlow(null);
    void remaining;
    try {
      const next = await loadAccounts({ force: true });
      if (alive.current) setAccountsMap(next);
    } catch { /* the completion response still says whether plan usage was granted */ }
    if (!alive.current) return;
    const enabled = r.body.planEnabled === true;
    if (enabled) setOauthAccountVal(r.body.account);
    finishSignIn(r.body.account, enabled);
  }

  async function enableCodexPlan(accountOverride = '') {
    const account = typeof accountOverride === 'string' && accountOverride ? accountOverride : oauthAccountVal;
    if (!account || !await confirmAction('Enable ChatGPT plan usage', 'Authorize mouaif to use the ChatGPT plan for ' + account + '? This repeats official ChatGPT sign-in with the complete plan-usage scopes. It does not enable API billing.')) return;
    return startCodexSignIn({ enablePlan: true, account });
  }

  function transferSay(message, kind = '') {
    setTransferStatus(message);
    setTransferStatusType(kind);
  }

  async function exportCodexCredentials() {
    const account = oauthAccountVal;
    const status = codexAccountStatus(account, accountsMap);
    if (!account || status.detail?.signedOut === true || !codexTransferEligible(account, accountsMap)) {
      transferSay('Choose an official ChatGPT account with active credentials to export. Legacy or signed-out accounts require reauthentication.', 'error'); return;
    }
    if (transferPassphrase.length < 12 || transferPassphrase.length > 256) {
      transferSay('Use a passphrase between 12 and 256 characters.', 'error'); return;
    }
    if (!await confirmAction('Export ChatGPT credentials', 'Create a protected .mouaif-chatgpt file for ' + account + '? Anyone with the file and its passphrase can use these credentials. The passphrase is not included in the file.')) return;
    setTransferBusy(true);
    transferSay('Creating protected export…', 'busy');
    const body = { account, passphrase: transferPassphrase, confirmation: 'EXPORT CHATGPT CREDENTIALS' };
    let r;
    try {
      r = await fetchJson('/api/auth/codex/export', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
      if (r.status !== 200 || !r.body || !r.body.transfer) throw new Error((r.body && r.body.error) || 'Export failed (HTTP ' + r.status + ').');
      let protectedText = JSON.stringify(r.body.transfer, null, 2);
      const blob = new Blob([protectedText], { type: r.body.contentType || 'application/vnd.mouaif-chatgpt+json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = (/\.mouaif-chatgpt$/.test(r.body.filename || '') ? r.body.filename : 'chatgpt-credentials.mouaif-chatgpt');
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 0);
      protectedText = '';
      transferSay('Protected export downloaded. Transfer it securely; the passphrase is not in the file.', 'success');
    } catch (e) {
      transferSay(e.message || 'Export failed.', 'error');
    } finally {
      body.passphrase = '';
      body.account = '';
      if (r && r.body && typeof r.body === 'object') r.body.transfer = null;
      setTransferPassphrase('');
      setTransferFile(null);
      setTransferBusy(false);
    }
  }

  async function chooseCodexTransferFile(event) {
    const input = event.currentTarget;
    const file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    setTransferFile(null);
    if (!/\.mouaif-chatgpt$/i.test(file.name)) {
      transferSay('Choose a protected .mouaif-chatgpt file.', 'error'); return;
    }
    // Match the server's 128 KiB request ceiling before allocating a second
    // large string. The server still independently enforces its own limit.
    if (!Number.isFinite(file.size) || file.size <= 0 || file.size > 128 * 1024) {
      transferSay('The protected file is empty or larger than 128 KiB. Choose the original export file.', 'error'); return;
    }
    try {
      const text = await file.text();
      if (text.length > 128 * 1024) throw new Error('The protected file is larger than 128 KiB.');
      const transfer = JSON.parse(text);
      if (!transfer || transfer.format !== 'mouaif-chatgpt' || transfer.version !== 1) throw new Error('This is not a supported protected ChatGPT transfer file.');
      setTransferFile({ name: file.name, transfer });
      transferSay('Protected file selected. Enter its passphrase and confirm the import.');
    } catch (e) {
      transferSay(e instanceof SyntaxError ? 'The selected file is not valid protected transfer JSON.' : e.message, 'error');
    }
  }

  async function importCodexCredentials() {
    if (!transferFile || !transferFile.transfer) { transferSay('Choose a protected .mouaif-chatgpt file first.', 'error'); return; }
    if (transferPassphrase.length < 12 || transferPassphrase.length > 256) {
      transferSay('Use the file passphrase (12 to 256 characters).', 'error'); return;
    }
    const selectedAccount = oauthAccountVal;
    if (selectedAccount && !codexTransferEligible(selectedAccount, accountsMap)) {
    transferSay('Choose the exact official account named in the protected file before replacing its credential, or clear the selection to import a new account.', 'error'); return;
    }
    if (!await confirmAction('Import ChatGPT credentials', selectedAccount
    ? 'Decrypt and import ' + transferFile.name + ' into this mouaif server, replacing credentials only if the file is for ' + selectedAccount + '? This does not change provider billing.'
    : 'Decrypt and import ' + transferFile.name + ' as a new ChatGPT account on this mouaif server? Existing accounts are not replaced and provider billing does not change.')) return;
    setTransferBusy(true);
    transferSay('Decrypting and importing…', 'busy');
    const body = { transfer: transferFile.transfer, passphrase: transferPassphrase, confirmation: 'IMPORT CHATGPT CREDENTIALS' };
    // The server requires the exact account label to authorize replacement.
    // It validates this against the decrypted file; a mismatch is refused.
    if (selectedAccount) body.account = selectedAccount;
    try {
      const r = await fetchJson('/api/auth/codex/import', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
      if (r.status !== 200) throw new Error((r.body && r.body.error) || 'Import failed (HTTP ' + r.status + ').');
      const next = await loadAccounts({ force: true });
      if (alive.current) {
        setAccountsMap(next);
        if (r.body.planEnabled === true) setOauthAccountVal(r.body.account || '');
      }
      transferSay('Imported ' + (r.body.account || 'ChatGPT account') + '. ChatGPT plan usage is ' + (r.body.planEnabled ? 'enabled.' : 'disabled; enable it before inference.'), r.body.planEnabled ? 'success' : 'error');
    } catch (e) {
      transferSay(e.message || 'Import failed.', 'error');
    } finally {
      body.passphrase = '';
      body.transfer = null;
      setTransferPassphrase('');
      setTransferFile(null);
      if (transferFileRef.current) transferFileRef.current.value = '';
      setTransferBusy(false);
    }
  }

  async function revokeCodexCredentials() {
    const account = oauthAccountVal;
    if (!account || !await confirmAction('Revoke ChatGPT access', 'Revoke mouaif’s access for ' + account + ' at ChatGPT and remove its local tokens? The non-secret account mapping is retained. This does not delete the provider connection or switch billing.')) return;
    setTransferBusy(true);
    transferSay('Revoking ChatGPT access…', 'busy');
    let r = null;
    let requestFailed = false;
    try {
      r = await fetchJson('/api/auth/codex/revoke', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account, confirmation: 'REVOKE CHATGPT ACCESS' })
      });
    } catch (_) {
      requestFailed = true;
    }
    // Refresh even after a network error or a remote-revocation failure: the
    // server may already have removed local tokens, and the UI must not claim
    // that remote revocation succeeded when its outcome is unknown.
    try {
      const next = await loadAccounts({ force: true });
      if (alive.current) {
        setAccountsMap(next);
        // A network failure may mean local sign-out never happened. Keep the
        // account selected if the refreshed server status says it is still ready.
        setOauthAccountVal(codexAccountStatus(account, next).usable ? account : '');
      }
      } catch { /* retain the last non-secret account snapshot */ }
    if (requestFailed) {
      transferSay('Could not confirm revocation. Network failed before a response; remote access may still be active. Check ChatGPT connected apps and try again.', 'error');
    } else if (r.status !== 200) {
      const localSignedOut = r.body && r.body.localSignedOut === true;
      transferSay((r.body && r.body.error ? r.body.error + ' ' : '') + (localSignedOut
        ? 'Local tokens were removed, but ChatGPT did not confirm remote revocation. Revoke mouaif in ChatGPT connected apps.'
        : 'Remote and local revocation could not be confirmed. Check ChatGPT connected apps and try again.'), 'error');
    } else {
      transferSay('ChatGPT access revoked and local tokens removed.', 'success');
    }
    setTransferBusy(false);
  }

  async function saveCopilotClientId() {
    const value = copilotClientIdVal.trim();
    setCopilotStatusMsg('Saving…');
    setCopilotStatusType('busy');
    try {
      await saveApp({ githubCopilot: { clientId: value || null } });
      setCopilotStatusMsg(value ? 'Saved. You can sign in now.' : 'Cleared. Using the default.');
      setCopilotStatusType('success');
    } catch (e) {
      setCopilotStatusMsg('Couldn\'t save: ' + e.message);
      setCopilotStatusType('error');
    }
  }

  function refuse(message) {
    setStatusMsg(message);
    setStatusType('error');
    setIsSaving(false);
  }

  async function save({ account: signedInAccount } = {}) {
    setIsSaving(true);
    setStatusMsg('Saving…');
    setStatusType('busy');
    const providerId = currentId;
    const def = providerDef(providerId);
    const auth = (def && def.reserved) ? 'oauth' : authMode;
    const urlRequired = !!((choice && choice.urlRequired) || !(def && def.defaultBaseUrl));
    const typed = (latest.current.baseUrl || '').trim();
    const key = (latest.current.key || '').trim();
    const command = (latest.current.command || '').trim();
    const account = (signedInAccount || oauthAccountVal).trim();
    const isCli = providerId === 'cli';
    const models = isCli ? cliModelPayload(latest.current.models || []) : null;

    if (isCli && typeof models === 'string') return refuse(models);
    if (isCli && !command && !(current && current.hasCommand)) return refuse('Enter the command that provides this model.');
    if (!isCli && !reservedFor(providerId)) {
      const problem = baseUrlProblem(typed, { required: urlRequired });
      if (problem) return refuse(problem);
    }
    // Clearing the URL returns it to the provider's own address.
    const base = providerId === 'codex' ? def.defaultBaseUrl : (typed || (def && def.defaultBaseUrl) || '');

    if (auth === 'oauth' && providerId === 'codex') {
      let accs = accountsMap;
      try { accs = await loadAccounts({ force: true }); if (alive.current) setAccountsMap(accs); }
      catch { return refuse('Couldn\'t confirm the ChatGPT account status. Try again.'); }
      const status = codexAccountStatus(account, accs);
      if (!account) return refuse('Choose an official ChatGPT account with plan usage enabled, or sign in first.');
      if (status.state === 'legacy') return refuse('This legacy ChatGPT account requires reauthentication or a protected import. It is preserved but not used.');
      if (!status.planEnabled) return refuse('ChatGPT plan usage is disabled for this account. Enable plan usage first, or add a separate OpenAI API key.');
    } else if (auth === 'oauth' && !signedInAccount) {
      let accs = accountsMap;
      try {
        accs = await loadAccounts({ force: true });
        setAccountsMap(accs);
      } catch { /* fall through */ }
      const list = accs[authNsForProvider(providerId)] || [];
      if (!list.length) return refuse('Sign in to ' + def.label + ' first.');
      if (list.length > 1 && !account) return refuse('Choose which account to use.');
    }
    if (!isCli && auth === 'apikey' && keyIsRequired(providerId, base) && !key && !(current && current.hasApiKey)) {
      return refuse('Paste your API key.');
    }
    // Adding sends only the type, so a second connection of a type gets its own
    // id instead of overwriting the first.
    const body = id ? { id, auth } : { type: providerId, auth };
    const preset = !id && choice && choice.presetName;
    const taken = appProviders().map(p => p && p.name).filter(Boolean);
    body.name = latest.current.name.trim() || (preset ? uniqueName(preset, taken) : '');
    if (base && !isCli) body.baseUrl = base;
    if (isCli) {
    if (command) body.command = command;
    body.models = models;
    }
    if (!isCli && auth === 'apikey' && key) body.apiKey = key;
    if (auth === 'oauth' && account) body.oauthAccount = account;
    let r;
    try {
      r = await fetchJson('/api/settings/app/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
    } catch (err) { return refuse('Network error. Try again.'); }
    if (r.status !== 200) return refuse('Couldn\'t save: ' + ((r.body && r.body.error) || 'HTTP ' + r.status));

    // A provider that can't be used shouldn't look finished. It stays saved, and
    // you land on its edit form with the reason, so fixing it can't add a duplicate.
    const saved = r.body.provider;
    setStatusMsg('Checking the connection…');
    setStatusType('busy');
    const result = await runCheck(saved, { force: true });
    if (!alive.current) return;
    setIsSaving(false);
    if (result.state === 'error') {
      if (!id) { replace('settings/providers/' + encodeURIComponent(saved.id)); return; }
      setCurrent(saved);
      setApiKeyValue('');
      setStatusMsg('');
      setStatusType('');
      return;
    }
    back('settings/providers');
  }

  async function deleteProvider() {
    if (!id) return;
    if (!await confirmAction('Delete provider', 'Delete provider "' + ((current && current.name) || id) + '"? Models in your projects that use it will stop working until you add it again.')) return;
    setIsDeleting(true);
    setStatusMsg('Deleting…');
    setStatusType('busy');
    let r;
    try {
      r = await fetchJson('/api/settings/app/providers/' + encodeURIComponent(id), { method: 'DELETE' });
    } catch (err) { setStatusMsg('Network error. Try again.'); setStatusType('error'); setIsDeleting(false); return; }
    if (r.status !== 200) { setStatusMsg('Couldn\'t delete (HTTP ' + r.status + ').'); setStatusType('error'); setIsDeleting(false); return; }
    back('settings/providers');
  }

  useEffect(() => { load(); }, [id, props.type]);
  useEffect(() => {
    setCurrentId(initialType());
    setCurrent(null);
    setHealth(null);
  }, [id]);

  const def = providerDef(currentId);
  const titleText = id ? ((current && current.name) || (def && def.label) || id) : (choice ? choice.label : 'Add provider');
  const reserved = !!(def && def.reserved);
  const canOAuth = oauthCapable(currentId);
  const effAuth = reserved ? 'oauth' : (canOAuth ? authMode : 'apikey');
  const accounts = accountsMap[authNsForProvider(currentId)] || [];
  const selectableAccounts = currentId === 'codex' ? accounts.filter((account) =>
    codexTransferEligible(account, accountsMap)) : accounts;
  const codexAccounts = currentId === 'codex' ? accounts.map((account) => codexAccountStatus(account, accountsMap)) : [];
  const selectedCodexAccount = currentId === 'codex' ? codexAccountStatus(oauthAccountVal, accountsMap) : null;
  const hasAccounts = selectableAccounts.length > 0;
  const hintText = (choice && choice.hint) || (def && def.hint) || '';
  // An empty address falls back to the default, unless this choice has you give one.
  const keyRequired = keyIsRequired(currentId, baseUrlVal || (choice && choice.urlRequired ? '' : (def && def.defaultBaseUrl)));
  const signInButtonClass = hasAccounts ? 'btn' : 'btn btn--primary';
  // Nothing to submit until there is an account: signing in is the action.
  const disabled = !!def?.disabled;
  const showSubmit = !disabled && (!!id || effAuth !== 'oauth' || hasAccounts) && !(currentId === 'codex' && !selectedCodexAccount?.usable);

  const nameRow = h('div', { class: 'row' },
    h('label', { class: 'label', for: 'sp-name' }, 'Name (optional)'),
    h('input', { class: 'input', id: 'sp-name', type: 'text', maxLength: 80, autocomplete: 'off',
      placeholder: (choice && choice.presetName) || (def && def.label) || 'e.g. Work account',
      value: nameVal, onInput: (e) => setNameVal(e.target.value) })
  );
  const isCli = currentId === 'cli';
  const commandRow = isCli ? h('div', { class: 'row' },
    h('label', { class: 'label', for: 'sp-command' }, current && current.hasCommand ? 'Command · registered' : 'Command'),
    current && current.hasCommand
      ? h('p', { class: 'hint hint--compact' }, 'A command is registered and is never shown. Enter a new one to replace it; leave empty to keep it.')
      : null,
    h('input', { class: 'input', id: 'sp-command', type: 'text', autocomplete: 'off', autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false',
      placeholder: 'node /absolute/path/to/adapter.js --model local',
      value: commandValue, onInput: (e) => setCommandValue(e.target.value) }),
    h('p', { class: 'hint hint--compact' }, 'Executable plus arguments. Quotes group arguments; no shell, pipes, or substitution. Runs only when a chat uses this provider.')
  ) : null;
  const cliModelsRow = isCli ? h('fieldset', { class: 'row cli-provider__models' },
    h('legend', { class: 'label' }, 'Chat models'),
    h('p', { class: 'hint hint--compact' }, 'Declare the model ids this command accepts. They appear in the existing model picker without running the command.'),
    cliModels.map((row, index) => h('div', { class: 'cli-provider__model', key: row.key },
      h('div', { class: 'cli-provider__model-fields' },
        h('label', { class: 'label', for: 'sp-model-id-' + row.key }, 'Model id'),
        h('input', { class: 'input', id: 'sp-model-id-' + row.key, type: 'text', maxLength: 200, autocomplete: 'off',
          value: row.id, onInput: (e) => setCliModels((rows) => updateCliModelRow(rows, row.key, 'id', e.target.value)) }),
        h('label', { class: 'label', for: 'sp-model-label-' + row.key }, 'Label (optional)'),
        h('input', { class: 'input', id: 'sp-model-label-' + row.key, type: 'text', maxLength: 200, autocomplete: 'off',
          value: row.label, onInput: (e) => setCliModels((rows) => updateCliModelRow(rows, row.key, 'label', e.target.value)) }),
        h('label', { class: 'label', for: 'sp-model-context-' + row.key }, 'Context window (optional)'),
        h('input', { class: 'input', id: 'sp-model-context-' + row.key, type: 'number', min: '1', step: '1', inputmode: 'numeric',
          value: row.contextWindow, onInput: (e) => setCliModels((rows) => updateCliModelRow(rows, row.key, 'contextWindow', e.target.value)) })
      ),
      h('button', { class: 'btn cli-provider__remove', type: 'button', 'aria-label': 'Remove model ' + (index + 1),
        onClick: () => setCliModels((rows) => removeCliModelRow(rows, row.key)) }, 'Remove')
    )),
    h('button', { class: 'btn', type: 'button', disabled: cliModels.length >= 50,
      onClick: () => setCliModels((rows) => addCliModelRow(rows)) }, 'Add model')
  ) : null;
  const urlRow = reserved || isCli ? null : h('div', { class: 'row row--base' },
    h('label', { class: 'label', for: 'sp-base' }, choice && choice.local ? 'Server address' : 'API address'),
    h('input', { class: 'input', id: 'sp-base', type: 'url', autocomplete: 'off',
      placeholder: (def && (def.defaultBaseUrl || def.urlPlaceholder)) || 'https://api.example.com/v1',
      value: baseUrlVal, onInput: (e) => setBaseUrlVal(e.target.value) })
  );
  const keyRow = h('div', { class: 'row row--apikey' },
    h('label', { class: 'label', for: 'sp-key' }, current && current.hasApiKey
    ? 'API key · •••••••• (registered)'
    : (keyRequired ? 'API key' : 'API key (optional)')),
    current && current.hasApiKey
    ? h('p', { class: 'hint hint--compact' }, 'A key is registered. Paste a new key to replace it; the saved key is never shown.')
      : null,
    h('input', { class: 'input', id: 'sp-key', type: 'password', autocomplete: 'off',
      placeholder: current && current.hasApiKey ? 'Saved. Paste a new key to replace it.' : (keyRequired ? 'Paste your key' : 'Leave empty if none is needed'),
      value: apiKeyValue, onInput: (e) => setApiKeyValue(e.target.value) })
  );
  const authRow = id && canOAuth && !reserved ? h('div', { class: 'row' },
    h('label', { class: 'label', for: 'sp-auth' }, 'How to connect'),
    h('select', { class: 'input', id: 'sp-auth', value: effAuth,
      onChange: (e) => { setAuthMode(e.target.value); } },
      h('option', { value: 'apikey' }, 'API key'),
      h('option', { value: 'oauth' }, 'Sign in')
    )
  ) : null;
  const accountRow = hasAccounts || currentId === 'codex' ? h('div', { class: 'row row--oauth' },
    h('label', { class: 'label', for: 'sp-account' }, 'Account'),
    h('select', { class: 'input', id: 'sp-account', value: oauthAccountVal, onChange: (e) => setOauthAccountVal(e.target.value) },
      currentId === 'codex' || selectableAccounts.length > 1 ? h('option', { value: '', disabled: currentId !== 'codex' },
      currentId === 'codex' ? 'No account selected (import as new)' : 'Choose an account') : null,
      selectableAccounts.map((account) => {
        const status = codexAccountStatus(account, accountsMap);
        const shown = status.displayName || account;
        return h('option', { key: account, value: account },
          currentId === 'codex' && !status.planEnabled ? shown + ' — plan usage disabled' : shown);
        })
    )
  ) : null;
  const signInStatus = h('span', { class: 'status', 'data-state': signInStatusType || undefined, 'aria-live': 'polite' }, signInStatusMsg);
  const codexLocal = currentId === 'codex' && codexLocalRuntime(codexRuntime);
  const codexAccountList = currentId === 'codex' && codexAccounts.length ? h('div', { class: 'row row--oauth', 'data-testid': 'codex-account-status' },
    h('span', { class: 'label' }, 'Saved ChatGPT accounts'),
    h('ul', { class: 'providers__list' }, codexAccounts.map((status) => h('li', { key: status.account, class: 'provider-row__meta' },
      h('span', null, status.displayName || status.account || 'Unknown account'), ' · ',
      h('strong', null, status.label),
      status.state === 'legacy' ? h('span', { class: 'hint hint--compact' }, status.detail && status.detail.status === 'valid'
      ? ' Signed out or expired; reauthentication is required.'
      : ' Preserved for history; not used for inference.') : null,
      status.state === 'consent' ? h('button', { class: 'btn', type: 'button', disabled: codexStarting || transferBusy,
      onClick: () => enableCodexPlan(status.account) }, 'Enable ChatGPT plan usage') : null,
      status.detail && status.detail.status === 'valid' && status.detail.version === 2 && status.detail.needsReauthentication
      ? h('button', { class: 'btn', type: 'button', disabled: codexStarting || transferBusy,
      onClick: () => startCodexSignIn({ account: status.account }) }, 'Reauthenticate ChatGPT') : null
    )))
  ) : null;
  const codexSignInRow = currentId === 'codex' ? h(Fragment, null,
    h('div', { class: 'row row--oauth' },
      h('p', { class: 'hint hint--compact' }, codexLocal
      ? 'Local sign-in opens official ChatGPT authorization and uses a temporary callback on this computer. Signing in does not itself enable plan usage or API billing.'
      : 'Remote deployment: official ChatGPT sign-in opens on this device, then you paste the callback URL back so this server can finish it. You can also transfer a protected .mouaif-chatgpt file from a local installation. No billing setting changes automatically.'),
      codexRuntimeError ? h('p', { class: 'status', 'data-state': 'error' }, codexRuntimeError) : null,
      codexFlow ? h(Fragment, null,
      h('div', { class: 'provider-form__actions' },
      codexFlow.authorizeUrl ? h('a', { class: 'btn btn--primary', href: codexFlow.authorizeUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Open ChatGPT sign-in') : null,
      h('button', { class: 'btn', type: 'button', onClick: cancelCodexSignIn }, 'Cancel')
      ),
      codexFlow.remote ? h('div', { class: 'row' },
      h('label', { class: 'label', for: 'sp-codex-callback' }, 'Paste the callback URL from your browser'),
      h('p', { class: 'hint hint--compact' }, 'After ChatGPT returns you to a page that will not open, copy its full address (it starts with http://127.0.0.1 and contains state and code) and paste it here.'),
      h('input', { class: 'input', id: 'sp-codex-callback', type: 'url', inputMode: 'url', autocomplete: 'off',
        placeholder: 'http://127.0.0.1:54321/auth/callback?code=…&state=…',
        value: codexCallbackUrl, disabled: codexCompleting,
        onInput: (e) => setCodexCallbackUrl(e.target.value) }),
      h('div', { class: 'provider-form__actions' },
        h('button', { class: 'btn btn--primary', type: 'button', onClick: completeCodexSignIn, disabled: codexCompleting || !codexCallbackUrl.trim() }, 'Complete sign-in')
      )
      ) : null
      ) : h('div', { class: 'provider-form__actions' },
      h('button', { class: signInButtonClass, type: 'button', onClick: () => startCodexSignIn({}), disabled: codexStarting },
      hasAccounts ? 'Sign in with another ChatGPT account' : 'Sign in with ChatGPT'),
      selectedCodexAccount && selectedCodexAccount.state === 'consent' ? h('button', { class: 'btn', type: 'button', onClick: () => enableCodexPlan(), disabled: codexStarting }, 'Enable ChatGPT plan usage') : null,
      h('a', { class: 'btn', href: '#/settings/providers/new/openai' }, 'Use a separate API key')
      ),
      signInStatus
    ),
    codexAccountList,
    h('details', { class: 'provider-form__more' },
      h('summary', { class: 'label' }, 'Protected credential transfer for a remote VM'),
      h('p', { class: 'hint hint--compact' }, 'Export on the local computer and import on the remote VM. Files are encrypted with scrypt + AES-256-GCM. The passphrase stays in memory only, is sent only in the request body, and is cleared after use. The server enforces the import size limit.'),
      h('div', { class: 'row' },
        h('label', { class: 'label', for: 'sp-codex-passphrase' }, 'Transfer passphrase (12–256 characters)'),
        h('input', { class: 'input', id: 'sp-codex-passphrase', type: 'password', minLength: 12, maxLength: 256,
          autocomplete: 'new-password', value: transferPassphrase, disabled: transferBusy,
          onInput: (e) => setTransferPassphrase(e.target.value) })
      ),
      h('div', { class: 'provider-form__actions' },
        h('button', { class: 'btn', type: 'button', onClick: exportCodexCredentials, disabled: transferBusy || !oauthAccountVal }, 'Export protected file'),
        h('button', { class: 'btn', type: 'button', onClick: () => transferFileRef.current && transferFileRef.current.click(), disabled: transferBusy }, 'Choose protected import file'),
        h('button', { class: 'btn btn--primary', type: 'button', onClick: importCodexCredentials, disabled: transferBusy || !transferFile }, 'Import protected file'),
        selectedCodexAccount && selectedCodexAccount.state !== 'legacy' ? h('button', { class: 'btn btn--danger', type: 'button', onClick: revokeCodexCredentials, disabled: transferBusy }, 'Revoke ChatGPT access') : null
      ),
      h('input', { ref: transferFileRef, type: 'file', accept: '.mouaif-chatgpt,application/vnd.mouaif-chatgpt+json', hidden: true, onChange: chooseCodexTransferFile }),
      transferFile ? h('p', { class: 'hint hint--compact' }, 'Selected: ' + transferFile.name) : null,
      h('p', { class: 'status', 'data-state': transferStatusType || undefined, 'aria-live': 'polite' }, transferStatus)
    )
  ) : null;
  const signInRow = codexSignInRow || h('div', { class: 'row row--oauth' },
    h('div', { class: 'provider-form__actions' },
      h('button', { class: signInButtonClass, type: 'button', onClick: startSignIn },
        hasAccounts ? 'Sign in with another account' : 'Sign in with ' + ((def && def.signInWith) || (def && def.label) || 'this provider'))
    ),
    signInStatus
  );
  const copilotOptions = currentId === 'github-copilot' ? h('div', { class: 'row' },
    h('label', { class: 'label', for: 'sp-copilot-id' }, 'GitHub OAuth app client ID'),
    h('p', { class: 'hint hint--compact' }, 'Optional. Leave empty to use the built-in app. Your own app must have Device Flow turned on (Developer settings → OAuth Apps). For browser sign-in instead, register the callback ', h('code', null, new URL('/oauth/callback?provider=github-copilot', typeof window !== 'undefined' ? window.location.href : 'http://127.0.0.1:5732/').toString()), '.'),
    h('input', { class: 'input', id: 'sp-copilot-id', type: 'text', placeholder: 'Iv1.xxxxxxxxxxxxxxxx', autocomplete: 'off',
      value: copilotClientIdVal, onInput: (e) => setCopilotClientIdVal(e.target.value) }),
    h('div', { class: 'provider-form__actions' },
      h('button', { class: 'btn', type: 'button', onClick: saveCopilotClientId }, 'Save client ID'),
      h('button', { class: 'btn', type: 'button', onClick: startSignIn }, 'Sign in with browser')
    ),
    h('span', { class: 'status', 'data-state': copilotStatusType || undefined, 'aria-live': 'polite' }, copilotStatusMsg)
  ) : null;

  // Adding asks only for what this choice can't work without; the rest waits in
  // Advanced. Editing shows it all, because you came here to change something.
  const fields = id
    ? h(Fragment, null,
        nameRow,
        authRow,
        commandRow,
        cliModelsRow,
        urlRow,
        !isCli && (effAuth === 'apikey' ? keyRow : h(Fragment, null, accountRow, signInRow)),
        copilotOptions ? h('details', { class: 'provider-form__more' }, h('summary', { class: 'label' }, 'Advanced'), copilotOptions) : null
      )
    : h(Fragment, null,
        commandRow,
        cliModelsRow,
        choice && choice.urlFirst ? urlRow : null,
        !isCli && effAuth === 'apikey' && !(choice && choice.local) ? keyRow : null,
        !isCli && effAuth === 'oauth' ? h(Fragment, null, accountRow, signInRow) : null,
        h('details', { class: 'provider-form__more' },
          h('summary', { class: 'label' }, 'Advanced'),
          nameRow,
          choice && choice.urlFirst ? null : urlRow,
          !isCli && choice && choice.local ? keyRow : null,
          copilotOptions
        )
      );

  if (missing) {
    // An id that is also an add-provider choice (github-copilot) can be
    // set up from here; any other id only leads back to the list.
    const addChoice = providerChoice(id);
    return h(Fragment, null,
      h('div', { class: 'view-head' },
        h('a', { href: '#/settings/providers', class: 'view-back', 'aria-label': 'Back to providers' }, '←'),
        h('h2', { class: 'view-title' }, addChoice ? addChoice.label : 'Provider not found')
      ),
      h('section', null,
        h('p', { class: 'hint hint--compact' },
          addChoice ? addChoice.label + ' is not set up yet.' : 'No provider with the id ', addChoice ? null : h('code', null, id), addChoice ? null : ' is set up.'),
        h('div', { class: 'provider-form__actions provider-form__actions--submit' },
          addChoice ? h('a', { class: 'btn btn--primary', href: '#/settings/providers/new/' + addChoice.key }, 'Set up ' + addChoice.label) : null,
          h('a', { class: 'btn', href: '#/settings/providers' }, 'All providers')
        )
      )
    );
  }

  return h(Fragment, null,
    h('div', { class: 'view-head' },
      h('a', { href: id ? '#/settings/providers' : '#/settings/providers/new', class: 'view-back', 'aria-label': id ? 'Back to providers' : 'Back to the provider list' }, '←'),
      h('h2', { class: 'view-title' }, titleText)
    ),
    h('section', null,
      id && def ? h('p', { class: 'hint hint--compact' }, def.label + ' · id ', h('code', null, id)) : null,
      hintText ? h('p', { class: 'hint hint--compact' }, hintText) : null,
      id && (health || isChecking)
        ? h('div', { class: 'provider-health', role: 'status', 'data-state': isChecking ? 'busy' : HEALTH_STATE[health.state] },
            h('strong', null, isChecking ? 'Checking the connection…' : health.text),
            !isChecking && health.state !== 'ok' && health.detail ? h('span', { class: 'provider-health__detail' }, health.detail) : null
          )
        : null,
      disabled ? h('a', { class: 'btn', href: '#/settings/providers/new' }, 'Add another provider') : fields,
      h('div', { class: 'provider-form__actions provider-form__actions--submit' },
        showSubmit ? h('button', { class: 'btn btn--primary', type: 'button', disabled: isSaving, onClick: () => save() }, id ? 'Save' : 'Add provider') : null,
        id && !disabled ? h('button', { class: 'btn', type: 'button', disabled: isChecking || isSaving, onClick: () => current && runCheck(current, { force: true }) }, 'Test saved settings') : null,
        id ? h('button', { class: 'btn btn--danger', type: 'button', disabled: isDeleting, onClick: deleteProvider }, 'Delete') : null
      ),
      h('p', { class: 'status provider-form__status', 'data-state': statusType || undefined, 'aria-live': 'polite' }, statusMsg)
    )
  );
}
