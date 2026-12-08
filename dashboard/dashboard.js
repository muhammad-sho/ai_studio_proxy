  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const csrf = () => document.cookie.match(/(?:^|; )ai_studio_proxy_csrf=([^;]+)/)?.[1] || '';

  // Theme Management
  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('ai_studio_proxy_theme', theme);
    const btn = document.getElementById('themeToggleBtn');
    if (btn) btn.innerHTML = theme === 'dark' ? '☀️ Light Mode' : '🌙 Dark Mode';
  }

  function toggleTheme() {
    const current = document.documentElement.getAttribute('data-theme') || 'light';
    applyTheme(current === 'dark' ? 'light' : 'dark');
  }

  const savedTheme = localStorage.getItem('ai_studio_proxy_theme') || (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  applyTheme(savedTheme);

  async function api(url, options = {}) {
    const response = await fetch(url, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrf(),
        ...(options.headers || {})
      }
    });
    if (response.status === 401) {
      location.reload();
      throw Error('Session expired');
    }
    let data = null;
    try { data = await response.json(); } catch {}
    if (!response.ok) throw Error(data?.error?.message || data?.error || 'Request failed');
    return data;
  }

  const copyResetTimers = new WeakMap();

  function resetCopyButton(button) {
    if (!button) return;
    const timer = copyResetTimers.get(button);
    if (timer) clearTimeout(timer);
    copyResetTimers.delete(button);
    if (button.dataset.copyLabel) {
      button.textContent = button.dataset.copyLabel;
      delete button.dataset.copyLabel;
    }
  }

  function resetCopyButtons(scope = document) {
    if (!scope) return;
    if (scope.matches?.('[data-copy-label]')) resetCopyButton(scope);
    scope.querySelectorAll?.('[data-copy-label]').forEach(resetCopyButton);
  }

  function copyWithClipboard(value) {
    if (!navigator.clipboard?.writeText) return Promise.resolve(false);
    return new Promise((resolve) => {
      const timeout = setTimeout(() => resolve(false), 500);
      navigator.clipboard.writeText(value).then(
        () => { clearTimeout(timeout); resolve(true); },
        () => { clearTimeout(timeout); resolve(false); },
      );
    });
  }

  async function copyText(value, button) {
    if (!button) return;
    const label = button.dataset.copyLabel || button.textContent;
    resetCopyButton(button);
    button.dataset.copyLabel = label;
    button.textContent = 'Copying…';
    let copied = await copyWithClipboard(value);
    if (!copied) {
      const input = document.createElement('textarea');
      input.value = value;
      input.style.position = 'fixed';
      input.style.opacity = '0';
      document.body.appendChild(input);
      input.focus();
      input.select();
      copied = document.execCommand('copy');
      input.remove();
    }
    button.textContent = copied ? 'Copied!' : 'Copy failed';
    copyResetTimers.set(button, setTimeout(() => resetCopyButton(button), 1800));
  }

  function clearPanelMessages() {
    const clientKey = document.getElementById('generatedClientKey');
    if (clientKey) {
      clientKey.className = 'key-alert';
      clientKey.innerHTML = '';
    }
    const keyImport = document.getElementById('keyImportResult');
    if (keyImport) {
      keyImport.style.display = 'none';
      keyImport.innerHTML = '';
    }
  }

  function clearTransientUi() {
    resetCopyButtons();
    clearPanelMessages();
    window.closeLogModal?.();
    closeKeyModal();
  }

  window.dashboard = { api, esc, copyText, resetCopyButtons };

  function showClientKey(key) {
    const box = document.getElementById('generatedClientKey');
    box.className = 'key-alert visible';
    box.innerHTML = `<div class="key-alert-head">Your new client key</div>
      <div style="font-size:12px;color:var(--text-dim)">Copy it now or at any time from the Client Keys tab.</div>
      <code class="key-alert-code">${esc(key)}</code>
      <button class="btn-tbl" data-key="${esc(key)}" onclick="copyText(this.dataset.key,this)">Copy Key</button>`;
  }

  function render(data) {
    const totalReq = (data.usage || []).reduce((s, r) => s + (r.today || 0), 0);
    const setText = (id, value) => {
      const element = document.getElementById(id);
      if (element) element.textContent = value;
    };
    setText('ov-ck', (data.clientKeys || []).length);
    setText('ov-gk', (data.keys || []).length);
    setText('ov-balance', data.balanceScore == null ? '—' : `${data.balanceScore}%`);
    setText('ov-r', totalReq);

    const ck = data.clientKeys || [];
    const clientKeysTbody = document.getElementById('clientKeysTbody');
    if (clientKeysTbody) clientKeysTbody.innerHTML = ck.length
      ? ck.map(k => {
          const u = usageFor((pageUsage || {}).clients, k.id);
          return `<tr class="key-row" data-key-type="client" data-key-id="${k.id}" title="Click for actions">
          <td><strong>${esc(k.label)}</strong></td>
          <td><code style="font-family:'JetBrains Mono',monospace">${esc(k.masked)}</code></td>
          <td class="u-total">${u.total}</td>
          <td class="u-success">${u.success}</td>
          <td class="u-pct">${pct(u.success, u.total)}</td>
        </tr>`;
        }).join('')
      : '<tr><td colspan="5" class="empty-notice">No client keys configured.</td></tr>';

    const gk = data.keys || [];
    const keysTbody = document.getElementById('keysTbody');
    if (keysTbody) keysTbody.innerHTML = gk.length
      ? gk.map(k => {
          const u = usageFor((pageUsage || {}).keys, k.id);
          return `<tr class="key-row" data-key-type="gemini" data-key-id="${k.id}" title="Click for actions">
          <td><strong>${esc(k.label)}</strong></td>
          <td><code style="font-family:'JetBrains Mono',monospace">${esc(k.masked)}</code></td>
          <td class="u-total">${u.total}</td>
          <td class="u-success">${u.success}</td>
          <td class="u-pct">${pct(u.success, u.total)}</td>
        </tr>`;
        }).join('')
      : '<tr><td colspan="5" class="empty-notice">No Gemini API keys configured.</td></tr>';

    const us = data.usage || [];

    // Build pivot matrix: models (rows) × keys (cols)
    const usedModels = [...new Set(us.map(r => r.model))].sort();
    const usedKeys = [...new Set(us.map(r => r.key_id))].sort((a,b)=>a-b);
    const keyLabels = {};
    const keyMasks = {};
    us.forEach(r => { keyLabels[r.key_id] = r.label; keyMasks[r.key_id] = r.masked; });

    function cellMeta(row) {
      const now = Date.now();
      const active = row.cooldown_until && Number(row.cooldown_until) > now;
      if (active && row.cooldown_reason === 'daily_quota') {
        return { cls: 'cell-hot', title: `Daily limit reached — resets at ${new Date(Number(row.cooldown_until)).toLocaleTimeString()}` };
      }
      if (active) {
        return { cls: 'cell-warn', title: `${row.cooldown_reason || 'cooldown'} — ~${Math.max(1, Math.ceil((row.cooldown_until - now) / 1000))}s left` };
      }
      return { cls: 'cell-ok', title: 'Ready' };
    }

    const usageThead = document.getElementById('usageThead');
    const usageTbody = document.getElementById('usageTbody');
    if (!usageThead || !usageTbody) return;
    if (!us.length) {
      usageThead.innerHTML = '';
      usageTbody.innerHTML = '<tr><td colspan="2" class="empty-notice">No requests recorded in the current day window.</td></tr>';
      return;
    }

    // Header row with numbered key columns (hover/click reveals the key)
    const headerHtml = ['<th>Model</th>'].concat(usedKeys.map((id, i) =>
      `<th class="keynum" title="${esc(keyLabels[id])} · ${esc(keyMasks[id])}" data-tip="${esc(`${i + 1} = ${keyLabels[id]} (${keyMasks[id]})`)}" onclick="showKeyTip(event, this.dataset.tip)">${i + 1}</th>`
    )).join('');

    // Data rows
    const rowsHtml = usedModels.map(model => {
      const cells = usedKeys.map(keyId => {
        const match = us.find(r => r.model === model && r.key_id === keyId);
        if (!match) return '<td class="num cell-none">·</td>';
        const meta = cellMeta(match);
        return `<td class="num ${meta.cls}" title="${esc(meta.title)}">${match.today}</td>`;
      }).join('');
      return `<tr><th title="${esc(model)}">${esc(model)}</th>${cells}</tr>`;
    }).join('');

    document.getElementById('usageThead').innerHTML = '<tr>' + headerHtml + '</tr>';
    document.getElementById('usageTbody').innerHTML = rowsHtml;
  }

  function showKeyTip(evt, text) {
    evt.stopPropagation();
    let tip = document.getElementById('keyTip');
    if (!tip) { tip = document.createElement('div'); tip.id = 'keyTip'; document.body.appendChild(tip); }
    tip.textContent = text;
    tip.style.display = 'block';
    const r = evt.currentTarget.getBoundingClientRect();
    tip.style.left = Math.max(8, Math.min(window.innerWidth - tip.offsetWidth - 8, r.left + r.width / 2 - tip.offsetWidth / 2)) + 'px';
    tip.style.top = (r.bottom + 6) + 'px';
    clearTimeout(tip._t);
    tip._t = setTimeout(() => { tip.style.display = 'none'; }, 1800);
  }

  function initUsageColumnFocus() {
    const table = document.querySelector('.usage-table');
    if (!table) return;
    const clear = () => table.querySelectorAll('td.xfocus').forEach(n => n.classList.remove('xfocus'));
    table.addEventListener('mouseover', (e) => {
      const cell = e.target.closest('td');
      clear();
      if (!cell || cell.cellIndex === 0) return;
      for (const row of table.tBodies[0].rows) row.cells[cell.cellIndex]?.classList.add('xfocus');
    });
    table.addEventListener('mouseleave', clear);
  }

  async function confirmedDelete(url, phrase, label) {
    if (!window.confirm(`Delete all ${label}? This cannot be undone.`)) return;
    if (!window.confirm(`Final confirmation: permanently delete all ${label} now?`)) return;
    try {
      const result = await api(url, { method: 'DELETE', body: JSON.stringify({ confirm: phrase }) });
      alert(`Deleted ${result.deleted || 0} ${label}.`);
      pageUsage = null;
      await load();
      if (window.loadLogs) await window.loadLogs();
    } catch (err) { alert(err.message); }
  }

  function deleteUsageHistory() {
    return confirmedDelete('/api/admin/usage', 'DELETE USAGE', 'usage history');
  }

  function deleteRequestLogs() {
    return confirmedDelete('/api/admin/logs', 'DELETE LOGS', 'request logs');
  }

  async function clearCooldowns() {
    try {
      await api('/api/admin/cooldowns/clear', { method: 'POST' });
      load();
    } catch (err) { console.error(err); }
  }

  const PANEL_NAMES = ['overview', 'gemini-keys', 'client-keys', 'request-logs', 'statistics'];
  const PANEL_SCRIPTS = new Set(['request-logs', 'statistics']);
  const panelLoads = new Map();
  const panelScriptLoads = new Map();
  let activePanel = 'overview';
  let panelActivation = 0;

  function loadPanelScript(name) {
    if (!PANEL_SCRIPTS.has(name)) return Promise.resolve();
    if (panelScriptLoads.has(name)) return panelScriptLoads.get(name);
    const task = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = '/panels/' + name + '.js';
      script.async = false;
      script.onload = resolve;
      script.onerror = () => reject(Error('Could not load dashboard controller'));
      document.head.appendChild(script);
    });
    panelScriptLoads.set(name, task);
    return task.catch((error) => {
      panelScriptLoads.delete(name);
      throw error;
    });
  }

  async function loadPanel(name) {
    if (panelLoads.has(name)) return panelLoads.get(name);
    const task = (async () => {
      const response = await fetch('/panels/' + name + '.html');
      if (!response.ok) throw Error('Could not load dashboard panel');
      const target = document.getElementById('panel-' + name);
      if (!target) return;
      target.innerHTML = await response.text();
      await loadPanelScript(name);
      setupPanel(name);
    })();
    panelLoads.set(name, task);
    try {
      return await task;
    } catch (error) {
      panelLoads.delete(name);
      throw error;
    }
  }

  function markActivePanel(name, tabEl, updateHash) {
    document.querySelectorAll('.panel').forEach((panel) => panel.classList.toggle('active', panel.id === 'panel-' + name));
    document.querySelectorAll('.nav-tab').forEach((tab) => tab.classList.toggle('active', tab === (tabEl || document.querySelector(`.nav-tab[data-tab="${name}"]`))));
    localStorage.setItem('ai_studio_proxy_tab', name);
    if (updateHash && window.location.hash !== '#' + name) history.replaceState(null, '', '#' + name);
  }

  async function activatePanel(name, tabEl, updateHash = true) {
    if (!PANEL_NAMES.includes(name)) name = 'overview';
    if (activePanel !== name) clearTransientUi();
    activePanel = name;
    const activation = ++panelActivation;
    markActivePanel(name, tabEl, updateHash);
    try {
      await loadPanel(name);
      if (activation === panelActivation) void load();
    } catch (error) {
      console.error(error);
    }
  }

  function showPanel(name, tabEl, updateHash = true) {
    void activatePanel(name, tabEl, updateHash);
  }

  function initActiveTab() {
    const hash = window.location.hash.replace(/^#/, '');
    const saved = localStorage.getItem('ai_studio_proxy_tab');
    showPanel(hash || saved || 'overview', null, true);
  }

  window.addEventListener('hashchange', () => {
    const hash = window.location.hash.replace(/^#/, '');
    if (hash) showPanel(hash, null, false);
  });

  let stateLoadInFlight = null;
  async function load() {
    const active = activePanel;
    if (active === 'request-logs') return window.loadLogs(false);
    if (active === 'statistics') return window.loadUsage();
    if (stateLoadInFlight) return stateLoadInFlight;
    stateLoadInFlight = (async () => {
      try {
        const data = await api('/api/admin/state');
        window.__lastState = data;
        render(data);
        if (active === 'gemini-keys' || active === 'client-keys') await loadPageUsage(active);
      } catch (e) { console.error(e); }
      finally { stateLoadInFlight = null; }
    })();
    return stateLoadInFlight;
  }

  let pageUsage = null;
  async function loadPageUsage(panel) {
    const active = panel || document.querySelector('.panel.active')?.id.replace('panel-', '') || 'gemini-keys';
    const isClient = active === 'client-keys';
    const query = usageQuery(
      isClient ? 'clientPeriod' : 'geminiPeriod',
      isClient ? 'clientFrom' : 'geminiFrom',
      isClient ? 'clientTo' : 'geminiTo'
    );
    try {
      const usage = await api('/api/admin/usage' + query + '&view=' + (isClient ? 'clients' : 'gemini'));
      pageUsage = { ...(pageUsage || {}), ...usage };
      renderPageUsage();
    } catch (e) { console.error(e); }
  }

  function usageQuery(selId, dateId, toId) {
    const mode = document.getElementById(selId)?.value || '30d';
    const date = document.getElementById(dateId)?.value || '';
    const to = toId ? document.getElementById(toId)?.value || '' : '';
    if (mode === 'since') {
      const query = '?period=all&from=' + (date || pacificToday());
      return to ? query + '&to=' + to : query;
    }
    if (mode === 'month') return '?period=30d&month=' + (date || pacificNowMonth());
    return '?period=' + mode;
  }

  window.dashboard.usageQuery = usageQuery;
  window.dashboard.pacificToday = pacificToday;

  function pacificNowMonth() {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit' })
      .formatToParts(new Date());
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return `${values.year}-${values.month}`;
  }

  function pacificToday() {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(new Date());
    const values = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    return `${values.year}-${values.month}-${values.day}`;
  }

  function keyPeriodChanged() {
    for (const [selId, wrapId, fromId, toId] of [
      ['geminiPeriod', 'geminiMonthWrap', 'geminiFrom', 'geminiTo'],
      ['clientPeriod', 'clientMonthWrap', 'clientFrom', 'clientTo'],
    ]) {
      const sel = document.getElementById(selId);
      const wrap = document.getElementById(wrapId);
      if (!sel || !wrap) continue;
      const specific = sel.value === 'since';
      wrap.style.display = specific ? 'flex' : 'none';
      if (specific) {
        for (const input of [document.getElementById(fromId), document.getElementById(toId)]) {
          if (input && !input.value) input.value = pacificToday();
        }
      }
    }
    loadPageUsage().then(() => {
      const s = window.__lastState;
      if (s) render(s);
    });
  }

  function usageFor(list, id) {
    const row = (list || []).find(x => x.id === id);
    return row || { total: 0, success: 0, failed: 0 };
  }

  function pct(success, total) {
    return total ? Math.round(100 * success / total) + '%' : '—';
  }

  function renderPageUsage() {
    if (!pageUsage || !window.__lastState) return;
    const g = pageUsage.keys || [];
    const c = pageUsage.clients || [];
    document.querySelectorAll('#keysTbody tr[data-key-id]').forEach(tr => {
      const u = usageFor(g, Number(tr.dataset.keyId));
      tr.querySelector('.u-total').textContent = u.total;
      tr.querySelector('.u-success').textContent = u.success;
      tr.querySelector('.u-pct').textContent = pct(u.success, u.total);
    });
    document.querySelectorAll('#clientKeysTbody tr[data-key-id]').forEach(tr => {
      const u = usageFor(c, Number(tr.dataset.keyId));
      tr.querySelector('.u-total').textContent = u.total;
      tr.querySelector('.u-success').textContent = u.success;
      tr.querySelector('.u-pct').textContent = pct(u.success, u.total);
    });
    buildMatrix('cmMatrixHead', 'cmMatrixBody', (pageUsage.matrix_client || []).filter(e => !String(e.label).startsWith('(deleted)')));
  }

  function buildMatrix(headId, bodyId, entries) {
    const headEl = document.getElementById(headId);
    const bodyEl = document.getElementById(bodyId);
    if (!headEl || !bodyEl) return;
    if (!entries.length) {
      headEl.innerHTML = '';
      bodyEl.innerHTML = '<tr><td colspan="2" class="empty-notice">No requests recorded in this period.</td></tr>';
      return;
    }
    const rowLabels = [...new Set(entries.map(e => e.model))].sort();
    const colLabels = [...new Set(entries.map(e => e.label))];
    const lookup = {};
    entries.forEach(e => { lookup[e.model + '||' + e.label] = e.total; });
    headEl.innerHTML = '<tr><th>Model</th>' +
      colLabels.map(c => `<th title="${esc(c)}">${esc(c.length > 18 ? c.slice(0, 17) + '…' : c)}</th>`).join('') + '</tr>';
    bodyEl.innerHTML = rowLabels.map(r =>
      '<tr><th title="' + esc(r) + '">' + esc(r.length > 28 ? r.slice(0, 27) + '…' : r) + '</th>' +
      colLabels.map(c => `<td class="num">${lookup[r + '||' + c] || '·'}</td>`).join('') + '</tr>'
    ).join('');
  }

  let statsRows = [];
  let statsFailuresByModel = {};
  let statsSort = { key: 'requests', direction: 'desc' };

  function statsSortValue(row, key) {
    if (key === 'requests') return Number(row.total) || 0;
    if (key === 'latency') {
      if (row.average_latency_ms === null || row.average_latency_ms === undefined || row.average_latency_ms === '') return null;
      return Number.isFinite(Number(row.average_latency_ms)) ? Number(row.average_latency_ms) : null;
    }
    if (key === 'successRate') {
      const total = Number(row.total) || 0;
      return total ? (Number(row.success) || 0) / total : null;
    }
    return null;
  }

  function renderStatsRows() {
    const target = document.getElementById('usageModelsTbody');
    if (!target) return;
    const sorted = [...statsRows].sort((left, right) => {
      const a = statsSortValue(left, statsSort.key);
      const b = statsSortValue(right, statsSort.key);
      if (a === null && b === null) return String(left.model).localeCompare(String(right.model));
      if (a === null) return 1;
      if (b === null) return -1;
      const result = typeof a === 'string' ? a.localeCompare(b) : a - b;
      return statsSort.direction === 'asc' ? result : -result;
    });
    target.innerHTML = sorted.length ? sorted.map(m => {
      const reasons = (statsFailuresByModel[m.model] || [])
        .map(f => `<span class="status-tag tag-off" style="margin:2px" title="${esc(f.code)}">${esc(f.code)} &times;${f.n}</span>`).join(' ') || '—';
      const latencyValue = m.average_latency_ms === null || m.average_latency_ms === undefined || m.average_latency_ms === ''
        ? null : Number(m.average_latency_ms);
      const latency = Number.isFinite(latencyValue) ? `${Math.round(latencyValue)} ms` : '—';
      const total = Number(m.total) || 0;
      const successRate = total ? `${Math.round(100 * (Number(m.success) || 0) / total)}%` : '—';
      return `<tr><td><strong>${esc(m.model)}</strong></td><td>${total}</td><td>${m.success}</td><td>${m.failed}</td><td>${successRate}</td><td>${latency}</td><td>${reasons}</td></tr>`;
    }).join('') : '<tr><td colspan="7" class="empty-notice">No requests recorded in this period.</td></tr>';
    for (const [key, id] of Object.entries({ requests: 'statsSortRequests', latency: 'statsSortLatency', successRate: 'statsSortSuccessRate' })) {
      const indicator = document.getElementById(id);
      if (indicator) indicator.textContent = statsSort.key === key ? (statsSort.direction === 'asc' ? '↑' : '↓') : '↕';
    }
  }

  function sortStats(key) {
    if (!['requests', 'latency', 'successRate'].includes(key)) return;
    if (statsSort.key === key) statsSort.direction = statsSort.direction === 'asc' ? 'desc' : 'asc';
    else { statsSort.key = key; statsSort.direction = 'desc'; }
    renderStatsRows();
  }

  window.sortStats = sortStats;

  async function loadUsage() {
    try {
      const d = await api('/api/admin/usage' + usageQuery('statsPeriod', 'statsFrom', 'statsTo') + '&view=statistics');
      document.getElementById('usageMeta').textContent = d.period;
      statsFailuresByModel = {};
      for (const f of d.failures_model || []) (statsFailuresByModel[f.model] ||= []).push(f);
      statsRows = d.models || [];
      renderStatsRows();
    } catch (err) { console.error(err); }
  }

  async function doDeleteKey(type, id) {
    if (!confirm(type === 'client' ? 'Delete this client key?' : 'Delete this Gemini API key?')) return;
    try {
      await api('/api/admin/' + (type === 'client' ? 'client-keys' : 'keys') + '/' + id, { method: 'DELETE' });
      closeKeyModal();
      load();
    } catch (err) { alert(err.message); }
  }

  function openKeyModal(type, id, label, masked) {
    const isClient = type === 'client';
    document.getElementById('keyModalTitle').textContent = (isClient ? 'Client Key' : 'Gemini Key') + ' — ' + label;
    document.getElementById('keyModalBody').innerHTML = `
      <div class="log-summary" style="grid-template-columns:auto 1fr">
        <dt>Label</dt><dd><strong>${esc(label)}</strong></dd>
        <dt>Key</dt><dd><code style="font-family:'JetBrains Mono',monospace">${esc(masked)}</code></dd>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:14px">
        <button type="button" class="btn-tbl" onclick="openEditKey(${isClient}, ${id})">Edit</button>
        ${isClient ? `<button type="button" class="btn-tbl" onclick="copyClientKey(${id}, this)">Copy Key</button>` : ''}
        <button type="button" class="btn-tbl btn-tbl-danger" onclick="doDeleteKey('${type}', ${id})">Delete</button>
      </div>`;
    document.getElementById('keyModal').style.display = 'flex';
  }

  function openEditKey(isClient, id) {
    const currentLabel = document.getElementById('keyModalTitle').textContent.replace(/^(Client Key|Gemini Key) — /, '');
    document.getElementById('keyModalBody').innerHTML = `
      <label class="field-label">Label</label>
      <input type="text" id="editKeyLabel" class="form-input" value="${esc(currentLabel)}" style="width:100%;margin-bottom:12px">
      <label class="field-label">${isClient ? 'Regenerate key (leave blank to keep)' : 'Key (leave blank to keep)'}</label>
      ${isClient
        ? `<input type="text" id="editKeyValue" class="form-input" placeholder="Generates a new random key" style="width:100%;margin-bottom:12px">`
        : `<input type="text" id="editKeyValue" class="form-input" placeholder="Paste a new Gemini API key" style="width:100%;margin-bottom:12px">`}
      <div style="display:flex;gap:8px;margin-top:6px">
        <button type="button" class="btn-tbl" onclick="saveEditKey(${isClient}, ${id})">Save</button>
        <button type="button" class="btn-tbl" data-label="${esc(currentLabel)}" onclick="openKeyModal(${isClient ? "'client'" : "'gemini'"}, ${id}, this.dataset.label, '')">Cancel</button>
      </div>`;
    document.getElementById('keyModalTitle').textContent = isClient ? 'Edit Client Key' : 'Edit Gemini Key';
  }

  async function saveEditKey(isClient, id) {
    const label = document.getElementById('editKeyLabel').value.trim();
    const keyVal = document.getElementById('editKeyValue').value.trim();
    if (!label) { alert('Label cannot be empty'); return; }
    try {
      const body = { label };
      if (keyVal) body.key = keyVal;
      const res = await api('/api/admin/' + (isClient ? 'client-keys' : 'keys') + '/' + id, { method: 'PATCH', body: JSON.stringify(body) });
      closeKeyModal();
      if (isClient && res.clientApiKey) showClientKey(res.clientApiKey);
      load();
    } catch (err) { alert(err.message); }
  }

  async function copyClientKey(id, button) {
    try {
      const res = await api('/api/admin/client-keys/' + id);
      if (res.key) { copyText(res.key, button); return; }
      alert('No key available to copy');
    } catch (err) { alert(err.message); }
  }

  function closeKeyModal() {
    const modal = document.getElementById('keyModal');
    resetCopyButtons(modal);
    modal.style.display = 'none';
  }

  document.addEventListener('click', (e) => {
    const row = e.target.closest('.key-row');
    if (!row) return;
    const id = Number(row.dataset.keyId);
    const type = row.dataset.keyType;
    const label = row.querySelector('td strong')?.textContent || '';
    const masked = row.querySelector('td code')?.textContent || '';
    openKeyModal(type, id, label, masked);
  });
  async function logout() { await fetch('/logout', { method: 'POST', headers: { 'X-CSRF-Token': csrf() } }); location.href = '/'; }

  function bindClientKeyForm() {
    const form = document.getElementById('clientKeyForm');
    if (!form) return;
    form.onsubmit = async (event) => {
    event.preventDefault();
    try {
      const form = new FormData(event.target);
      const data = await api('/api/admin/client-keys', { method: 'POST', body: JSON.stringify({ label: form.get('label') }) });
      showClientKey(data.clientApiKey);
      event.target.reset();
      showPanel('client-keys');
    } catch (err) { alert(err.message); }
  };

  }

  function bindGeminiKeyForm() {
    const form = document.getElementById('keyForm');
    if (!form) return;
    form.onsubmit = async (event) => {
    event.preventDefault();
    const resultDiv = document.getElementById('keyImportResult');
    try {
      const form = new FormData(event.target);
      const raw = (form.get('key') || '').trim();
      const keys = raw.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
      if (!keys.length) { alert('Please enter at least one API key'); return; }
      if (keys.length === 1) {
        await api('/api/admin/keys', { method: 'POST', body: JSON.stringify({ label: form.get('label'), key: keys[0] }) });
        event.target.reset();
        showPanel('gemini-keys');
        return;
      }
      const data = await api('/api/admin/keys', { method: 'POST', body: JSON.stringify({ keys }) });
      event.target.querySelector('[name=key]').value = '';
      event.target.querySelector('[name=label]').value = '';
      const lines = [];
      if (data.added) lines.push(`<b>${data.added}</b> key(s) added`);
      if (data.skipped) lines.push(`<b>${data.skipped}</b> skipped (duplicates or empty)`);
      if (data.results) {
        const added = data.results.filter((r) => r.status === 'added');
        if (added.length) lines.push(added.map((r) => `${r.label}: ${r.key}`).join('<br>'));
      }
      resultDiv.innerHTML = lines.join('<br>');
      resultDiv.style.display = 'block';
      load();
    } catch (err) { alert(err.message); resultDiv.style.display = 'none'; }
  };

  }

  function setupPanel(name) {
    if (name === 'overview') initUsageColumnFocus();
    if (name === 'client-keys') bindClientKeyForm();
    if (name === 'gemini-keys') bindGeminiKeyForm();
  }

  (async () => {
    initActiveTab();
    const POLL_MS = 5000;
    const POLLED_PANELS = new Set(['overview', 'gemini-keys', 'client-keys']);
    setInterval(() => {
      if (!document.hidden && POLLED_PANELS.has(activePanel)) void load();
    }, POLL_MS);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && POLLED_PANELS.has(activePanel)) void load();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (window.closeLogModal) window.closeLogModal();
      closeKeyModal();
    });
  })();
