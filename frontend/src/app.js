'use strict';

// ------------------------------------------------------------------ helpers
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const plural = (n, one, many = one + 's') => `${n} ${Number(n) === 1 ? one : many}`;
// Fills a pager bar (<prefix>-pager/-range/-page/-prev/-next) for a list
// already sliced client-side or by the API.
function updatePager(prefix, offset, shown, total, size) {
  $(`#${prefix}-pager`).hidden = !total;
  $(`#${prefix}-range`).textContent = `${(offset + 1).toLocaleString()}–${(offset + shown).toLocaleString()} of ${total.toLocaleString()}`;
  $(`#${prefix}-page`).textContent = `Page ${Math.floor(offset / size) + 1} of ${Math.ceil(total / size)}`;
  $(`#${prefix}-prev`).disabled = offset === 0;
  $(`#${prefix}-next`).disabled = offset + shown >= total;
}
// Where to go when a list shrank under the current page (delete, filter).
const clampOffset = (offset, total, size) => (offset < total ? offset : Math.max(0, Math.floor((total - 1) / size) * size));
const icon = (name, cls = '') => `<svg class="icon ${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;

let ME = null; // the signed-in user; null while signed out

async function api(path, opts = {}) {
  const res = await fetch('/api' + path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
  });
  if (res.status === 401 && ME) sessionExpired();
  if (!res.ok) {
    let msg = res.statusText;
    let detail;
    try {
      ({ detail } = await res.json());
      msg = typeof detail === 'string' ? detail : detail?.message || JSON.stringify(detail);
    } catch { /* not JSON */ }
    throw Object.assign(new Error(msg), { status: res.status, detail });
  }
  return res.status === 204 ? null : res.json();
}

let toastTimer;
function toast(msg, isError = false) {
  const t = $('#toast');
  t.innerHTML = `${icon(isError ? 'alert' : 'check')}<span>${esc(msg)}</span>`;
  t.className = 'toast' + (isError ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), isError ? 6000 : 3500);
}

// Show a spinner on a button while an async action runs.
async function withLoading(btn, label, fn) {
  const span = btn.querySelector('span');
  const original = span ? span.textContent : '';
  btn.disabled = true; btn.classList.add('is-loading');
  if (span && label) span.textContent = label;
  try { return await fn(); } finally {
    btn.disabled = false; btn.classList.remove('is-loading');
    if (span) span.textContent = original;
  }
}

// Styled replacement for window.confirm(). Resolves true when confirmed.
function confirmDialog({ title, body, confirmLabel = 'Delete', icon: iconName = 'trash' }) {
  const dlg = $('#confirm');
  $('#confirm-icon').setAttribute('href', '#i-' + iconName);
  $('#confirm-ok-icon').setAttribute('href', '#i-' + iconName);
  $('#confirm-title').textContent = title;
  $('#confirm-body').innerHTML = body;
  $('#confirm-ok span').textContent = confirmLabel;
  dlg.returnValue = '';
  dlg.showModal();
  $('#confirm-cancel').focus(); // safe default for a destructive action
  return new Promise((resolve) => dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true }));
}
// Clicking the backdrop (outside the dialog box) cancels.
$('#confirm').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close('cancel'); });

// Edit dialogs: Esc, backdrop click, Cancel and ✕ all go through one close
// path that asks before throwing away unsaved changes.
function guardDialog(dlg, { isDirty, describe, focus, closeButtons }) {
  const requestClose = async () => {
    if (isDirty()) {
      const discard = await confirmDialog({
        title: 'Discard unsaved changes?',
        body: `<p>Your changes to ${describe()} haven't been saved.</p>`,
        confirmLabel: 'Discard changes',
        icon: 'alert',
      });
      if (!discard) { focus().focus(); return; }
    }
    dlg.close();
  };
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); requestClose(); });
  dlg.addEventListener('click', (e) => { if (e.target === dlg) requestClose(); });
  closeButtons.forEach((b) => b.addEventListener('click', requestClose));
  return requestClose;
}

const fmtDate = (d) => (d ? new Date(d).toLocaleString() : '');
function relTime(d) {
  if (!d) return '';
  const s = Math.round((Date.now() - new Date(d).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)} d ago`;
  return new Date(d).toLocaleDateString();
}

const emptyState = (ic, title, text, action = '') => `
  <div class="empty-state"><div class="empty-icon">${icon(ic)}</div><h4>${esc(title)}</h4><p>${esc(text)}</p>${action}</div>`;
const emptyRow = (cols, ...args) => `<tr><td colspan="${cols}">${emptyState(...args)}</td></tr>`;
const dash = '<span class="empty-cell">—</span>';
const orDash = (v) => (v ? esc(v) : dash);

// Each service type picks one of these colours on the Service types page
// (shade for the dark theme, shade for the white theme). Shared by badges and diagrams.
const PALETTE = {
  violet: ['#a78bfa', '#7c3aed'], emerald: ['#34d399', '#059669'], pink: ['#f472b6', '#db2777'],
  amber: ['#fbbf24', '#b45309'], orange: ['#fb923c', '#ea580c'], blue: ['#60a5fa', '#2563eb'],
  red: ['#f87171', '#dc2626'], purple: ['#c084fc', '#9333ea'], slate: ['#94a3b8', '#64748b'],
  gray: ['#7d8ba3', '#475569'], stone: ['#cbd5e1', '#78716c'], cyan: ['#22d3ee', '#0e7490'],
  lime: ['#a3e635', '#4d7c0f'], teal: ['#2dd4bf', '#0f766e'], indigo: ['#818cf8', '#4338ca'],
  rose: ['#fb7185', '#e11d48'], sky: ['#38bdf8', '#0369a1'], yellow: ['#facc15', '#a16207'],
};
// White theme: darker steps of the same hues, since the dark theme's pastel
// icon, label and border colours are too faint on white.
const isLight = () => document.documentElement.dataset.theme === 'light';
const LIGHT_STEPS = {
  '#a78bfa': '#7c3aed', '#34d399': '#059669', '#f472b6': '#db2777', '#fbbf24': '#b45309', '#fb923c': '#ea580c',
  '#60a5fa': '#2563eb', '#f87171': '#dc2626', '#c084fc': '#9333ea', '#94a3b8': '#64748b', '#7d8ba3': '#475569',
  '#cbd5e1': '#78716c', '#a5b2c7': '#64748b', '#7fb0ff': '#1d4ed8', '#c4b5fd': '#7c3aed',
};
const tc = (c) => (isLight() && LIGHT_STEPS[c]) || c;
const paletteColor = (slot) => (PALETTE[slot] || PALETTE.stone)[isLight() ? 1 : 0];
const colorOf = (cat) => paletteColor(META.colors?.[cat]);
// vis-network needs rgba(), not 8-digit hex.
const alpha = (hex, a) => {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${n >> 16 & 255}, ${n >> 8 & 255}, ${n & 255}, ${a})`;
};

// Port badge: colour shows the protocol, service name and protocol on hover.
const portBadge = (s) => {
  const name = s.service.toUpperCase() === s.category ? s.service : `${s.service} (${s.category})`;
  const tip = `${name} · ${s.protocol.toUpperCase()}`;
  return `<span class="badge tip port-${esc(s.protocol)}" data-tip="${esc(tip)}" aria-label="Port ${s.port}, ${esc(tip)}" tabindex="0">${s.port}</span>`;
};
const catBadge = (cat) => {
  const c = colorOf(cat);
  return `<span class="badge cat" style="color:${c};border-color:${c}40">${esc(cat)}</span>`;
};
const portList = (services, empty = dash) =>
  (services.length ? `<div class="badge-list">${services.map(portBadge).join('')}</div>` : empty);

// Inventory rows stay compact: the full list is on the host's Open ports tab.
const MAX_INVENTORY_PORTS = 10;
function inventoryPorts(h) {
  const extra = h.services.length - MAX_INVENTORY_PORTS;
  if (extra <= 0) return portList(h.services);
  const label = `Show all ${h.services.length} ports of ${h.ip}`;
  return `<div class="badge-list">${h.services.slice(0, MAX_INVENTORY_PORTS).map(portBadge).join('')}
    <button class="badge badge-more tip" data-open-ports="${h.id}" data-tip="${esc(`${extra} more · view all ${h.services.length} ports`)}" aria-label="${esc(label)}">…</button></div>`;
}

let META = { categories: [], colors: {}, default_ports: [], max_hosts: 0 };

// ------------------------------------------------------------------ routing
const TABS = ['dashboard', 'alerts', 'blocks', 'inventory', 'scan', 'topology', 'services', 'users', 'activity', 'backup'];
const canWrite = () => ME?.role === 'admin' || ME?.role === 'operator';
const isAdmin = () => ME?.role === 'admin';
let blockRouteId = null; // set when the route is #blocks/<id>
function showTab(route) {
  let [name, sub] = (route || '').split('/');
  if (!TABS.includes(name) || (name === 'scan' && !canWrite()) || (['users', 'activity', 'backup'].includes(name) && !isAdmin())) name = 'dashboard';
  blockRouteId = name === 'blocks' && /^\d+$/.test(sub || '') ? Number(sub) : null;
  $$('.tab').forEach((a) => {
    const on = a.dataset.tab === name;
    a.classList.toggle('active', on);
    if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  $$('.panel').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + name));
  document.title = `${{ dashboard: 'Dashboard', alerts: 'Alerts', scan: 'Network scan', inventory: 'Inventory', blocks: 'IP blocks', topology: 'Topology', services: 'Service types', users: 'Users', activity: 'Activity', backup: 'Backup & export' }[name]} · IPSphere`;
  if (name === 'inventory') { refreshBlockFilter(); loadInventory(); }
  if (name === 'topology') loadTopology();
  if (name === 'services') loadServiceTypes();
  if (name === 'blocks') showBlocksRoute();
  if (name === 'dashboard') loadDashboard();
  if (name === 'users') loadUsers();
  if (name === 'activity') { activityOffset = 0; loadActivity(); }
  if (name === 'backup') loadBackups();
  if (name === 'alerts') { alertOffset = 0; loadAlerts(); if (isAdmin()) loadAlertSettings(); }
  if (SF_PAGES[name] && !sfCache[name]) sfLoad(name);
}
window.addEventListener('hashchange', () => showTab(location.hash.slice(1)));

// ------------------------------------------------------------------ scan
let currentScan = null;
let currentScanTargets = '';
let scanResults = [];
let pollTimer = null;

// Hosts found by the current scan that aren't in the inventory yet. Results
// only live on this page, so these are what a new scan or a reload would lose.
const unsavedScanHosts = () => scanResults.filter((r) => !r.host_id);

let leavingOnPurpose = false; // set after the user already answered our own discard prompt

async function confirmDiscardScan(confirmLabel = 'Discard and scan', hint = 'Starting a new scan clears these results.') {
  const unsaved = unsavedScanHosts();
  if (!unsaved.length) return true;
  const shown = unsaved.slice(0, 6).map((r) => `<li class="mono">${esc(r.ip)}${r.hostname ? ` <span class="muted">${esc(r.hostname)}</span>` : ''}</li>`).join('');
  const more = unsaved.length > 6 ? `<li class="muted">…and ${unsaved.length - 6} more</li>` : '';
  const n = unsaved.length;
  return confirmDialog({
    title: 'Discard current scan results?',
    body: `<p>${n} active host${n === 1 ? '' : 's'} found in <span class="mono">${esc(currentScanTargets)}</span>
        ${n === 1 ? "hasn't" : "haven't"} been saved to the inventory:</p>
      <ul>${shown}${more}</ul>
      <p class="muted">${esc(hint)} Choose Cancel to go back and save them first.</p>`,
    confirmLabel,
    icon: 'alert',
  });
}

// Reload / close tab: browsers only allow their own generic prompt here.
window.addEventListener('beforeunload', (e) => {
  if (unsavedScanHosts().length && !leavingOnPurpose) { e.preventDefault(); e.returnValue = ''; }
});

$('#scan-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const targets = $('#scan-targets');
  if (!targets.value.trim()) {
    targets.setAttribute('aria-invalid', 'true'); targets.focus();
    return toast('Enter an IP range to scan', true);
  }
  targets.removeAttribute('aria-invalid');
  const ports = $('#scan-ports').value.split(/[,\s]+/).filter(Boolean).map(Number);
  if (ports.some((p) => !Number.isInteger(p) || p < 1 || p > 65535)) {
    $('#scan-ports').setAttribute('aria-invalid', 'true'); $('#scan-ports').focus();
    return toast('Ports must be whole numbers between 1 and 65535', true);
  }
  $('#scan-ports').removeAttribute('aria-invalid');
  if (!(await confirmDiscardScan())) return;
  try {
    const job = await api('/scans', { method: 'POST', body: { targets: targets.value, ports: ports.length ? ports : null } });
    currentScan = job.id;
    currentScanTargets = job.targets;
    scanResults = [];
    scanUnticked.clear();
    scanOffset = 0;
    $('#scan-results').innerHTML = '';
    $('#scan-btn').disabled = true;
    $('#scan-btn').classList.add('is-loading');
    $('#scan-btn span').textContent = 'Scanning…';
    $('#scan-cancel').classList.remove('hidden');
    $('#scan-progress').classList.remove('hidden');
    $('#scan-results-card').classList.remove('hidden');
    pollScan();
  } catch (err) { toast(err.message, true); }
});

$('#scan-cancel').addEventListener('click', () => currentScan && api(`/scans/${currentScan}/cancel`, { method: 'POST' }));

const SCAN_STATUS = {
  running: ['info', 'Scanning'], completed: ['success', 'Completed'],
  cancelled: ['warning', 'Stopped'], failed: ['danger', 'Failed'],
};

function scanFinished() {
  const btn = $('#scan-btn');
  btn.disabled = false; btn.classList.remove('is-loading');
  $('#scan-btn span').textContent = 'Start scan';
  $('#scan-cancel').classList.add('hidden');
}

async function pollScan() {
  clearTimeout(pollTimer);
  try {
    const job = await api('/scans/' + currentScan);
    const pct = job.total ? Math.round((job.scanned / job.total) * 100) : 100;
    const [kind, label] = SCAN_STATUS[job.status] || ['', job.status];
    $('#scan-status').className = 'chip ' + kind;
    $('#scan-status').textContent = label;
    $('#scan-progress').classList.toggle('running', job.status === 'running');
    $('#scan-progress .bar').style.width = pct + '%';
    $('#scan-progress .progress').setAttribute('aria-valuenow', pct);
    $('#scan-progress-text').textContent =
      `${job.scanned.toLocaleString()} of ${job.total.toLocaleString()} addresses · ${job.active} active · ${pct}%`;
    renderScanResults(job.results, job.status === 'running');
    if (job.status === 'running') {
      pollTimer = setTimeout(pollScan, 1000);
    } else {
      scanFinished();
      if (job.error) toast('Scan failed: ' + job.error, true);
    }
  } catch (err) {
    toast(err.message, true);
    scanFinished();
  }
}

// Results are paged, so ticks live here rather than in the checkboxes: every
// host is ticked unless the user unticked it (new hosts found mid-scan start
// ticked). Selection and saving cover all pages, not just the one on screen.
const scanUnticked = new Set();
let scanOffset = 0;
let scanRunning = false;
const scanPageSize = () => Number($('#scan-page-size').value);
const selectedScanHosts = () => scanResults.filter((r) => !scanUnticked.has(r.ip));

function updateSelection() {
  const n = selectedScanHosts().length;
  const total = scanResults.length;
  $('#scan-selected').textContent = `${n} of ${total} selected`;
  $('#save-btn').disabled = n === 0;
  const all = $('#scan-select-all');
  all.checked = n > 0 && n === total;
  all.indeterminate = n > 0 && n < total;
  $$('#scan-results input[type=checkbox]').forEach((c) => {
    c.checked = !scanUnticked.has(c.value);
    c.closest('tr').classList.toggle('is-selected', c.checked);
  });
}

function renderScanResults(results, running = scanRunning) {
  scanResults = results;
  scanRunning = running;
  $('#scan-count').textContent = results.length;
  const size = scanPageSize();
  scanOffset = clampOffset(scanOffset, results.length, size);
  const page = results.slice(scanOffset, scanOffset + size);
  updatePager('scan', scanOffset, page.length, results.length, size);
  $('#scan-results').innerHTML = page.length ? page.map((r) => `
    <tr>
      <td class="col-check"><input type="checkbox" value="${esc(r.ip)}" aria-label="Select ${esc(r.ip)}" ${scanUnticked.has(r.ip) ? '' : 'checked'}></td>
      <td><span class="cell-ip"><span class="status-dot active"></span>${esc(r.ip)}</span></td>
      <td>${orDash(r.hostname)}</td>
      <td class="mono small nowrap">${r.mac ? esc(r.mac) : '<span class="empty-cell tip" data-tip="Only known for devices on the server\'s own subnets" tabindex="0">—</span>'}</td>
      <td class="num">${r.latency_ms != null ? `${r.latency_ms.toFixed(1)} ms` : '<span class="empty-cell tip" data-tip="No ping reply; found via open port" tabindex="0">—</span>'}</td>
      <td>${portList(r.services, '<span class="empty-cell">None detected</span>')}</td>
      <td>${r.host_id
        ? `<button class="chip success" data-open="${r.host_id}">${icon('check')}Saved</button>`
        : '<span class="chip">New</span>'}</td>
    </tr>`).join('')
    : emptyRow(7, 'scan', running ? 'Scanning…' : 'No active hosts found',
      running ? 'Active hosts appear here as soon as they respond.' : 'Nothing answered in this range. Check the range or try other ports.');
  updateSelection();
}

$('#scan-results').addEventListener('change', (e) => {
  if (e.target.type !== 'checkbox') return;
  if (e.target.checked) scanUnticked.delete(e.target.value); else scanUnticked.add(e.target.value);
  updateSelection();
});
$('#scan-select-all').addEventListener('change', (e) => {
  scanUnticked.clear();
  if (!e.target.checked) scanResults.forEach((r) => scanUnticked.add(r.ip));
  updateSelection();
});
$('#scan-page-size').addEventListener('change', () => { scanOffset = 0; renderScanResults(scanResults); });
$('#scan-prev').addEventListener('click', () => { scanOffset = Math.max(0, scanOffset - scanPageSize()); renderScanResults(scanResults); });
$('#scan-next').addEventListener('click', () => { scanOffset += scanPageSize(); renderScanResults(scanResults); });

$('#save-btn').addEventListener('click', async (e) => {
  const hosts = selectedScanHosts()
    .map(({ ip, hostname, mac, latency_ms, services }) => ({ ip, hostname, mac, latency_ms, services }));
  if (!hosts.length) return toast('Select at least one host', true);
  await withLoading(e.currentTarget, 'Saving…', async () => {
    try {
      const res = await api('/hosts/bulk', {
        method: 'POST',
        body: { hosts, owner: $('#save-owner').value, role: $('#save-role').value, environment: $('#save-env').value },
      });
      toast(`Saved ${res.saved} host${res.saved === 1 ? '' : 's'} to the inventory`);
      refreshNavCount();
      await pollScan(); // refresh "Saved" markers
    } catch (err) { toast(err.message, true); }
  });
});

// ------------------------------------------------------------------ inventory
let searchTimer;
let inventoryOffset = 0;
let inventoryRequest = 0;
const inventoryPageSize = () => Number($('#inv-page-size').value);
// Any filter change starts again from the first page.
const reloadInventory = () => { inventoryOffset = 0; invSelected.clear(); loadInventory(); };
$('#inv-search').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(reloadInventory, 250); });
$('#inv-block').addEventListener('change', reloadInventory);
$('#inv-category').addEventListener('change', reloadInventory);
$('#inv-page-size').addEventListener('change', () => { inventoryOffset = 0; loadInventory(); });
$('#inv-prev').addEventListener('click', () => { inventoryOffset = Math.max(0, inventoryOffset - inventoryPageSize()); loadInventory(); });
$('#inv-next').addEventListener('click', () => { inventoryOffset += inventoryPageSize(); loadInventory(); });

// Blocks can change on the IP blocks page, so re-read them on each visit.
async function refreshBlockFilter() {
  let blocks;
  try { blocks = await api('/subnets'); } catch { return; } // the filter keeps its last options
  const select = $('#inv-block');
  const current = select.value;
  select.innerHTML = '<option value="">All IP blocks</option>'
    + blocks.map((b) => `<option value="${b.id}">${esc(b.name)} · ${esc(b.cidr)}</option>`).join('');
  select.value = current;
  if (current && !select.value) { select.value = ''; reloadInventory(); } // that block was deleted
}

const KPI_DEFS = [
  { key: 'hosts', label: 'Hosts', icon: 'server', color: '#60a5fa' },
  { key: 'services', label: 'Open ports', icon: 'layers', color: '#a5b2c7' },
  { key: 'dependencies', label: 'Dependencies', icon: 'link', color: '#c084fc' },
  { cat: 'DNS', label: 'DNS servers', icon: 'globe' },
  { cat: 'NTP', label: 'NTP servers', icon: 'clock' },
  { cat: 'DATABASE', label: 'DB servers', icon: 'database' },
];

function renderKpis(stats) {
  const byCat = Object.fromEntries(stats.service_categories.map((c) => [c.category, c.hosts]));
  $('#stats').innerHTML = KPI_DEFS.map((k) => {
    const value = k.key ? stats[k.key] : (byCat[k.cat] || 0);
    const c = k.color ? tc(k.color) : colorOf(k.cat);
    return `<div class="kpi">
      <span class="kpi-icon" style="color:${c};background:${c}1f">${icon(k.icon)}</span>
      <div><div class="kpi-value">${value.toLocaleString()}</div><div class="kpi-label">${esc(k.label)}</div></div>
    </div>`;
  }).join('');
}

function inventoryFilters() {
  const params = new URLSearchParams();
  const q = $('#inv-search').value.trim();
  if (q) params.set('q', q);
  if ($('#inv-block').value) params.set('subnet_id', $('#inv-block').value);
  if ($('#inv-category').value) params.set('category', $('#inv-category').value);
  return params;
}

async function loadInventory() {
  const params = inventoryFilters();
  const q = $('#inv-search').value.trim();
  $('#inv-export').href = `/api/hosts/export.csv?${params}`; // every match, not just this page
  const size = inventoryPageSize();
  params.set('limit', size);
  params.set('offset', inventoryOffset);
  const request = ++inventoryRequest;
  try {
    const [page, stats, addresses] = await Promise.all([api('/hosts?' + params), api('/stats'), api('/hosts/addresses')]);
    if (request !== inventoryRequest) return; // a newer filter change already won
    // Deleting the last row of the last page leaves this page past the end.
    if (page.total && inventoryOffset >= page.total) {
      inventoryOffset = Math.floor((page.total - 1) / size) * size;
      return loadInventory();
    }
    const hosts = page.items;
    inventoryTotal = page.total;
    renderKpis(stats);
    $('#nav-count').textContent = stats.hosts || '';
    const filtered = q || $('#inv-block').value || $('#inv-category').value;
    $('#inv-count').textContent = filtered ? `${page.total} of ${stats.hosts} hosts` : `${page.total} hosts`;
    const last = inventoryOffset + hosts.length;
    $('#inv-pager').hidden = !page.total;
    $('#inv-range').textContent = `${inventoryOffset + 1}–${last} of ${page.total}`;
    $('#inv-page').textContent = `Page ${Math.floor(inventoryOffset / size) + 1} of ${Math.ceil(page.total / size)}`;
    $('#inv-prev').disabled = inventoryOffset === 0;
    $('#inv-next').disabled = last >= page.total;
    $('#inv-ips').innerHTML = addresses.map((h) => `<option value="${esc(h.ip)}">${esc(h.hostname || '')}</option>`).join('');
    $('#inv-rows').innerHTML = hosts.length ? hosts.map((h) => `
      <tr data-open="${h.id}" class="${invSelected.has(h.id) ? 'is-selected' : ''}">
        <td class="col-check"><input type="checkbox" data-inv-select="${h.id}" aria-label="Select ${esc(h.ip)}"${invSelected.has(h.id) ? ' checked' : ''}></td>
        <td><span class="cell-ip"><span class="status-dot ${esc(h.status)}" title="${esc(h.status)}"></span>
          <button class="link-btn" data-open="${h.id}">${esc(h.ip)}</button></span></td>
        <td>${h.hostname ? `<span class="cell-strong">${esc(h.hostname)}</span>` : dash}</td>
        <td class="mono small nowrap">${h.mac ? `<span class="tip" tabindex="0" data-tip="${esc(h.mac_source === 'scan' ? 'Found by a scan' : 'Entered manually')}">${esc(h.mac)}</span>` : dash}</td>
        <td>${orDash(h.owner)}</td><td>${orDash(h.role)}</td><td>${orDash(h.environment)}</td>
        <td>${inventoryPorts(h)}</td>
        <td class="num ${h.uses_count ? '' : 'zero'}">${h.uses_count}</td>
        <td class="num ${h.used_by_count ? '' : 'zero'}">${h.used_by_count}</td>
        <td><span title="${esc(fmtDate(h.last_seen))}">${relTime(h.last_seen)}</span></td>
        <td class="col-actions"><div class="row-actions">
          <button class="btn btn-ghost btn-sm btn-icon tip" data-edit="${h.id}" data-tip="Edit" aria-label="Edit ${esc(h.ip)}">${icon('pencil')}</button>
          <button class="btn btn-danger-ghost btn-sm btn-icon tip" data-delete="${h.id}" data-ip="${esc(h.ip)}" data-ports="${h.services.length}" data-uses="${h.uses_count}" data-used-by="${h.used_by_count}"
            data-tip="Delete" aria-label="Delete ${esc(h.ip)}">${icon('trash')}</button>
        </div></td>
      </tr>`).join('')
      : (filtered
        ? emptyRow(12, 'search', 'No matching hosts', 'Try a different search term, IP block or service type.')
        : emptyRow(12, 'server', 'Your inventory is empty', 'Scan an IP range and save the active hosts to start building the inventory.',
          `<a class="btn btn-primary" href="#scan">${icon('scan')}<span>Start a scan</span></a>`));
    syncInvSelection();
  } catch (err) { toast(err.message, true); }
}

async function refreshNavCount() {
  try { const s = await api('/stats'); $('#nav-count').textContent = s.hosts || ''; } catch { /* non-critical */ }
}

// ------------------------------------------------------------------ bulk edit
// Selection survives paging; changing the search or filters clears it.
const invSelected = new Set();
let inventoryTotal = 0;
const BULK_FIELDS = [
  ['owner', 'Owner', 'text', 200], ['role', 'Role', 'text', 200], ['environment', 'Environment', 'text', 100],
  ['os', 'Operating system', 'text', 200], ['status', 'Status', 'status'], ['description', 'Description', 'textarea', 2000],
];
const bulkDlg = $('#bulk-dlg');

function syncInvSelection() {
  const boxes = $$('[data-inv-select]');
  boxes.forEach((b) => { b.checked = invSelected.has(Number(b.dataset.invSelect)); b.closest('tr').classList.toggle('is-selected', b.checked); });
  const all = $('#inv-check-all');
  const on = boxes.filter((b) => b.checked).length;
  all.checked = boxes.length > 0 && on === boxes.length;
  all.indeterminate = on > 0 && on < boxes.length;
  all.disabled = !boxes.length;
  const n = invSelected.size;
  $('#inv-selbar').hidden = !n;
  if (!n) return;
  $('#inv-sel-count').innerHTML = `<b>${n.toLocaleString()}</b> ${n === 1 ? 'host' : 'hosts'} selected`;
  const filtered = [...inventoryFilters().keys()].length > 0;
  $('#inv-sel-all').hidden = n >= inventoryTotal;
  $('#inv-sel-all').textContent = `Select all ${inventoryTotal.toLocaleString()} ${filtered ? 'matching hosts' : 'hosts'}`;
  $('#inv-bulk-edit span').textContent = `Edit ${plural(n, 'host')}`;
}

$('#inv-rows').addEventListener('change', (e) => {
  const box = e.target.closest('[data-inv-select]');
  if (!box) return;
  const id = Number(box.dataset.invSelect);
  if (box.checked) invSelected.add(id); else invSelected.delete(id);
  syncInvSelection();
});
$('#inv-check-all').addEventListener('change', (e) => {
  $$('[data-inv-select]').forEach((b) => { const id = Number(b.dataset.invSelect); if (e.target.checked) invSelected.add(id); else invSelected.delete(id); });
  syncInvSelection();
});
$('#inv-sel-clear').addEventListener('click', () => { invSelected.clear(); syncInvSelection(); });
$('#inv-sel-all').addEventListener('click', async () => {
  try {
    const r = await api(`/hosts/ids?${inventoryFilters()}`);
    r.ids.forEach((id) => invSelected.add(id));
    if (r.truncated) toast(`Selected the first ${r.ids.length.toLocaleString()} hosts: that's the most one edit can change`, true);
  } catch (err) { return toast(err.message, true); }
  syncInvSelection();
});

function bulkInput(key, kind, max) {
  if (kind === 'status') return `<select id="bulk-v-${key}" disabled>${['active', 'inactive', 'reserved', 'decommissioned'].map((s) => `<option>${s}</option>`).join('')}</select>`;
  if (kind === 'textarea') return `<textarea id="bulk-v-${key}" rows="2" maxlength="${max}" disabled></textarea>`;
  return `<input id="bulk-v-${key}" maxlength="${max}" autocomplete="off" disabled${key === 'environment' ? ' list="env-options"' : ''}>`;
}
function openBulkEdit() {
  const n = invSelected.size;
  if (!n || !canWrite()) return;
  $('#bulk-title').textContent = `Edit ${plural(n, 'host')}`;
  $('#bulk-fields').innerHTML = BULK_FIELDS.map(([key, label, kind, max]) => `
    <label class="bulk-label" for="bulk-m-${key}" id="bulk-l-${key}">${esc(label)}</label>
    <select id="bulk-m-${key}" data-bulk-mode="${key}" aria-labelledby="bulk-l-${key}">
      <option value="keep">Leave as it is</option><option value="set">Set to</option>${kind === 'status' ? '' : '<option value="clear">Clear</option>'}
    </select>
    ${bulkInput(key, kind, max)}`).join('');
  $('#bulk-error').classList.add('hidden');
  syncBulk();
  bulkDlg.showModal();
  $('#bulk-m-owner').focus();
}
function bulkBody() {
  const body = { ids: [...invSelected], set: {}, clear: [] };
  for (const [key] of BULK_FIELDS) {
    const mode = $(`#bulk-m-${key}`).value;
    if (mode === 'set') body.set[key] = $(`#bulk-v-${key}`).value.trim();
    if (mode === 'clear') body.clear.push(key);
  }
  return body;
}
function syncBulk() {
  for (const [key] of BULK_FIELDS) {
    const mode = $(`#bulk-m-${key}`).value;
    $(`#bulk-v-${key}`).disabled = mode !== 'set';
    $(`#bulk-l-${key}`).classList.toggle('bulk-row-on', mode !== 'keep');
  }
  const b = bulkBody();
  const changes = Object.keys(b.set).length + b.clear.length;
  $('#bulk-apply').disabled = !changes;
  $('#bulk-apply span').textContent = changes ? `Apply to ${plural(b.ids.length, 'host')}` : 'Apply';
}
$('#bulk-fields').addEventListener('change', (e) => {
  const mode = e.target.closest('[data-bulk-mode]');
  syncBulk();
  if (mode && mode.value === 'set') $(`#bulk-v-${mode.dataset.bulkMode}`).focus();
});
$('#bulk-fields').addEventListener('input', syncBulk);
['input', 'change'].forEach((t) => $('#bulk-fields').addEventListener(t, () => $('#bulk-error').classList.add('hidden')));
$('#inv-bulk-edit').addEventListener('click', openBulkEdit);
['#bulk-close', '#bulk-cancel'].forEach((id) => $(id).addEventListener('click', () => bulkDlg.close()));
$('#bulk-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const body = bulkBody();
  const empty = Object.entries(body.set).find(([, v]) => !v);
  if (empty) {
    $('#bulk-error').textContent = `Type a value for ${BULK_FIELDS.find(([k]) => k === empty[0])[1].toLowerCase()}, or choose Clear.`;
    $('#bulk-error').classList.remove('hidden');
    return $(`#bulk-v-${empty[0]}`).focus();
  }
  return withLoading($('#bulk-apply'), 'Saving…', async () => {
    let r;
    try { r = await api('/hosts/bulk-edit', { method: 'POST', body }); } catch (err) {
      $('#bulk-error').textContent = `Couldn't save: ${err.message}`;
      $('#bulk-error').classList.remove('hidden');
      return;
    }
    bulkDlg.close();
    toast(r.updated
      ? `Updated ${plural(r.updated, 'host')}${r.unchanged ? ` (${r.unchanged} already had these values)` : ''}`
      : 'Nothing changed: the selected hosts already had these values');
    invSelected.clear();
    loadInventory();
    refreshBlocksView();
  });
});

// ------------------------------------------------------------------ CSV import
// Two steps: /check shows what would happen (nothing saved), then Import.
const importDlg = $('#import-dlg');
const IMPORT_MAX = 2 * 1024 * 1024;
const IMPORT_TEMPLATE = 'ip,hostname,mac,owner,role,environment,os,status,services,uses,description\r\n'
  + '10.0.10.21,app01.example.local,00:1a:2b:3c:4d:5e,Platform team,App-Server,prod,Ubuntu 24.04,active,SSH/22 HTTPS/443,NTP->10.0.10.1 DNS->10.0.10.2,Order service\r\n'
  + '10.0.10.40,,,Network team,Printer,,,reserved,,,Reserved for the 2nd floor printer\r\n';
const IMPORT_FIELDS = { hostname: 'hostname', mac: 'MAC', owner: 'owner', role: 'role', environment: 'env', os: 'OS', status: 'status', description: 'description' };
let importText = null;
let importName = '';
let importCheck = 0;

function openImport() {
  importText = null; importName = '';
  $('#import-file').value = '';
  $('#import-file-label').innerHTML = '<b>Choose a CSV file</b> or drop it here';
  $('#import-result').innerHTML = '';
  $('#import-error').classList.add('hidden');
  $('#import-run').disabled = true;
  $('#import-run span').textContent = 'Import';
  importDlg.showModal();
}
const importMode = () => $('[name="import-mode"]:checked').value;
function importFail(msg) {
  $('#import-result').innerHTML = '';
  $('#import-error').textContent = msg;
  $('#import-error').classList.remove('hidden');
  $('#import-run').disabled = true;
}

async function useImportFile(file) {
  if (!file) return;
  if (file.size > IMPORT_MAX) return importFail(`${file.name} is ${fmtSize(file.size)}; the limit is 2 MB. Split it into smaller files.`);
  importName = file.name;
  $('#import-file-label').innerHTML = `<b>${esc(file.name)}</b> · ${esc(fmtSize(file.size))} · <span class="link-btn">choose another</span>`;
  try { importText = await file.text(); } catch { return importFail('Couldn\'t read that file.'); }
  checkImport();
}

async function checkImport() {
  if (importText == null) return;
  const request = ++importCheck;
  $('#import-error').classList.add('hidden');
  $('#import-result').innerHTML = '<p class="muted small">Checking the file…</p>';
  $('#import-run').disabled = true;
  let r;
  try { r = await api('/hosts/import/check', { method: 'POST', body: { csv: importText, mode: importMode() } }); } catch (err) {
    if (request === importCheck) importFail(err.message);
    return;
  }
  if (request !== importCheck) return;
  renderImport(r, false);
  const n = r.add + r.update;
  $('#import-run').disabled = !n;
  $('#import-run span').textContent = n ? `Import ${plural(n, 'host')}` : 'Nothing to import';
}

function importChanges(p) {
  const bits = Object.entries(p.changes).map(([k, v]) => `<span class="muted">${esc(IMPORT_FIELDS[k] || k)}:</span> ${esc(v.length > 60 ? v.slice(0, 57) + '…' : v)}`);
  if (p.services.length) bits.push(`<span class="muted">ports +</span> ${esc(p.services.join(' '))}`);
  if (p.uses.length) bits.push(`<span class="muted">uses +</span> ${esc(p.uses.join(' '))}`);
  return bits.join(' · ') || dash;
}

function renderImport(r, done) {
  const chip = (n, cls, label) => (n ? `<span class="chip ${cls}">${esc(`${n.toLocaleString()} ${label}`)}</span>` : '');
  let html = `<div class="import-summary">${chip(r.rows, '', r.rows === 1 ? 'row' : 'rows')}
    ${chip(r.add, 'success', done ? 'added' : 'to add')}${chip(r.update, 'info', done ? 'updated' : 'to update')}
    ${chip(r.unchanged, '', 'already up to date')}${chip(r.skip, '', 'existing, left unchanged')}${chip(r.invalid, 'danger', r.invalid === 1 ? 'row with a problem' : 'rows with problems')}</div>`;
  const notes = [`Columns read: ${r.columns.join(', ')}.`];
  if (r.ignored.length) notes.push(`Ignored: ${r.ignored.join(', ')}.`);
  html += `<p class="import-note">${esc(notes.join(' '))}</p>`;
  if (r.errors.length) {
    html += `<p class="import-section">Rows left out${r.invalid > r.errors.length ? ` (first ${r.errors.length})` : ''}</p>
      <div class="import-table"><table class="table"><thead><tr><th>Line</th><th>Value</th><th>Problem</th></tr></thead><tbody>
      ${r.errors.map((e) => `<tr><td class="tabular">${e.line}</td><td class="mono">${orDash(e.ip)}</td><td>${esc(e.message)}</td></tr>`).join('')}</tbody></table></div>`;
  }
  if (!done && r.preview.length) {
    const n = r.add + r.update;
    html += `<p class="import-section">What will change${n > r.preview.length ? ` (first ${r.preview.length} of ${n.toLocaleString()})` : ''}</p>
      <div class="import-table"><table class="table"><thead><tr><th>Line</th><th>Address</th><th></th><th>Values</th></tr></thead><tbody>
      ${r.preview.map((p) => `<tr><td class="tabular">${p.line}</td><td class="mono nowrap">${esc(p.ip)}</td>
        <td>${p.action === 'add' ? '<span class="chip success">New</span>' : '<span class="chip info">Update</span>'}</td><td>${importChanges(p)}</td></tr>`).join('')}</tbody></table></div>`;
  }
  $('#import-result').innerHTML = html;
}

$('#inv-import').addEventListener('click', openImport);
['#import-close', '#import-cancel'].forEach((id) => $(id).addEventListener('click', () => importDlg.close()));
importDlg.addEventListener('click', (e) => { if (e.target === importDlg) importDlg.close(); });
$('#import-file').addEventListener('change', (e) => useImportFile(e.target.files[0]));
$$('[name="import-mode"]').forEach((r) => r.addEventListener('change', checkImport));
const drop = $('#import-drop');
['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('is-over'); }));
['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, () => drop.classList.remove('is-over')));
drop.addEventListener('drop', (e) => { e.preventDefault(); useImportFile(e.dataTransfer.files[0]); });
$('#import-template').addEventListener('click', () => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([IMPORT_TEMPLATE], { type: 'text/csv' }));
  a.download = 'ipsphere-import-template.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});
$('#import-form').addEventListener('submit', (e) => {
  e.preventDefault();
  if (importText == null) return;
  return withLoading($('#import-run'), 'Importing…', async () => {
    let r;
    try { r = await api('/hosts/import', { method: 'POST', body: { csv: importText, mode: importMode() } }); } catch (err) { return importFail(err.message); }
    importDlg.close();
    const parts = [];
    if (r.add) parts.push(`${r.add.toLocaleString()} added`);
    if (r.update) parts.push(`${r.update.toLocaleString()} updated`);
    if (r.invalid) parts.push(`${r.invalid.toLocaleString()} left out`);
    toast(`Imported ${importName}: ${parts.join(', ') || 'nothing changed'}`);
    loadInventory();
  });
});

document.addEventListener('click', async (e) => {
  const del = e.target.closest('[data-delete]');
  if (del) {
    e.stopPropagation();
    const { ip, ports, uses, usedBy } = del.dataset;
    const ok = await confirmDialog({
      title: `Delete ${ip}?`,
      body: `${(() => {
          const items = [Number(ports) && plural(ports, 'recorded open port'), Number(uses) && `${plural(uses, 'dependency', 'dependencies')} this server uses`].filter(Boolean);
          return items.length
            ? `<p>This permanently removes the host from the inventory, together with:</p><ul>${items.map((i) => `<li>${i}</li>`).join('')}</ul>`
            : '<p>This permanently removes the host from the inventory.</p>';
        })()}
        ${Number(usedBy) ? `<p class="dialog-note">${plural(usedBy, 'server')} that use${Number(usedBy) === 1 ? 's' : ''} this host keep${Number(usedBy) === 1 ? 's' : ''} ${Number(usedBy) === 1 ? 'its' : 'their'} records; it will show as “not in inventory” there.</p>` : ''}
        <p class="muted">This can't be undone. Re-scanning will add the IP back as a new host.</p>`,
      confirmLabel: 'Delete host',
    });
    if (!ok) return;
    try {
      await api('/hosts/' + del.dataset.delete, { method: 'DELETE' });
      toast(`Deleted ${del.dataset.ip}`);
      loadInventory();
    } catch (err) { toast(err.message, true); }
    return;
  }
  const edit = e.target.closest('[data-edit]');
  if (edit) return openEdit(Number(edit.dataset.edit));
  const morePorts = e.target.closest('[data-open-ports]');
  if (morePorts) return openHost(Number(morePorts.dataset.openPorts), 'ports');
  if (e.target.closest('.col-check')) return;   // selecting a row, not opening it
  const open = e.target.closest('[data-open]');
  if (open) openHost(Number(open.dataset.open));
});

// ------------------------------------------------------------------ edit host dialog
const editDlg = $('#edit-host');
const editForm = $('#edit-form');
const EDIT_FIELDS = ['hostname', 'mac', 'owner', 'role', 'environment', 'os', 'status', 'description'];
// Same rule as the API: 12 hex digits, any of : - . or none between them.
const macOk = (v) => !v.trim() || /^[0-9a-f]{12}$/i.test(v.replace(/[\s:.-]/g, ''));
const MAC_HINT = 'Use 12 hex digits, like 00:1a:2b:3c:4d:5e';
const macSource = (h) => (h.mac ? (h.mac_source === 'scan' ? '· found by a scan' : '· entered manually') : '');
const HOSTNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9])?$/;
let editing = null;
let editSnapshot = '';
const editState = () => JSON.stringify(EDIT_FIELDS.map((k) => editForm.elements[k].value.trim()));

function setEditError(msg) {
  $('#edit-error').textContent = msg || '';
  $('#edit-error').classList.toggle('hidden', !msg);
}

function validateHostname() {
  const input = editForm.elements.hostname;
  const v = input.value.trim();
  const ok = !v || HOSTNAME_RE.test(v);
  input.setAttribute('aria-invalid', String(!ok));
  $('#edit-hostname-error').textContent = ok ? '' : 'Use letters, digits, dots, hyphens or underscores (no spaces).';
  $('#edit-hostname-error').classList.toggle('hidden', ok);
  return ok;
}

function validateMac() {
  const input = editForm.elements.mac;
  const ok = macOk(input.value);
  input.setAttribute('aria-invalid', String(!ok));
  $('#edit-mac-error').textContent = ok ? '' : MAC_HINT;
  $('#edit-mac-error').classList.toggle('hidden', ok);
  return ok;
}

async function openEdit(id) {
  try {
    const h = await api('/hosts/' + id);
    editing = h;
    $('#edit-ip').textContent = h.hostname ? `${h.ip} · ${h.hostname}` : h.ip;
    EDIT_FIELDS.forEach((k) => { editForm.elements[k].value = h[k] ?? ''; });
    if (!editForm.elements.status.value) editForm.elements.status.value = 'active';
    $('#edit-mac-source').textContent = macSource(h);
    validateHostname();
    validateMac();
    setEditError('');
    editSnapshot = editState();
    editDlg.showModal();
    editForm.elements.hostname.focus();
  } catch (err) { toast(err.message, true); }
}

guardDialog(editDlg, {
  isDirty: () => editState() !== editSnapshot,
  describe: () => `<span class="mono">${esc(editing.ip)}</span>`,
  focus: () => editForm.elements.hostname,
  closeButtons: [$('#edit-cancel'), $('#edit-close')],
});
editForm.elements.hostname.addEventListener('blur', validateHostname);
editForm.elements.mac.addEventListener('blur', validateMac);
editForm.elements.mac.addEventListener('input', () => { if (editForm.elements.mac.getAttribute('aria-invalid') === 'true') validateMac(); });
editForm.elements.hostname.addEventListener('input', () => {
  if (editForm.elements.hostname.getAttribute('aria-invalid') === 'true') validateHostname();
});
editForm.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); editForm.requestSubmit(); }
});

editForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!validateHostname()) { editForm.elements.hostname.focus(); return; }
  if (!validateMac()) { editForm.elements.mac.focus(); return; }
  if (editState() === editSnapshot) { editDlg.close(); return; } // nothing changed
  const body = Object.fromEntries(EDIT_FIELDS.map((k) => [k, editForm.elements[k].value.trim()]));
  setEditError('');
  await withLoading($('#edit-save'), 'Saving…', async () => {
    try {
      await api('/hosts/' + editing.id, { method: 'PUT', body });
      editDlg.close();
      toast(`Saved changes to ${editing.ip}`);
      loadInventory();
      refreshBlocksView();
      if (currentHost && currentHost.id === editing.id && !$('#drawer').classList.contains('hidden')) openHost(editing.id);
    } catch (err) {
      setEditError(`Couldn't save: ${err.message}`);
    }
  });
});

// ------------------------------------------------------------------ host drawer
let currentHost = null;
let lastFocus = null;

$('#d-close').addEventListener('click', closeDrawer);
$('#drawer-scrim').addEventListener('click', closeDrawer);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('dialog[open]') && !$('#drawer').classList.contains('hidden')) closeDrawer();
});
function closeDrawer() {
  $('#drawer').classList.add('hidden');
  document.body.style.overflow = '';
  if ($('#tab-inventory').classList.contains('active')) loadInventory();
  if ($('#tab-topology').classList.contains('active')) loadTopology();
  refreshBlocksView();
  refreshDashboard();
  if (lastFocus && document.contains(lastFocus)) lastFocus.focus();
}

$$('.subtab').forEach((b) => b.addEventListener('click', () => showSub(b.dataset.sub)));
function showSub(name) {
  $$('.subtab').forEach((b) => {
    const on = b.dataset.sub === name;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', on);
  });
  $$('.sub').forEach((s) => s.classList.toggle('active', s.id === 'sub-' + name));
  if (name === 'flow' && currentHost) drawHostGraph(currentHost.id);
}

const STATUS_CHIP = { active: 'success', inactive: 'danger', decommissioned: 'danger', reserved: 'warning' };

function renderTarget(addr, hostId, name) {
  return hostId
    ? `<button class="link-btn mono" data-open="${hostId}">${esc(addr)}</button>${name ? ` <span class="muted">${esc(name)}</span>` : ''}`
    : `<span class="mono">${esc(addr)}</span>${name ? ` <span class="muted">${esc(name)}</span>` : ''} <span class="chip warning">Not in inventory</span>`;
}

async function openHost(id, sub = 'overview') {
  try {
    const h = await api('/hosts/' + id);
    const switchedHost = !currentHost || currentHost.id !== id;
    if ($('#drawer').classList.contains('hidden')) lastFocus = document.activeElement;
    currentHost = h;
    $('#drawer').classList.remove('hidden');
    document.body.style.overflow = 'hidden';

    $('#d-title').textContent = h.ip;
    $('#d-sub').textContent = [h.hostname, h.mac, h.os].filter(Boolean).join(' · ') || 'No hostname recorded';
    $('#d-chips').innerHTML = [
      `<span class="chip ${STATUS_CHIP[h.status] || ''}">${esc(h.status)}</span>`,
      h.role && `<span class="chip">${esc(h.role)}</span>`,
      h.environment && `<span class="chip info">${esc(h.environment)}</span>`,
      h.owner && `<span class="chip">Owner: ${esc(h.owner)}</span>`,
    ].filter(Boolean).join('');

    const form = $('#host-form');
    ['hostname', 'mac', 'owner', 'role', 'environment', 'os', 'status', 'description'].forEach((k) => { form.elements[k].value = h[k] ?? ''; });
    $('#d-mac-source').textContent = macSource(h);
    $('#d-seen').innerHTML = `
      <dt>First seen</dt><dd>${esc(fmtDate(h.first_seen))}</dd>
      <dt>Last seen</dt><dd>${esc(fmtDate(h.last_seen))} <span class="muted">(${relTime(h.last_seen)})</span></dd>
      <dt>Last updated</dt><dd>${esc(fmtDate(h.updated_at))}</dd>`;

    // Open ports tab: one row per detected port, lowest first.
    const ports = [...h.services].sort((a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol));
    $('#d-port-count').textContent = ports.length || '';
    const cats = new Set(ports.map((p) => p.category));
    $('#d-ports-summary').textContent = ports.length
      ? `${ports.length} port${ports.length === 1 ? '' : 's'} · ${cats.size} service type${cats.size === 1 ? '' : 's'}` : '';
    $('#d-ports').innerHTML = ports.length ? ports.map((p) => `
      <tr>
        <td class="col-port mono cell-strong tabular">${p.port}</td>
        <td><span class="chip">${esc(p.protocol.toUpperCase())}</span></td>
        <td class="cell-strong">${esc(p.service)}</td>
        <td>${catBadge(p.category)}</td>
        <td><span title="${esc(fmtDate(p.last_seen))}">${relTime(p.last_seen)}</span></td>
      </tr>`).join('')
      : emptyRow(5, 'layers', 'No open ports detected', 'Scan this IP and save it to the inventory to record its open ports.');
    $$('#d-ports .empty-state').forEach((el) => el.classList.add('compact'));
    $('#d-ports-note').textContent = ports.length
      ? 'Detected by network scans: TCP ports that accepted a connection, plus DNS and NTP over UDP. Every scan that reaches this IP updates the list automatically: new ports are added, ports that closed are removed.' : '';

    const depTotal = h.uses.length + h.used_by.length;
    $('#d-dep-count').textContent = depTotal || '';

    // The button carries what the confirmation dialog needs to describe the record.
    const label = (ip, name) => (name ? `${ip} (${name})` : ip);
    const removeBtn = (d, source, target) =>
      `<button class="btn btn-danger-ghost btn-sm btn-icon tip" data-dep-delete="${d.id}" data-category="${esc(d.category)}"
        data-source="${esc(source)}" data-target="${esc(target)}" data-port="${d.port || ''}" data-found="${esc(d.discovered_by)}"
        data-tip="Remove" aria-label="Remove ${esc(d.category)} dependency on ${esc(target)}">${icon('trash')}</button>`;
    const self = label(h.ip, h.hostname);
    const depActions = (d, source, target) => `<div class="row-actions">
        <button class="btn btn-ghost btn-sm btn-icon tip" data-dep-edit="${d.id}" data-tip="Edit"
          aria-label="Edit ${esc(d.category)} dependency on ${esc(target)}">${icon('pencil')}</button>
        ${removeBtn(d, source, target)}</div>`;

    $('#d-uses').innerHTML = h.uses.length ? h.uses.map((d) => `
      <tr>
        <td>${catBadge(d.category)}</td>
        <td>${renderTarget(d.target_address, d.target_host_id, d.target_hostname || d.target_name)}</td>
        <td class="num mono">${d.port || dash}</td>
        <td><span class="chip">${esc(d.discovered_by)}</span></td>
        <td>${orDash(d.notes)}</td>
        <td class="col-actions">${depActions(d, self, label(d.target_address, d.target_hostname || d.target_name))}</td>
      </tr>`).join('')
      : emptyRow(6, 'link', 'No dependencies recorded', 'Add one below, or run auto-discovery to find NTP, DNS and database servers.');

    $('#d-usedby').innerHTML = h.used_by.length ? h.used_by.map((d) => `
      <tr>
        <td>${catBadge(d.category)}</td>
        <td>${renderTarget(d.source_ip, d.source_host_id, d.source_hostname)}</td>
        <td class="num mono">${d.port || dash}</td>
        <td><span class="chip">${esc(d.discovered_by)}</span></td>
        <td class="col-actions">${depActions(d, label(d.source_ip, d.source_hostname), self)}</td>
      </tr>`).join('')
      : emptyRow(5, 'server', 'Not used by any recorded server', 'Run auto-discovery on servers that connect to this one.');
    $$('#d-uses .empty-state, #d-usedby .empty-state').forEach((el) => el.classList.add('compact'));

    $('#ssh-result').classList.add('hidden');
    if (switchedHost) presetDiscoverForm(h);
    showSub(sub);
    if (switchedHost) $('#d-close').focus();
  } catch (err) { toast(err.message, true); }
}

$('#host-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = Object.fromEntries(new FormData(e.target));
  if (!macOk(body.mac || '')) { toast(`MAC address: ${MAC_HINT}`, true); e.target.elements.mac.focus(); return; }
  await withLoading(e.submitter || $('#host-form button'), 'Saving…', async () => {
    try { await api('/hosts/' + currentHost.id, { method: 'PUT', body }); toast('Host details saved'); await openHost(currentHost.id); } catch (err) { toast(err.message, true); }
  });
});

const DEFAULT_PORT = { NTP: 123, DNS: 53, DATABASE: 5432, AUTH: 389, MAIL: 25, WEB: 443, CACHE: 6379, QUEUE: 5672, FILE: 2049, MGMT: 22 };
$('#dep-category').addEventListener('change', (e) => { $('#dep-form').elements.port.value = DEFAULT_PORT[e.target.value] ?? ''; });

$('#dep-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  const body = { ...f, port: Number(f.port || 0), protocol: ['NTP', 'DNS'].includes(f.category) ? 'udp' : 'tcp' };
  await withLoading(e.submitter || $('#dep-form button'), 'Adding…', async () => {
    try {
      await api(`/hosts/${currentHost.id}/dependencies`, { method: 'POST', body });
      e.target.reset();
      $('#dep-category').dispatchEvent(new Event('change'));
      toast('Dependency added');
      await openHost(currentHost.id, 'deps');
    } catch (err) { toast(err.message, true); }
  });
});

// ------------------------------------------------------------------ edit dependency dialog
const depDlg = $('#edit-dep');
const depForm = $('#edit-dep-form');
const DEP_FIELDS = ['category', 'target_address', 'port', 'notes'];
let editingDep = null;
let depSnapshot = '';
const depState = () => JSON.stringify(DEP_FIELDS.map((k) => depForm.elements[k].value.trim()));

function isValidIp(v) {
  if (v.includes(':')) return /^[0-9a-fA-F:.]+$/.test(v); // IPv6 - the API does the strict check
  const parts = v.split('.');
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

function setFieldError(input, errEl, msg) {
  input.setAttribute('aria-invalid', String(Boolean(msg)));
  errEl.textContent = msg || '';
  errEl.classList.toggle('hidden', !msg);
  return !msg;
}
const validateDepTarget = () => {
  const v = depForm.elements.target_address.value.trim();
  return setFieldError(depForm.elements.target_address, $('#edit-dep-target-error'),
    !v ? 'Enter the IP address of the server being used.' : (isValidIp(v) ? '' : 'Enter a valid IPv4 or IPv6 address.'));
};
const validateDepPort = () => {
  const raw = depForm.elements.port.value.trim();
  const ok = raw === '' || (/^\d+$/.test(raw) && Number(raw) <= 65535);
  return setFieldError(depForm.elements.port, $('#edit-dep-port-error'), ok ? '' : 'Port must be 0–65535.');
};

function openDepEdit(depId) {
  const h = currentHost;
  const asSource = h.uses.find((d) => d.id === depId);
  const asTarget = h.used_by.find((d) => d.id === depId);
  const d = asSource || asTarget;
  if (!d) return;
  const source = asSource ? { ip: h.ip, name: h.hostname } : { ip: d.source_ip, name: d.source_hostname };
  editingDep = { ...d, source };
  $('#edit-dep-sub').innerHTML = `<span class="mono">${esc(source.ip)}</span>${source.name ? ` (${esc(source.name)})` : ''} uses…`;
  depForm.elements.category.value = d.category;
  depForm.elements.target_address.value = asSource ? d.target_address : h.ip;
  depForm.elements.port.value = d.port || '';
  depForm.elements.notes.value = d.notes || '';
  const discovered = d.discovered_by !== 'manual';
  $('#edit-dep-note').classList.toggle('hidden', !discovered);
  $('#edit-dep-note').textContent = discovered
    ? `Found by auto-discovery (${d.discovered_by}). Changing the service type, target or port marks it as a manual entry.`
    : '';
  [['target_address', 'edit-dep-target-error'], ['port', 'edit-dep-port-error']].forEach(([k, id]) => setFieldError(depForm.elements[k], $('#' + id), ''));
  $('#edit-dep-error').classList.add('hidden');
  depSnapshot = depState();
  depDlg.showModal();
  depForm.elements.category.focus();
}

guardDialog(depDlg, {
  isDirty: () => depState() !== depSnapshot,
  describe: () => `this ${esc(editingDep.category)} dependency`,
  focus: () => depForm.elements.category,
  closeButtons: [$('#edit-dep-cancel'), $('#edit-dep-close')],
});

// Switching service type moves the port along if it was still the old default.
let depPrevCategory = null;
depForm.elements.category.addEventListener('focus', (e) => { depPrevCategory = e.target.value; });
depForm.elements.category.addEventListener('change', (e) => {
  const port = depForm.elements.port;
  if (port.value === '' || Number(port.value) === DEFAULT_PORT[depPrevCategory]) port.value = DEFAULT_PORT[e.target.value] ?? port.value;
  depPrevCategory = e.target.value;
});
depForm.elements.target_address.addEventListener('blur', validateDepTarget);
depForm.elements.port.addEventListener('blur', validateDepPort);
['target_address', 'port'].forEach((k) => depForm.elements[k].addEventListener('input', () => {
  if (depForm.elements[k].getAttribute('aria-invalid') === 'true') (k === 'port' ? validateDepPort : validateDepTarget)();
}));
depForm.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); depForm.requestSubmit(); }
});

depForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const okTarget = validateDepTarget();
  const okPort = validateDepPort();
  if (!okTarget || !okPort) { (okTarget ? depForm.elements.port : depForm.elements.target_address).focus(); return; }
  if (depState() === depSnapshot) { depDlg.close(); return; }
  const f = Object.fromEntries(DEP_FIELDS.map((k) => [k, depForm.elements[k].value.trim()]));
  const body = {
    category: f.category,
    target_address: f.target_address,
    port: Number(f.port || 0),
    protocol: ['NTP', 'DNS'].includes(f.category) ? 'udp' : 'tcp',
    notes: f.notes,
  };
  $('#edit-dep-error').classList.add('hidden');
  await withLoading($('#edit-dep-save'), 'Saving…', async () => {
    try {
      await api('/dependencies/' + editingDep.id, { method: 'PUT', body });
      depDlg.close();
      toast('Dependency updated');
      await openHost(currentHost.id, 'deps');
    } catch (err) {
      $('#edit-dep-error').textContent = `Couldn't save: ${err.message}`;
      $('#edit-dep-error').classList.remove('hidden');
    }
  });
});

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-dep-edit]');
  if (btn) openDepEdit(Number(btn.dataset.depEdit));
});

document.addEventListener('click', async (e) => {
  const del = e.target.closest('[data-dep-delete]');
  if (!del) return;
  const { category, source, target, port, found } = del.dataset;
  const ok = await confirmDialog({
    title: `Remove ${category} dependency?`,
    body: `<p><span class="mono">${esc(source)}</span> will no longer be recorded as using <b>${esc(category)}</b> on
        <span class="mono">${esc(target)}</span>${port ? `, port ${esc(port)}` : ''}.</p>
      ${found !== 'manual' ? `<p class="dialog-note">This was found by auto-discovery (${esc(found)}). Running discovery again will add it back if the connection still exists.</p>` : ''}
      <p class="muted">Only this dependency record is removed. No host is deleted.</p>`,
    confirmLabel: 'Remove',
  });
  if (!ok) return;
  try {
    await api('/dependencies/' + del.dataset.depDelete, { method: 'DELETE' });
    toast('Dependency removed');
    openHost(currentHost.id, 'deps');
  } catch (err) { toast(err.message, true); }
});

// Discovery form: Linux = SSH only; Windows = WinRM (default) or OpenSSH.
const DISCOVER_HINTS = {
  'linux/ssh': 'Reads resolv.conf, chrony/ntp/timesyncd config and live TCP connections (ss/netstat).',
  'windows/winrm': 'Needs WinRM enabled (Enable-PSRemoting) and an admin account (DOMAIN\\user or user@domain); NTLM authentication. Port 5986 uses HTTPS. Reads DNS client settings, the W32Time source, the domain controller and live TCP connections.',
  'windows/ssh': 'Needs the Windows OpenSSH server. Runs the same PowerShell collection as WinRM.',
};
function syncDiscoverForm(resetPort = true) {
  const f = $('#ssh-form').elements;
  const windows = f.platform.value === 'windows';
  f.method.querySelector('[value=winrm]').disabled = !windows;
  if (!windows) f.method.value = 'ssh';
  const winrm = f.method.value === 'winrm';
  $$('#ssh-form .ssh-only').forEach((el) => el.classList.toggle('hidden', winrm));
  if (resetPort) f.port.value = winrm ? 5985 : 22;
  f.username.placeholder = windows ? 'CORP\\administrator' : 'root';
  $('#discover-hint').textContent = DISCOVER_HINTS[`${f.platform.value}/${f.method.value}`];
}
$('#ssh-form').elements.platform.addEventListener('change', (e) => {
  e.target.form.elements.method.value = e.target.value === 'windows' ? 'winrm' : 'ssh';
  syncDiscoverForm();
});
$('#ssh-form').elements.method.addEventListener('change', () => syncDiscoverForm());

// Pre-select Windows when the scan or OS field suggests it.
function presetDiscoverForm(h) {
  const winPorts = new Set([135, 445, 3389, 5985]);
  const looksWindows = /windows/i.test(h.os || '') || h.services.some((s) => winPorts.has(s.port));
  const f = $('#ssh-form').elements;
  f.platform.value = looksWindows ? 'windows' : 'linux';
  f.method.value = looksWindows ? (h.services.some((s) => s.port === 5985) || !h.services.some((s) => s.port === 22) ? 'winrm' : 'ssh') : 'ssh';
  syncDiscoverForm();
}

// The server's SSH key differs from the one pinned at the first discovery.
// Only the user can tell a rebuilt server from an interception, so ask.
function confirmNewHostKey(d) {
  return confirmDialog({
    title: 'SSH host key changed',
    body: `<p>The server at <span class="mono">${esc(currentHost.ip)}</span> presented a different SSH key from last time. Your credentials were <b>not</b> sent.</p>
      <dl class="kv"><dt>Saved key</dt><dd class="mono">${esc(d.expected)}</dd><dt>New key</dt><dd class="mono">${esc(d.got)}</dd></dl>
      <p>If the server was reinstalled or its SSH keys were regenerated, this is expected. Otherwise someone may be intercepting the connection.
      Check the new key with the server's administrator (<span class="mono">ssh-keygen -lf</span> on the server) before trusting it.</p>`,
    confirmLabel: 'Trust new key and connect',
    icon: 'alert',
  });
}

$('#ssh-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  const body = { ...f, port: Number(f.port) || null };
  if (body.method === 'winrm') { delete body.private_key; delete body.key_passphrase; }
  Object.keys(body).forEach((k) => { if (body[k] === '' || body[k] === null) delete body[k]; });
  const discover = async () => {
    try {
      return await api(`/hosts/${currentHost.id}/discover`, { method: 'POST', body });
    } catch (err) {
      if (err.status !== 409 || err.detail?.code !== 'host_key_changed') throw err;
      if (!(await confirmNewHostKey(err.detail))) return null;
      return api(`/hosts/${currentHost.id}/discover`, { method: 'POST', body: { ...body, accept_new_host_key: true } });
    }
  };
  await withLoading($('#ssh-btn'), 'Connecting…', async () => {
    try {
      const r = await discover();
      if (!r) return;
      ['password', 'private_key', 'key_passphrase'].forEach((k) => { e.target.elements[k].value = ''; });
      const list = (items, fmt) => (items.length ? items.map(fmt).join(', ') : '<span class="muted">None found</span>');
      const rows = [
        ['Hostname', orDash(r.hostname)],
        ['Operating system', orDash(r.os)],
        r.domain ? ['Domain', esc(r.domain)] : null,
        ['DNS servers', list(r.dns, (d) => `<span class="mono">${esc(d.address)}</span>`)],
        ['NTP servers', list(r.ntp, (n) => `<span class="mono">${esc(n.address)}</span>${n.name ? ` (${esc(n.name)})` : ''}`)],
        r.platform === 'windows' ? ['Domain controller', list(r.auth, (a) => `<span class="mono">${esc(a.address)}</span>${a.name ? ` (${esc(a.name)})` : ''}`)] : null,
        ['Outbound', list(r.outbound, (o) => `${esc(o.service)} → <span class="mono">${esc(o.address)}:${o.port}</span>`)],
        ['Inbound clients', list(r.inbound, (o) => `<span class="mono">${esc(o.address)}</span> → ${esc(o.service)}`)],
        r.ssh_host_key ? ['SSH host key', `<span class="mono">${esc(r.ssh_host_key.fingerprint)}</span>${r.ssh_host_key.new ? ' <span class="chip">Saved</span>' : ''}`] : null,
        r.unknown_clients.length ? ['Not in inventory', list(r.unknown_clients, (c) => `<span class="mono">${esc(c.address)}</span>`) + ' <span class="muted">(save them to link)</span>'] : null,
      ].filter(Boolean);
      toast('Discovery complete');
      await openHost(currentHost.id, 'deps');
      $('#ssh-result').innerHTML = `
        <div class="result-head">${icon('check')}Discovery complete · ${r.dependencies_recorded} dependencies recorded</div>
        <dl class="kv">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>`;
      $('#ssh-result').classList.remove('hidden');
    } catch (err) { toast(err.message, true); }
  });
});

// ------------------------------------------------------------------ diagrams
// Diagram colours per theme: vis-network draws on a canvas, so CSS can't restyle it.
const GRAPH_THEMES = {
  dark: {
    text: '#e6ebf4', muted: '#a5b2c7', edgeText: '#8391a9', edgeHalo: '#0a1120', edge: '#3a4d70', focus: '#7fb0ff',
    center: ['#2563eb', '#60a5fa'], consumer: ['#16213a', '#3a4d70'], host: ['#13203a', '#3b82f6'],
    external: ['#121826', '#56657f'], provider: '#111a2c',
  },
  light: {
    text: '#0f172a', muted: '#475569', edgeText: '#64748b', edgeHalo: '#f8fafc', edge: '#94a3b8', focus: '#1d4ed8',
    center: ['#2563eb', '#1d4ed8'], consumer: ['#f1f5f9', '#94a3b8'], host: ['#eff6ff', '#3b82f6'],
    external: ['#f8fafc', '#94a3b8'], provider: '#ffffff',
  },
};
const graphTheme = () => GRAPH_THEMES[isLight() ? 'light' : 'dark'];
const nodeFont = () => ({ face: 'Inter, system-ui, sans-serif', size: 13, color: graphTheme().text, multi: false });
function graphGroups() {
  const g = graphTheme();
  const font = nodeFont();
  const box = ([bg, border], extra = {}) => ({
    shape: 'box', color: { background: bg, border, highlight: { background: bg, border: g.focus }, hover: { background: bg, border: g.focus } },
    borderWidth: 1, shapeProperties: { borderRadius: 8 }, font, ...extra,
  });
  return {
    center: box(g.center, { font: { ...font, color: '#ffffff', bold: { color: '#ffffff' } }, borderWidth: 2 }),
    consumer: box(g.consumer),
    host: box(g.host),
    external: box(g.external, { shapeProperties: { borderRadius: 8, borderDashes: [4, 4] }, font: { ...font, color: g.muted } }),
    category: { shape: 'box', shapeProperties: { borderRadius: 14 }, font: { ...font, size: 12, bold: true }, margin: { top: 6, bottom: 6, left: 12, right: 12 } },
    ...Object.fromEntries(META.categories.map((k) => [k, box([g.provider, colorOf(k)])])),
  };
}
const networks = new Map();
const graphInputs = new Map(); // container -> what it last drew, to redraw on a theme change

function makeNetwork(container, data, hierarchical) {
  graphInputs.set(container, [data, hierarchical]);
  const g = graphTheme();
  networks.get(container)?.destroy();
  networks.delete(container);
  container.innerHTML = '';
  if (typeof vis === 'undefined') {
    container.innerHTML = emptyState('alert', 'Diagram library unavailable', 'vis-network could not be loaded. Try reloading the page.');
    return null;
  }
  if (!data.nodes.length) {
    container.innerHTML = emptyState('network', 'Nothing to draw yet',
      'Record dependencies on a host (manually or with auto-discovery) and they will appear here.');
    return null;
  }
  const nodes = data.nodes.map((n) => {
    if (n.group !== 'category') return n;
    const c = colorOf(n.label);
    return { ...n, color: { background: alpha(c, 0.15), border: c, highlight: { background: alpha(c, 0.25), border: c }, hover: { background: alpha(c, 0.25), border: c } }, font: { ...nodeFont(), size: 12, color: c, bold: true } };
  });
  const net = new vis.Network(container, {
    nodes: new vis.DataSet(nodes),
    edges: new vis.DataSet(data.edges.map((e, i) => ({
      id: i, ...e, arrows: { to: { enabled: true, scaleFactor: 0.6 } },
      font: { face: 'Inter', color: g.edgeText, strokeWidth: 3, strokeColor: g.edgeHalo, size: 11 },
      color: { color: e.category ? alpha(colorOf(e.category), 0.7) : g.edge, highlight: g.focus, hover: g.focus },
      width: 1.4,
    }))),
  }, {
    groups: graphGroups(),
    nodes: { margin: 10, widthConstraint: { maximum: 220 } },
    edges: { smooth: hierarchical ? { type: 'cubicBezier', forceDirection: 'vertical', roundness: 0.45 } : { type: 'dynamic' } },
    layout: hierarchical ? { hierarchical: { direction: 'UD', sortMethod: 'directed', levelSeparation: 110, nodeSpacing: 190 } } : { improvedLayout: true },
    physics: hierarchical ? false : { stabilization: { iterations: 300 }, barnesHut: { springLength: 190, avoidOverlap: 0.6 } },
    interaction: { hover: true, tooltipDelay: 150 },
  });
  if (hierarchical) net.once('afterDrawing', () => net.fit({ maxZoomLevel: 1.1 }));
  else net.once('stabilizationIterationsDone', () => net.fit({ animation: { duration: 300 } }));
  net.on('hoverNode', (p) => { container.style.cursor = data.nodes.find((n) => n.id === p.node)?.host_id ? 'pointer' : 'default'; });
  net.on('blurNode', () => { container.style.cursor = 'default'; });
  net.on('click', (p) => {
    const node = p.nodes.length && data.nodes.find((n) => n.id === p.nodes[0]);
    if (!node || !node.host_id) return;
    const alreadyOpen = currentHost && currentHost.id === node.host_id && !$('#drawer').classList.contains('hidden');
    if (!alreadyOpen) openHost(node.host_id, 'flow');
  });
  networks.set(container, net);
  return net;
}

function renderLegend(el, data) {
  const cats = new Set([
    ...data.nodes.map((n) => (n.group === 'category' ? n.label : n.group)),
    ...data.edges.map((e) => e.category),
  ]);
  const items = META.categories.filter((k) => cats.has(k))
    .map((k) => `<span><i style="background:${colorOf(k)}"></i>${esc(k)}</span>`);
  if (data.nodes.some((n) => n.group === 'external')) items.push('<span><i class="ext"></i>Not in inventory</span>');
  el.innerHTML = data.nodes.length ? items.join('') : '';
}

async function drawHostGraph(id) {
  try {
    const data = await api('/graph?host_id=' + id);
    makeNetwork($('#host-graph'), data, true);
    renderLegend($('#legend'), data);
  } catch (err) { toast(err.message, true); }
}

$('#topo-category').addEventListener('change', loadTopology);
$('#topo-fit').addEventListener('click', () => networks.get($('#topo-graph'))?.fit({ animation: { duration: 300 } }));
async function loadTopology() {
  try {
    const cat = $('#topo-category').value;
    const data = await api('/graph' + (cat ? '?category=' + encodeURIComponent(cat) : ''));
    makeNetwork($('#topo-graph'), data, false);
    renderLegend($('#topo-legend'), data);
  } catch (err) { toast(err.message, true); }
}

// ------------------------------------------------------------------ IP blocks
// Validated (dataviz validate_palette.js, dark, surface #111a2c) in segmented-bar
// order used → not in inventory → reserved → free. Gateway shares reserved's hue;
// the address map adds non-colour markers ("!", "GW", dashed) for the all-pairs case.
const IP_STATES = {
  used:      { label: 'Used',             color: '#3987e5', chip: 'info' },
  unmanaged: { label: 'Not in inventory', color: '#e66767', chip: 'danger' },
  reserved:  { label: 'Reserved',         color: '#9085e9', chip: 'gateway' },
  gateway:   { label: 'Gateway',          color: '#9085e9', chip: 'gateway' },
  free:      { label: 'Free',             color: '#199e70', chip: 'success' },
};
const BLOCK_FILTERS = [
  ['all', 'All', () => true],
  ['used', 'Used', (r) => r.state === 'used' || r.state === 'unmanaged'],
  ['free', 'Free', (r) => r.state === 'free'],
  ['reserved', 'Reserved', (r) => r.state === 'reserved' || r.state === 'gateway'],
  ['unmanaged', 'Not in inventory', (r) => r.state === 'unmanaged'],
  ['stale', 'Not responding', (r) => r.state === 'used' && r.responding === false],
];
let blocks = [];
let currentBlock = null;
let blockFilter = 'all';

const kpiTiles = (items) => items.map((k) => `<div class="kpi">
    <span class="kpi-icon" style="color:${tc(k.color)};background:${tc(k.color)}1f">${icon(k.icon)}</span>
    <div><div class="kpi-value">${k.value}</div><div class="kpi-label">${esc(k.label)}</div></div>
  </div>`).join('');

function utilBar(b, big = false) {
  const pct = (n) => (b.usable ? (100 * n) / b.usable : 0);
  return `<div class="util-bar${big ? ' big' : ''}">
    <span style="width:${pct(b.used - b.unmanaged)}%;background:${IP_STATES.used.color}"></span>
    <span style="width:${pct(b.unmanaged)}%;background:${IP_STATES.unmanaged.color}"></span>
    <span style="width:${pct(b.reserved)}%;background:${IP_STATES.reserved.color}"></span>
  </div>`;
}

function showBlocksRoute() {
  $('#blocks-list').classList.toggle('hidden', Boolean(blockRouteId));
  $('#block-detail').classList.toggle('hidden', !blockRouteId);
  if (blockRouteId) openBlock(blockRouteId); else loadBlocks();
}
function refreshBlocksView() {
  if ($('#tab-blocks').classList.contains('active')) showBlocksRoute();
}

async function loadBlocks() {
  try {
    [blocks, batch] = await Promise.all([api('/subnets'), api('/subnets/scan-all')]);
    renderBatch();
    if (batchRunning() && !batchTimer) pollBatch();   // e.g. a scheduled scan started in the background
    loadScanSchedule();
    $('#nav-blocks').textContent = blocks.length || '';
    const sum = (k) => blocks.reduce((a, b) => a + b[k], 0);
    $('#block-kpis').innerHTML = kpiTiles([
      { label: 'IP blocks', value: blocks.length, icon: 'grid', color: '#60a5fa' },
      { label: 'Usable IPs', value: sum('usable').toLocaleString(), icon: 'layers', color: '#a5b2c7' },
      { label: 'Used', value: sum('used').toLocaleString(), icon: 'server', color: IP_STATES.used.color },
      { label: 'Free', value: sum('free').toLocaleString(), icon: 'check', color: IP_STATES.free.color },
      { label: 'Reserved', value: sum('reserved').toLocaleString(), icon: 'clock', color: IP_STATES.reserved.color },
      { label: 'Not in inventory', value: sum('unmanaged').toLocaleString(), icon: 'alert', color: IP_STATES.unmanaged.color },
    ]);
    renderBlockRows();
  } catch (err) { toast(err.message, true); }
}

// All blocks are loaded at once, so paging happens here.
let blocksOffset = 0;
const blocksPageSize = () => Number($('#blocks-page-size').value);
function renderBlockRows() {
  const size = blocksPageSize();
  blocksOffset = clampOffset(blocksOffset, blocks.length, size);
  const page = blocks.slice(blocksOffset, blocksOffset + size);
  updatePager('blocks', blocksOffset, page.length, blocks.length, size);
  $('#block-rows').innerHTML = page.length ? page.map((b) => `
      <tr data-block="${b.id}">
        <td class="nowrap"><button class="link-btn cell-strong" data-block-open="${b.id}">${esc(b.name)}</button>
          ${b.description ? `<div class="cell-sub">${esc(b.description)}</div>` : ''}</td>
        <td class="mono">${esc(b.cidr)}</td>
        <td class="mono">${esc(b.mask)}</td>
        <td class="mono">${orDash(b.gateway)}</td>
        <td class="num">${b.vlan ?? dash}</td>
        <td class="nowrap"><span class="mono">.${esc(b.first_usable.split('.').pop())}–.${esc(b.last_usable.split('.').pop())}</span>
          <span class="muted">(${b.usable.toLocaleString()})</span></td>
        <td class="num">${b.used}${b.unmanaged ? ` <span class="tip mini-flag" data-tip="${b.unmanaged} not in inventory" tabindex="0">${b.unmanaged}</span>` : ''}</td>
        <td class="num cell-strong">${b.free}</td>
        <td class="col-util"><div class="util-cell">${utilBar(b)}<span class="util-pct tabular">${b.utilization}%</span></div></td>
        <td>${batchCell(b) || (b.last_scanned ? `<span title="${esc(fmtDate(b.last_scanned))}">${relTime(b.last_scanned)}</span>` : '<span class="chip warning">Never</span>')}</td>
        <td class="col-actions"><div class="row-actions">
          <button class="btn btn-ghost btn-sm btn-icon tip" data-block-scan="${b.id}"${batchRunning() ? ' disabled' : ''} data-tip="Scan block" aria-label="Scan ${esc(b.name)}">${icon('scan')}</button>
          <button class="btn btn-ghost btn-sm btn-icon tip" data-block-edit="${b.id}" data-tip="Edit" aria-label="Edit ${esc(b.name)}">${icon('pencil')}</button>
          <button class="btn btn-danger-ghost btn-sm btn-icon tip" data-block-delete="${b.id}" data-tip="Delete" aria-label="Delete ${esc(b.name)}">${icon('trash')}</button>
        </div></td>
      </tr>`).join('')
      : emptyRow(11, 'grid', 'No IP blocks yet', 'Add the address blocks from your IP plan to see used and free IPs per block.',
        `<button class="btn btn-primary" data-block-new>${icon('plus')}<span>Add block</span></button>`);
}
$('#blocks-page-size').addEventListener('change', () => { blocksOffset = 0; renderBlockRows(); });
$('#blocks-prev').addEventListener('click', () => { blocksOffset = Math.max(0, blocksOffset - blocksPageSize()); renderBlockRows(); });
$('#blocks-next').addEventListener('click', () => { blocksOffset += blocksPageSize(); renderBlockRows(); });

async function openBlock(id) {
  try {
    currentBlock = await api('/subnets/' + id);
    renderBlockDetail();
  } catch (err) {
    toast(err.message, true);
    location.hash = '#blocks';
  }
}

function blockByRoute(id) { return blocks.find((b) => b.id === id) || (currentBlock && currentBlock.id === id ? currentBlock : null); }

function renderBlockDetail() {
  const b = currentBlock;
  document.title = `${b.name} · IP blocks · IPSphere`;
  $('#bd-title').innerHTML = `${esc(b.name)} <span class="title-mono">${esc(b.cidr)}</span>`;
  $('#bd-chips').innerHTML = [
    b.vlan != null && `<span class="chip">VLAN ${b.vlan}</span>`,
    `<span class="chip mono">${esc(b.mask)}</span>`,
    b.gateway && `<span class="chip">Gateway <span class="mono">${esc(b.gateway)}</span></span>`,
    `<span class="chip">Usable <span class="mono">${esc(b.first_usable)} – ${esc(b.last_usable)}</span></span>`,
    b.last_scanned ? `<span class="chip" title="${esc(fmtDate(b.last_scanned))}">Scanned ${relTime(b.last_scanned)}</span>` : '<span class="chip warning">Never scanned</span>',
  ].filter(Boolean).join('');
  $('#bd-export').href = `/api/subnets/${b.id}/ips.csv`;
  $('#bd-kpis').innerHTML = kpiTiles([
    { label: 'Usable IPs', value: b.usable, icon: 'layers', color: '#a5b2c7' },
    { label: 'Used', value: b.used, icon: 'server', color: IP_STATES.used.color },
    { label: 'Free', value: b.free, icon: 'check', color: IP_STATES.free.color },
    { label: 'Reserved', value: b.reserved, icon: 'clock', color: IP_STATES.reserved.color },
    { label: 'Not in inventory', value: b.unmanaged, icon: 'alert', color: IP_STATES.unmanaged.color },
    { label: 'Utilization', value: `${b.utilization}%`, icon: 'grid', color: '#60a5fa' },
  ]);
  $('#bd-bar').outerHTML = utilBar(b, true).replace('class="util-bar big"', 'class="util-bar big" id="bd-bar" aria-hidden="true"');
  $('#bd-legend').innerHTML = ['used', 'unmanaged', 'reserved', 'free'].map((k) => {
    const st = IP_STATES[k];
    const hint = { unmanaged: ' (!)', reserved: ' / gateway (GW)' }[k] || '';
    return `<span><i class="sw-${k}" style="background:${st.color}"></i>${st.label}${hint}</span>`;
  }).join('') + '<span><i class="nr-swatch"></i>Not responding</span>';
  $('#bd-scan-note').textContent = b.scanned_ips
    ? `Scan data covers ${b.scanned_ips} of ${b.usable} addresses. Click an address to open it or assign it.`
    : 'This block has not been scanned yet — "Used" comes from the inventory only. Run "Scan block" to find active devices.';
  renderBlockFilters();
  renderBlockIps();
}

function renderBlockFilters() {
  $('#bd-filters').innerHTML = BLOCK_FILTERS.map(([key, label, fn]) => {
    const n = currentBlock.ips.filter(fn).length;
    return `<button role="tab" class="seg${blockFilter === key ? ' active' : ''}" aria-selected="${blockFilter === key}" data-block-filter="${key}">
      ${label} <span class="seg-count">${n}</span></button>`;
  }).join('');
}

function ipTip(r) {
  const st = IP_STATES[r.state].label;
  const who = [r.hostname || r.scan_hostname, r.owner].filter(Boolean).join(' · ');
  const resp = r.responding === false && r.state !== 'free' ? ' · not responding' : '';
  return `${r.ip} · ${st}${who ? ' · ' + who : ''}${resp}`;
}

function renderBlockIps() {
  const fn = BLOCK_FILTERS.find(([k]) => k === blockFilter)[2];
  const q = $('#bd-search').value.trim().toLowerCase();
  const match = (r) => fn(r) && (!q || [r.ip, r.hostname, r.scan_hostname, r.owner, r.role, r.environment]
    .some((v) => (v || '').toLowerCase().includes(q)));

  $('#bd-map').innerHTML = currentBlock.ips.map((r) => {
    const nr = r.responding === false && (r.state === 'used' || r.state === 'reserved');
    return `<button role="listitem" class="ip-cell tip s-${r.state}${nr ? ' nr' : ''}${match(r) ? '' : ' dim'}"
      data-ip-cell="${esc(r.ip)}" data-tip="${esc(ipTip(r))}" aria-label="${esc(ipTip(r))}">${r.state === 'gateway' ? 'GW' : esc(r.ip.split('.').pop())}${r.state === 'unmanaged' ? '<b aria-hidden="true">!</b>' : ''}</button>`;
  }).join('');

  // The address map above always shows the whole block; the table is paged.
  if (bdBlockId !== currentBlock.id) { bdBlockId = currentBlock.id; bdOffset = 0; }
  const rows = currentBlock.ips.filter(match);
  const size = bdPageSize();
  bdOffset = clampOffset(bdOffset, rows.length, size);
  const page = rows.slice(bdOffset, bdOffset + size);
  updatePager('bd', bdOffset, page.length, rows.length, size);
  $('#bd-count').textContent = `${rows.length} of ${currentBlock.ips.length} addresses`;
  $('#bd-rows').innerHTML = page.length ? page.map((r) => {
    const st = IP_STATES[r.state];
    const nr = r.responding === false && r.state !== 'free';
    const scan = r.last_checked
      ? `<span class="tip" data-tip="${r.responding ? 'Answered' : 'No answer'} · ${esc(fmtDate(r.last_checked))}" tabindex="0">
           <span class="resp ${r.responding ? 'yes' : 'no'}">${r.responding ? 'Answered' : 'No answer'}</span> ${relTime(r.last_checked)}</span>`
      : '<span class="empty-cell">Never</span>';
    const actions = r.host_id
      ? `<button class="btn btn-ghost btn-sm btn-icon tip" data-edit="${r.host_id}" data-tip="Edit" aria-label="Edit ${esc(r.ip)}">${icon('pencil')}</button>
         <button class="btn btn-ghost btn-sm btn-icon tip" data-open="${r.host_id}" data-tip="Open host" aria-label="Open ${esc(r.ip)}">${icon('chevron')}</button>`
      : `<button class="btn btn-secondary btn-sm" data-assign="${esc(r.ip)}">${icon('user-plus')}<span>${r.state === 'unmanaged' ? 'Add to inventory' : 'Assign'}</span></button>`;
    return `<tr${r.host_id ? ` data-open="${r.host_id}"` : ''}>
      <td><span class="cell-ip"><span class="status-dot" style="background:${st.color}"></span>${esc(r.ip)}</span></td>
      <td><span class="chip ${st.chip}">${st.label}</span>${nr ? ' <span class="chip danger">Not responding</span>' : ''}</td>
      <td>${r.hostname ? `<span class="cell-strong">${esc(r.hostname)}</span>`
        : r.scan_hostname ? `<span class="muted tip" data-tip="From reverse DNS" tabindex="0">${esc(r.scan_hostname)}</span>` : dash}</td>
      <td>${orDash(r.owner)}</td><td>${orDash(r.role)}</td><td>${orDash(r.environment)}</td>
      <td>${scan}</td>
      <td class="col-actions"><div class="row-actions">${actions}</div></td>
    </tr>`;
  }).join('') : emptyRow(8, 'search', 'No matching addresses', 'Try another filter or search term.');
}

let bdOffset = 0;
let bdBlockId = null; // another block starts on page 1
const bdPageSize = () => Number($('#bd-page-size').value);
const firstAddressPage = () => { bdOffset = 0; renderBlockIps(); };
$('#bd-search').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(firstAddressPage, 150); });
$('#bd-page-size').addEventListener('change', firstAddressPage);
$('#bd-prev').addEventListener('click', () => { bdOffset = Math.max(0, bdOffset - bdPageSize()); renderBlockIps(); });
$('#bd-next').addEventListener('click', () => { bdOffset += bdPageSize(); renderBlockIps(); });

// Clipboard API needs HTTPS; fall back to execCommand on plain-HTTP intranet hosts.
async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  const ta = Object.assign(document.createElement('textarea'), { value: text });
  ta.style.cssText = 'position:fixed;opacity:0';
  document.body.appendChild(ta); ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  if (!ok) throw new Error('Copy is not available in this browser');
}
$('#bd-copy-free').addEventListener('click', async () => {
  const free = currentBlock.ips.filter((r) => r.state === 'free').map((r) => r.ip);
  if (!free.length) return toast('This block has no free addresses', true);
  try { await copyText(free.join('\n')); toast(`Copied ${free.length} free IP${free.length === 1 ? '' : 's'} from ${currentBlock.name}`); } catch (err) { toast(err.message, true); }
});

function scanBlock(b) {
  $('#scan-targets').value = b.cidr;
  $('#scan-ports').value = '';
  location.hash = '#scan';
  $('#scan-form').requestSubmit(); // goes through the normal "discard unsaved results?" check
}
$('#bd-scan').addEventListener('click', () => scanBlock(currentBlock));
$('#bd-edit').addEventListener('click', () => openBlockDialog(currentBlock));
$('#block-add').addEventListener('click', () => openBlockDialog(null));

document.addEventListener('click', async (e) => {
  const t = (sel) => e.target.closest(sel);
  let el;
  if ((el = t('[data-block-filter]'))) { blockFilter = el.dataset.blockFilter; bdOffset = 0; renderBlockFilters(); renderBlockIps(); return; }
  if ((el = t('[data-ip-cell]'))) {
    const r = currentBlock.ips.find((x) => x.ip === el.dataset.ipCell);
    if (r.host_id) openHost(r.host_id); else openAssign(r.ip);
    return;
  }
  if ((el = t('[data-assign]'))) { openAssign(el.dataset.assign); return; }
  if (t('[data-block-new]')) { openBlockDialog(null); return; }
  if ((el = t('[data-block-scan]'))) { scanBlock(blockByRoute(Number(el.dataset.blockScan))); return; }
  if ((el = t('[data-block-edit]'))) { openBlockDialog(blockByRoute(Number(el.dataset.blockEdit))); return; }
  if ((el = t('[data-block-delete]'))) {
    const b = blockByRoute(Number(el.dataset.blockDelete));
    const ok = await confirmDialog({
      title: `Delete block ${b.name}?`,
      body: `<p>This removes the block definition <span class="mono">${esc(b.cidr)}</span>${b.vlan != null ? ` (VLAN ${b.vlan})` : ''}.</p>
        <p class="muted">Hosts in the inventory and scan history are not affected; you can add the block again at any time.</p>`,
      confirmLabel: 'Delete block',
    });
    if (!ok) return;
    try { await api('/subnets/' + b.id, { method: 'DELETE' }); toast(`Deleted block ${b.name}`); loadBlocks(); } catch (err) { toast(err.message, true); }
    return;
  }
  if ((el = t('[data-block-open], tr[data-block]'))) location.hash = `#blocks/${el.dataset.blockOpen || el.dataset.block}`;
});

// ---------- scan all blocks
// The backend runs the blocks one after another; we just show and poll its progress.
let batch = { status: 'idle' };
let batchTimer = null;
let batchDismissed = null; // id of a finished batch the user closed
const batchRunning = () => batch.status === 'running';

function batchCell(b) {
  if (!batchRunning()) return '';
  const item = batch.blocks.find((x) => x.id === b.id);
  if (!item) return '';
  if (item.status === 'running') return `<span class="chip info"><span class="spinner"></span>Scanning ${Math.round((100 * item.scanned) / item.total)}%</span>`;
  if (item.status === 'queued') return '<span class="chip">Queued</span>';
  return '';
}

const BATCH_ITEM = {
  queued: ['', 'Queued'], running: ['info', 'Scanning'], completed: ['success', 'Done'],
  cancelled: ['warning', 'Stopped'], skipped: ['', 'Skipped'], failed: ['danger', 'Failed'],
};

function renderBatch() {
  const card = $('#batch');
  const show = batch.status !== 'idle' && batch.id !== batchDismissed;
  card.classList.toggle('hidden', !show);
  $('#block-scan-all').disabled = batchRunning();
  if (!show) return;
  const n = batch.blocks.length;
  const pct = batch.total ? Math.round((100 * batch.scanned) / batch.total) : 0;
  const titles = {
    running: `${batch.scheduled ? 'Scheduled scan' : 'Scanning all blocks'} · ${batch.current ? esc(batch.current) : 'starting'} (${Math.min(batch.done + 1, n)} of ${n})`,
    completed: `${batch.scheduled ? 'Scheduled scan' : 'Scan of all blocks'} completed`,
    cancelled: `${batch.scheduled ? 'Scheduled scan' : 'Scan of all blocks'} stopped`,
    failed: `${batch.scheduled ? 'Scheduled scan' : 'Scan of all blocks'} failed`,
  };
  $('#batch-title').innerHTML = titles[batch.status] || esc(batch.status);
  $('#batch-sub').textContent = batchRunning()
    ? `${batch.scanned.toLocaleString()} of ${batch.total.toLocaleString()} addresses · ${batch.active} active so far · ${pct}%`
    : `${batch.done} of ${n} blocks · ${batch.scanned.toLocaleString()} addresses checked · ${batch.active} active · finished ${relTime(batch.finished_at)}`;
  card.classList.toggle('running', batchRunning());
  $('#batch .bar').style.width = `${batchRunning() ? pct : 100}%`;
  $('#batch .progress').setAttribute('aria-valuenow', batchRunning() ? pct : 100);
  $('#batch-stop').classList.toggle('hidden', !batchRunning());
  $('#batch-dismiss').classList.toggle('hidden', batchRunning());
  $('#batch-blocks').innerHTML = batch.blocks.map((b) => {
    const [tone, label] = BATCH_ITEM[b.status] || ['', b.status];
    const detail = b.status === 'running' ? ` ${Math.round((100 * b.scanned) / b.total)}%`
      : b.status === 'completed' ? ` · ${b.active} active` : '';
    return `<span class="chip ${tone}">${b.status === 'running' ? '<span class="spinner"></span>' : ''}<b>${esc(b.name)}</b>&nbsp;${label}${detail}</span>`;
  }).join('');
}

async function pollBatch() {
  clearTimeout(batchTimer);
  batchTimer = -1;   // polling in progress (a request is in flight)
  const wasRunning = batchRunning();
  const prevDone = batch.done;
  try { batch = await api('/subnets/scan-all'); } catch { batchTimer = setTimeout(pollBatch, 3000); return; }
  if (batchRunning()) {
    // a block just finished: refresh its counts without waiting for the whole batch
    if (batch.done !== prevDone && $('#tab-blocks').classList.contains('active')) refreshBlocksView(); else renderBatch();
    batchTimer = setTimeout(pollBatch, 1500);
    if (!blockRouteId && $('#tab-blocks').classList.contains('active')) loadBlockRowsOnly();
    return;
  }
  batchTimer = null;   // polling stops here
  if (wasRunning) {
    const tone = batch.status === 'completed';
    toast(tone ? `Scanned ${batch.done} blocks · ${batch.active} active hosts found` : `Scan of all blocks ${batch.status}`, !tone);
    refreshBlocksView();
  }
  renderBatch();
}
// Cheap refresh of the "Scanning x%" cells while a batch runs.
function loadBlockRowsOnly() {
  $$('#block-rows tr[data-block]').forEach((tr) => {
    const b = blocks.find((x) => String(x.id) === tr.dataset.block);
    const cell = tr.children[9];
    if (b && cell) cell.innerHTML = batchCell(b) || (b.last_scanned ? `<span title="${esc(fmtDate(b.last_scanned))}">${relTime(b.last_scanned)}</span>` : '<span class="chip warning">Never</span>');
  });
  renderBatch();
}

function estimateSeconds(addresses) {
  // ~64 addresses in parallel, ~2 s per wave on a quiet network
  return Math.max(5, Math.ceil(addresses / 64) * 2);
}
const fmtDuration = (s) => (s < 90 ? `about ${s} seconds` : `about ${Math.round(s / 60)} minutes`);

$('#block-scan-all').addEventListener('click', async () => {
  let list;
  try { list = await api('/subnets'); } catch (err) { return toast(err.message, true); }
  if (!list.length) return toast('Add an IP block first', true);
  const total = list.reduce((a, b) => a + b.usable, 0);
  const ok = await confirmDialog({
    title: `Scan all ${list.length} IP block${list.length === 1 ? '' : 's'}?`,
    body: `<p>Every block is scanned one after another — <b>${total.toLocaleString()}</b> addresses, ${fmtDuration(estimateSeconds(total))}:</p>
      <ul class="batch-list">${list.map((b) => `<li><b>${esc(b.name)}</b> <span class="mono">${esc(b.cidr)}</span>${b.vlan != null ? ` <span class="muted">VLAN ${b.vlan}</span>` : ''}
        <span class="muted">· ${b.usable} IPs · ${b.last_scanned ? `scanned ${relTime(b.last_scanned)}` : 'never scanned'}</span></li>`).join('')}</ul>
      <p class="dialog-note">Scans use ping and TCP port checks, which can show up in IDS / firewall logs. Make sure you're allowed to scan these networks.</p>
      <p class="muted">Used and free counts update as each block finishes. You can keep working or stop the scan at any time.</p>`,
    confirmLabel: 'Scan all blocks',
    icon: 'scan',
  });
  if (!ok) return;
  try {
    batch = await api('/subnets/scan-all', { method: 'POST', body: {} });
    batchDismissed = null;
    toast(`Started scanning ${batch.blocks.length} blocks`);
    loadBlocks();
    pollBatch();
  } catch (err) { toast(err.message, true); }
});
$('#batch-stop').addEventListener('click', async (e) => {
  await withLoading(e.currentTarget, 'Stopping…', async () => {
    try { batch = await api('/subnets/scan-all/cancel', { method: 'POST' }); renderBatch(); } catch (err) { toast(err.message, true); }
  });
});
$('#batch-dismiss').addEventListener('click', () => { batchDismissed = batch.id; renderBatch(); });

// ---------- scheduled scan
let scanSchedule = null;
const SCAN_RESULT = { completed: 'completed', cancelled: 'stopped', failed: 'failed', skipped: 'skipped', running: 'running now' };

async function loadScanSchedule() {
  try { scanSchedule = await api('/scan-schedule'); } catch { return; }
  renderScanScheduleLine();
}
function scanScheduleSummary(s) {
  const at = s.at_time;
  if (s.frequency === 'hourly') return `every ${s.every_hours} h from ${at}`;
  if (s.frequency === 'daily') return `daily at ${at}`;
  if (s.frequency === 'weekly') return `${WEEKDAY_NAMES[s.weekday]}s at ${at}`;
  return 'off';
}
function renderScanScheduleLine() {
  const s = scanSchedule;
  const line = $('#scan-sched-line');
  if (!s) { line.innerHTML = ''; return; }
  const which = s.block_ids == null ? 'all blocks'
    : s.block_ids.length ? `${s.block_ids.length} block${s.block_ids.length === 1 ? '' : 's'}`
    : '<span class="failed">no blocks left (they were deleted)</span>';
  const parts = [];
  if (s.frequency === 'off') parts.push('Scheduled scan: <b>off</b>');
  else {
    parts.push(`Scheduled scan: <b>${esc(scanScheduleSummary(s))}</b> (${esc(s.tz)}), ${which}`);
    if (s.next_run) parts.push(`next ${esc(untilTime(s.next_run))}`);
  }
  if (s.last_run && s.last_status) {
    const text = `last ${esc(SCAN_RESULT[s.last_status] || s.last_status)} ${esc(relTime(s.last_run))}${s.last_detail && s.last_status !== 'running' ? ` · ${esc(s.last_detail)}` : ''}`;
    parts.push(['failed', 'skipped'].includes(s.last_status) ? `<span class="failed">${text}</span>` : text);
  }
  line.innerHTML = parts.join(' · ');
}

const ssDlg = $('#scan-sched-dlg');
function syncScanScheduleFields() {
  const f = $('#ss-frequency').value;
  $('#ss-every-field').hidden = f !== 'hourly';
  $('#ss-weekday-field').hidden = f !== 'weekly';
  $('#ss-time-label').textContent = f === 'hourly' ? 'Starting at' : 'At';
  ['#ss-every', '#ss-weekday', '#ss-time', '#ss-tz'].forEach((sel) => { $(sel).disabled = f === 'off'; });
  const some = $('input[name="ss-which"][value="some"]').checked;
  $('#ss-block-list').setAttribute('aria-disabled', String(!some));
  $$('#ss-block-list input').forEach((i) => { i.disabled = !some; });
  // How long one run takes, so "every hour" over large blocks isn't a surprise.
  const chosen = some ? blocks.filter((b) => $(`#ss-block-list input[value="${b.id}"]`)?.checked) : blocks;
  const total = chosen.reduce((a, b) => a + b.usable, 0);
  $('#ss-note').textContent = f === 'off' ? 'No scans run automatically.'
    : !chosen.length ? 'Choose the IP blocks to scan.'
    : `Each run checks ${total.toLocaleString()} addresses, ${fmtDuration(estimateSeconds(total))}. If the previous scan is still running, that run is skipped. Scans show up in IDS and firewall logs, so make sure you're allowed to scan these networks.`;
}
async function openScanSchedule() {
  try { [scanSchedule, blocks] = await Promise.all([api('/scan-schedule'), api('/subnets')]); } catch (err) { return toast(err.message, true); }
  const s = scanSchedule;
  $('#ss-frequency').value = s.frequency;
  $('#ss-every').value = String(s.every_hours);
  $('#ss-weekday').value = String(s.weekday);
  $('#ss-time').value = s.at_time;
  fillZones(s.frequency === 'off' && !s.updated_by ? browserZone : s.tz, $('#ss-tz'));
  const chosen = new Set(s.block_ids || []);
  $('#ss-block-list').innerHTML = blocks.length ? blocks.map((b) => `<label class="check" title="${esc(`${b.name} ${b.cidr}`)}">
      <input type="checkbox" value="${b.id}"${chosen.has(b.id) ? ' checked' : ''}><span><b>${esc(b.name)}</b> <span class="mono muted">${esc(b.cidr)}</span></span></label>`).join('')
    : '<span class="muted small">No IP blocks yet.</span>';
  $(`input[name="ss-which"][value="${s.block_ids == null ? 'all' : 'some'}"]`).checked = true;
  $('#ss-error').classList.add('hidden');
  syncScanScheduleFields();
  ssDlg.showModal();
  $('#ss-frequency').focus();
}
$('#block-schedule').addEventListener('click', openScanSchedule);
['#scan-sched-close', '#scan-sched-cancel'].forEach((sel) => $(sel).addEventListener('click', () => ssDlg.close()));
ssDlg.addEventListener('click', (e) => { if (e.target === ssDlg) ssDlg.close(); });
$('#scan-sched-form').addEventListener('change', () => { $('#ss-error').classList.add('hidden'); syncScanScheduleFields(); });
$('#scan-sched-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const err = $('#ss-error');
  const fail = (msg) => { err.textContent = msg; err.classList.remove('hidden'); };
  err.classList.add('hidden');
  const frequency = $('#ss-frequency').value;
  const some = $('input[name="ss-which"][value="some"]').checked;
  const ids = $$('#ss-block-list input:checked').map((i) => Number(i.value));
  if (frequency !== 'off' && !$('#ss-time').value) return fail('Choose a time.');
  if (frequency !== 'off' && some && !ids.length) return fail('Choose at least one IP block, or scan every block.');
  if (frequency !== 'off' && !some && !blocks.length) return fail('Add an IP block first.');
  const body = {
    frequency, every_hours: Number($('#ss-every').value), weekday: Number($('#ss-weekday').value),
    at_time: $('#ss-time').value || scanSchedule.at_time, tz: $('#ss-tz').value,
    block_ids: some ? ids : null,
  };
  if (some && !ids.length) body.block_ids = null;   // only reachable with frequency off
  return withLoading($('#scan-sched-save'), 'Saving…', async () => {
    try { scanSchedule = await api('/scan-schedule', { method: 'PUT', body }); } catch (e2) { return fail(e2.message); }
    ssDlg.close();
    toast(frequency === 'off' ? 'Scheduled scans turned off' : `Scheduled scan saved · next ${untilTime(scanSchedule.next_run)}`);
    renderScanScheduleLine();
  });
});

// ---------- add / edit block dialog
const blockDlg = $('#block-dlg');
const blockForm = $('#block-form');
const BLOCK_FIELDS = ['name', 'vlan', 'network', 'mask', 'gateway', 'description'];
let editingBlock = null;
let blockSnapshot = '';
const blockState = () => JSON.stringify(BLOCK_FIELDS.map((k) => blockForm.elements[k].value.trim()));

function ipToInt(s) {
  const p = s.split('.');
  if (p.length !== 4 || p.some((x) => !/^\d{1,3}$/.test(x) || Number(x) > 255)) return null;
  return p.reduce((a, x) => a * 256 + Number(x), 0);
}
const intToIp = (n) => [24, 16, 8, 0].map((sh) => Math.floor(n / 2 ** sh) % 256).join('.');
function parseMask(m) {
  m = (m || '').trim().replace(/^\//, '');
  if (/^\d{1,2}$/.test(m)) return Number(m) <= 32 ? Number(m) : null;
  const n = ipToInt(m);
  if (n === null) return null;
  const bits = n.toString(2).padStart(32, '0');
  return /^1*0*$/.test(bits) ? bits.indexOf('0') === -1 ? 32 : bits.indexOf('0') : null;
}
// Mirrors the API's parsing so the preview matches what will be saved.
function parseBlock(network, mask) {
  let net = network.trim().toUpperCase().replace(/X/g, '0');
  let prefix;
  if (net.includes('/')) { const [a, p] = net.split('/'); net = a; prefix = parseMask(p); } else prefix = parseMask(mask);
  const n = ipToInt(net);
  if (n === null) return { error: 'network' };
  if (prefix === null) return { error: 'mask' };
  const size = 2 ** (32 - prefix);
  const base = Math.floor(n / size) * size;
  const first = size <= 2 ? base : base + 1;
  const last = size <= 2 ? base + size - 1 : base + size - 2;
  return { cidr: `${intToIp(base)}/${prefix}`, prefix, first, last, usable: last - first + 1, hostBitsIgnored: n !== base };
}

const blockFieldError = (k, msg) => setFieldError(blockForm.elements[k], $(`#block-${k}-error`), msg);

function validateBlock(touched = BLOCK_FIELDS) {
  const f = Object.fromEntries(BLOCK_FIELDS.map((k) => [k, blockForm.elements[k].value.trim()]));
  const errs = {};
  const parsed = f.network ? parseBlock(f.network, f.mask) : null;
  if (!f.network) errs.network = 'Enter the network, e.g. 10.0.10.X or 10.0.10.0.';
  else if (parsed.error === 'network') errs.network = 'Enter a valid IPv4 network.';
  else if (parsed.error === 'mask') errs.mask = f.mask || f.network.includes('/') ? 'Enter a valid mask, e.g. 255.255.255.0 or /24.' : 'Enter the subnet mask.';
  else if (parsed.prefix < 20) errs.mask = 'Blocks larger than /20 are not supported.';
  if (f.gateway && !errs.network && !errs.mask) {
    const g = ipToInt(f.gateway);
    if (g === null) errs.gateway = 'Enter a valid IP address.';
    else if (g < parsed.first || g > parsed.last) errs.gateway = `Must be within ${intToIp(parsed.first)} – ${intToIp(parsed.last)}.`;
  } else if (f.gateway && ipToInt(f.gateway) === null) errs.gateway = 'Enter a valid IP address.';
  if (f.vlan && !(/^\d+$/.test(f.vlan) && Number(f.vlan) >= 1 && Number(f.vlan) <= 4094)) errs.vlan = 'VLAN must be 1–4094.';
  ['network', 'mask', 'gateway', 'vlan'].forEach((k) => { if (touched.includes(k)) blockFieldError(k, errs[k]); });

  const pv = $('#block-preview');
  if (parsed && !parsed.error && !errs.mask) {
    pv.innerHTML = `${icon('grid')}<span><span class="mono">${parsed.cidr}</span> · <b>${parsed.usable.toLocaleString()}</b> usable addresses:
      <span class="mono">${intToIp(parsed.first)} – ${intToIp(parsed.last)}</span>${parsed.hostBitsIgnored ? ` <span class="muted">(host bits ignored)</span>` : ''}</span>`;
    pv.classList.remove('hidden');
  } else pv.classList.add('hidden');
  return { ok: Object.keys(errs).length === 0 && Boolean(f.name), errs, f };
}

function openBlockDialog(b) {
  editingBlock = b;
  $('#block-dlg-title').textContent = b ? `Edit block ${b.name}` : 'Add IP block';
  $('#block-save span').textContent = b ? 'Save changes' : 'Add block';
  const v = b ? { name: b.name, vlan: b.vlan ?? '', network: b.cidr.split('/')[0], mask: b.mask, gateway: b.gateway || '', description: b.description || '' }
    : { name: '', vlan: '', network: '', mask: '', gateway: '', description: '' };
  BLOCK_FIELDS.forEach((k) => { blockForm.elements[k].value = v[k]; });
  ['network', 'mask', 'gateway', 'vlan'].forEach((k) => blockFieldError(k, ''));
  $('#block-error').classList.add('hidden');
  validateBlock([]);
  blockSnapshot = blockState();
  blockDlg.showModal();
  blockForm.elements.name.focus();
}

guardDialog(blockDlg, {
  isDirty: () => blockState() !== blockSnapshot,
  describe: () => (editingBlock ? `block <b>${esc(editingBlock.name)}</b>` : 'the new block'),
  focus: () => blockForm.elements.name,
  closeButtons: [$('#block-cancel'), $('#block-close')],
});
blockForm.addEventListener('input', (e) => {
  // Live preview always; field errors only once a field has been flagged or left.
  const flagged = BLOCK_FIELDS.filter((k) => blockForm.elements[k].getAttribute('aria-invalid') === 'true');
  validateBlock(flagged);
});
['network', 'mask', 'gateway', 'vlan'].forEach((k) => blockForm.elements[k].addEventListener('blur', () => validateBlock([k])));
blockForm.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); blockForm.requestSubmit(); }
});

blockForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const { ok, errs, f } = validateBlock();
  if (!f.name) { blockForm.elements.name.focus(); $('#block-error').textContent = 'Give the block a name.'; $('#block-error').classList.remove('hidden'); return; }
  if (!ok) { blockForm.elements[['network', 'mask', 'gateway', 'vlan'].find((k) => errs[k])].focus(); return; }
  if (editingBlock && blockState() === blockSnapshot) { blockDlg.close(); return; }
  const body = {
    name: f.name, network: f.network, mask: f.network.includes('/') ? null : f.mask,
    gateway: f.gateway, vlan: f.vlan ? Number(f.vlan) : null, description: f.description,
  };
  $('#block-error').classList.add('hidden');
  await withLoading($('#block-save'), 'Saving…', async () => {
    try {
      const saved = await api(editingBlock ? `/subnets/${editingBlock.id}` : '/subnets', { method: editingBlock ? 'PUT' : 'POST', body });
      blockDlg.close();
      toast(editingBlock ? `Saved block ${saved.name}` : `Added block ${saved.name} (${saved.cidr})`);
      if (blockRouteId === saved.id) openBlock(saved.id); else loadBlocks();
    } catch (err) {
      $('#block-error').textContent = `Couldn't save: ${err.message}`;
      $('#block-error').classList.remove('hidden');
    }
  });
});

// ---------- assign IP dialog
// Two modes: from a block page the IP is fixed; from the Inventory page
// ("Assign IP") the user picks a block / types an IP, which is checked live.
const assignDlg = $('#assign-dlg');
const assignForm = $('#assign-form');
const ASSIGN_FIELDS = ['block', 'ip', 'owner', 'hostname', 'role', 'environment', 'status', 'description'];
let assigning = null;        // { ip, state, scan_hostname, block } of the address being assigned
let assignPicker = false;    // true when the IP is chosen inside the dialog
let assignLookup = null;     // last /ips lookup result for the typed IP
let assignAutoStatus = '';   // status we pre-selected; replaced while the user hasn't changed it
let assignSnapshot = '';
const assignState = () => JSON.stringify(ASSIGN_FIELDS.map((k) => assignForm.elements[k].value.trim()));
const af = (k) => assignForm.elements[k];

function setAutoStatus(state) {
  const next = state === 'unmanaged' || state === 'gateway' ? 'active' : 'reserved';
  if (af('status').value === assignAutoStatus || !assignAutoStatus) af('status').value = next;
  assignAutoStatus = next;
}

function resetAssignForm(values) {
  ASSIGN_FIELDS.forEach((k) => { af(k).value = values[k] ?? ''; });
  ['owner', 'hostname', 'ip'].forEach((k) => setFieldError(af(k), $(`#assign-${k}-error`), ''));
  $('#assign-error').classList.add('hidden');
  $('#assign-ip-status').classList.add('hidden');
}

// From a block page: the address is already chosen.
function openAssign(ip) {
  if (!canWrite()) return;
  const r = currentBlock.ips.find((x) => x.ip === ip);
  if (!r) return;
  assignPicker = false;
  assigning = { ...r, block: currentBlock };
  $('#assign-pick').classList.add('hidden');
  $('#assign-title').textContent = `Assign ${ip}`;
  $('#assign-title').classList.add('mono');
  $('#assign-sub').innerHTML = describeAssignTarget(assigning);
  assignAutoStatus = '';
  resetAssignForm({ hostname: r.scan_hostname || '' });
  setAutoStatus(r.state);
  assignSnapshot = assignState();
  assignDlg.showModal();
  af('owner').focus();
}

function describeAssignTarget(t) {
  const b = t.block;
  const where = b ? `<b>${esc(b.name)}</b> (<span class="mono">${esc(b.cidr)}</span>)` : '';
  if (t.state === 'unmanaged') return `Answers scans but isn't in the inventory${t.scan_hostname ? ` (reverse DNS: <span class="mono">${esc(t.scan_hostname)}</span>)` : ''}. Record who is using it.`;
  if (t.state === 'gateway') return `Gateway of ${where}. Record which device holds this address.`;
  return b ? `Free address in ${where}. Record who it is allocated to.` : 'Record who this address is allocated to.';
}

// From the Inventory page: pick a block and/or type an IP.
async function openAssignPicker() {
  assignPicker = true;
  assigning = null;
  assignLookup = null;
  $('#assign-pick').classList.remove('hidden');
  $('#assign-title').textContent = 'Assign IP';
  $('#assign-title').classList.remove('mono');
  $('#assign-sub').textContent = 'Record who is using an address. Pick a block to get its next free IP, or type any IP.';
  assignAutoStatus = '';
  resetAssignForm({});
  setAutoStatus('free');
  try { blocks = await api('/subnets'); } catch { /* picker still works without blocks */ }
  $('#assign-block').innerHTML = '<option value="">Any — type an IP</option>' + blocks.map((b) =>
    `<option value="${b.id}">${esc(b.name)} · ${esc(b.cidr)}${b.vlan != null ? ` · VLAN ${b.vlan}` : ''} — ${b.free} free</option>`).join('');
  $('#assign-free-ips').innerHTML = '';
  $('#assign-next').disabled = true;
  assignSnapshot = assignState();
  assignDlg.showModal();
  af('block').focus();
}

let freeIps = [];
async function loadFreeIps(blockId) {
  freeIps = [];
  $('#assign-free-ips').innerHTML = '';
  $('#assign-next').disabled = !blockId;
  if (!blockId) return;
  try {
    freeIps = (await api(`/subnets/${blockId}/free`)).free;
    $('#assign-free-ips').innerHTML = freeIps.slice(0, 500).map((ip) => `<option value="${ip}">`).join('');
    if (!freeIps.length) { $('#assign-next').disabled = true; }
  } catch (err) { toast(err.message, true); }
}

af('block').addEventListener('change', async (e) => {
  await loadFreeIps(e.target.value);
  const ip = af('ip').value.trim();
  const b = blocks.find((x) => String(x.id) === e.target.value);
  // Fill the first free IP unless the typed IP already belongs to this block.
  if (b && freeIps.length && !(ip && assignLookup && assignLookup.block && assignLookup.block.id === b.id)) {
    af('ip').value = freeIps[0];
    lookupAssignIp();
  } else if (b && !freeIps.length) {
    renderIpStatus({ tone: 'danger', html: `<b>${esc(b.name)}</b> has no free addresses.` });
  }
});

$('#assign-next').addEventListener('click', () => {
  if (!freeIps.length) return;
  const cur = af('ip').value.trim();
  const i = freeIps.indexOf(cur);
  af('ip').value = freeIps[(i + 1) % freeIps.length]; // cycles through the free list
  lookupAssignIp();
});

function renderIpStatus({ tone, html }) {
  const el = $('#assign-ip-status');
  el.className = `ip-status ${tone}`;
  el.innerHTML = `${icon(tone === 'success' ? 'check' : tone === 'info' ? 'grid' : 'alert')}<div>${html}</div>`;
}

let lookupTimer;
let lookupSeq = 0;
async function lookupAssignIp() {
  const ip = af('ip').value.trim();
  assignLookup = null;
  if (!ip || ipToInt(ip) === null) { $('#assign-ip-status').classList.add('hidden'); return null; } // blur shows the error
  setFieldError(af('ip'), $('#assign-ip-error'), '');
  const seq = ++lookupSeq;
  try {
    const r = await api('/ips/' + encodeURIComponent(ip));
    if (seq !== lookupSeq) return null; // a newer lookup is in flight
    assignLookup = r;
    // keep the block selector in step with the typed IP
    const blockId = r.block ? String(r.block.id) : '';
    if (af('block').value !== blockId) { af('block').value = blockId; loadFreeIps(blockId); }
    const where = r.block ? `<b>${esc(r.block.name)}</b> · <span class="mono">${esc(r.block.cidr)}</span>${r.block.vlan != null ? ` · VLAN ${r.block.vlan}` : ''}` : '';
    if (!r.assignable && r.host) {
      const who = [r.host.owner, r.host.hostname].filter(Boolean).map(esc).join(' · ');
      renderIpStatus({ tone: 'danger', html: `Already assigned${who ? ` to ${who}` : ''}${where ? ` in ${where}` : ''}.
        <button type="button" class="link-btn" data-assign-edit="${r.host.id}">Edit that host instead</button>` });
    } else if (!r.assignable) {
      renderIpStatus({ tone: 'danger', html: esc(r.reason) });
    } else if (r.state === 'unmanaged') {
      renderIpStatus({ tone: 'warning', html: `In use but not in the inventory${r.scan_hostname ? ` (reverse DNS <span class="mono">${esc(r.scan_hostname)}</span>)` : ''}${where ? ` · ${where}` : ''}. It will be added as active.` });
      if (!af('hostname').value && r.scan_hostname) af('hostname').value = r.scan_hostname;
    } else if (r.state === 'gateway') {
      renderIpStatus({ tone: 'warning', html: `Gateway address of ${where}.` });
    } else if (r.block) {
      renderIpStatus({ tone: 'success', html: `Free in ${where}${r.host ? ' (previously decommissioned)' : ''}.` });
    } else {
      renderIpStatus({ tone: 'info', html: 'Not in any IP block. It will still be added to the inventory.' });
    }
    setAutoStatus(r.state);
    return r;
  } catch (err) {
    if (seq === lookupSeq) setFieldError(af('ip'), $('#assign-ip-error'), err.message);
    return null;
  }
}
af('ip').addEventListener('input', () => { clearTimeout(lookupTimer); lookupTimer = setTimeout(lookupAssignIp, 300); });
af('ip').addEventListener('blur', () => {
  const v = af('ip').value.trim();
  if (v && ipToInt(v) === null) setFieldError(af('ip'), $('#assign-ip-error'), 'Enter a valid IPv4 address.');
});
document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-assign-edit]');
  if (!btn) return;
  assignDlg.close();
  openEdit(Number(btn.dataset.assignEdit));
});

guardDialog(assignDlg, {
  isDirty: () => assignState() !== assignSnapshot,
  describe: () => (assigning ? `<span class="mono">${esc(assigning.ip)}</span>` : (af('ip').value.trim() ? `<span class="mono">${esc(af('ip').value.trim())}</span>` : 'this assignment')),
  focus: () => (assignPicker ? af('ip') : af('owner')),
  closeButtons: [$('#assign-cancel'), $('#assign-close')],
});
const validateAssignOwner = () => setFieldError(af('owner'), $('#assign-owner-error'),
  af('owner').value.trim() ? '' : 'Enter who uses this IP.');
const validateAssignHostname = () => {
  const v = af('hostname').value.trim();
  return setFieldError(af('hostname'), $('#assign-hostname-error'),
    !v || HOSTNAME_RE.test(v) ? '' : 'Use letters, digits, dots, hyphens or underscores (no spaces).');
};
af('owner').addEventListener('blur', validateAssignOwner);
af('hostname').addEventListener('blur', validateAssignHostname);
assignForm.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); assignForm.requestSubmit(); }
});

assignForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  let target = assigning;
  if (assignPicker) {
    const ip = af('ip').value.trim();
    if (!ip || ipToInt(ip) === null) {
      setFieldError(af('ip'), $('#assign-ip-error'), ip ? 'Enter a valid IPv4 address.' : 'Enter an IP address or pick a block.');
      af('ip').focus(); return;
    }
    clearTimeout(lookupTimer);
    const r = assignLookup && assignLookup.ip === ip ? assignLookup : await lookupAssignIp();
    if (!r) { af('ip').focus(); return; }
    if (!r.assignable) { af('ip').focus(); return; }
    target = { ip: r.ip, state: r.state, scan_hostname: r.scan_hostname, block: r.block, reuse: Boolean(r.host) };
  }
  const okOwner = validateAssignOwner();
  const okHost = validateAssignHostname();
  if (!okOwner || !okHost) { (okOwner ? af('hostname') : af('owner')).focus(); return; }
  const f = Object.fromEntries(ASSIGN_FIELDS.map((k) => [k, af(k).value.trim()]));
  $('#assign-error').classList.add('hidden');
  await withLoading($('#assign-save'), 'Saving…', async () => {
    try {
      const res = await api('/hosts/bulk', {
        method: 'POST',
        body: { hosts: [{ ip: target.ip, hostname: f.hostname || null }], owner: f.owner, role: f.role, environment: f.environment },
      });
      // Bulk save keeps an existing hostname and always sets "active"; apply the rest explicitly.
      const update = { status: f.status, description: f.description };
      if (f.hostname) update.hostname = f.hostname;
      if (f.status !== 'active' || f.description || target.reuse || target.host_id) {
        await api('/hosts/' + res.ids[0], { method: 'PUT', body: update });
      }
      assignDlg.close();
      toast(`Assigned ${target.ip} to ${f.owner}`);
      refreshNavCount();
      if ($('#tab-inventory').classList.contains('active')) loadInventory();
      refreshBlocksView();
      refreshDashboard();
    } catch (err) {
      $('#assign-error').textContent = `Couldn't save: ${err.message}`;
      $('#assign-error').classList.remove('hidden');
    }
  });
});
$('#inv-assign').addEventListener('click', openAssignPicker);

// ------------------------------------------------------------------ dashboard
// Forms follow the dataviz method: stat tiles for headline numbers, ranked
// one-hue bars for comparisons (the "Not set" bucket greyed as context), thin
// segmented bars beside their figures for part-to-whole, meters for coverage,
// tables for lists. Every chart has a hover tooltip and a table view.
const DV = {
  series: '#3987e5',              // sequential / single-series hue (validated on both surfaces)
  os: ['#3987e5', '#d95926', '#199e70'], // categorical slots 1-3 (validated on #111a2c and #ffffff)
  // de-emphasis grey for "Not set" / "Other"
  get context() { return isLight() ? '#a3aec0' : '#4a5872'; },
  // Reserved status colours, always with an icon and label. The white theme uses
  // darker steps so the label text keeps >= 4.5:1.
  get status() {
    return isLight()
      ? { good: '#15803d', warning: '#a16207', serious: '#c2410c', critical: '#b91c1c', info: '#1d4ed8' }
      : { good: '#0ca30c', warning: '#fab219', serious: '#ec835a', critical: '#d03b3b', info: '#7fb0ff' };
  },
};
const STATUS_META = {
  critical: { label: 'Critical', icon: 'alert' }, serious: { label: 'Serious', icon: 'alert' },
  warning: { label: 'Warning', icon: 'alert' }, info: { label: 'Info', icon: 'check' }, good: { label: 'All clear', icon: 'check' },
};
let dashData = null;

function refreshDashboard() {
  if ($('#tab-dashboard').classList.contains('active')) loadDashboard();
}
$('#dash-refresh').addEventListener('click', (e) => withLoading(e.currentTarget, 'Refreshing…', loadDashboard));

async function loadDashboard() {
  try {
    dashData = await api('/dashboard');
    renderDashboard();
  } catch (err) { toast(err.message, true); }
}

const pctOf = (n, total) => (total ? Math.round((1000 * n) / total) / 10 : 0);

// ---- shared hover tooltip (marks carry data-viz-tip)
const vizTip = $('#viz-tip');
function showVizTip(el, x, y) {
  vizTip.innerHTML = el.dataset.vizTip;
  vizTip.classList.remove('hidden');
  const r = vizTip.getBoundingClientRect();
  const left = Math.min(window.innerWidth - r.width - 8, Math.max(8, x + 14));
  const top = y - r.height - 12 < 8 ? y + 18 : y - r.height - 12;
  vizTip.style.transform = `translate(${left}px, ${top}px)`;
}
document.addEventListener('mousemove', (e) => {
  const el = e.target.closest('[data-viz-tip]');
  if (el) showVizTip(el, e.clientX, e.clientY); else vizTip.classList.add('hidden');
});
let tipFocusEl = null; // keyboard-focused mark: keep its tooltip attached while the page scrolls
const showFocusTip = () => {
  const r = tipFocusEl.getBoundingClientRect();
  showVizTip(tipFocusEl, r.left + r.width / 2, r.top);
};
document.addEventListener('focusin', (e) => {
  tipFocusEl = e.target.closest('[data-viz-tip]');
  if (tipFocusEl) showFocusTip();
});
document.addEventListener('focusout', () => { tipFocusEl = null; vizTip.classList.add('hidden'); });
document.addEventListener('scroll', () => { if (tipFocusEl) showFocusTip(); else vizTip.classList.add('hidden'); }, true);

// ---- components
function dashCard({ id, title, sub = '', span = 4, body, table = null, action = '' }) {
  const toggle = table ? `<button class="btn btn-ghost btn-sm view-toggle" data-view-toggle="${id}" aria-pressed="false">
      ${icon('table')}<span>Table</span></button>` : '';
  return `<section class="card dash-card span-${span}" id="${id}" aria-labelledby="${id}-t">
    <header class="dash-card-head">
      <div><h2 id="${id}-t">${title}</h2>${sub ? `<p>${sub}</p>` : ''}</div>
      <div class="dash-card-actions">${action}${toggle}</div>
    </header>
    <div class="view-chart">${body}</div>
    ${table ? `<div class="view-table hidden">${table}</div>` : ''}
  </section>`;
}
document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-view-toggle]');
  if (!btn) return;
  const card = $('#' + btn.dataset.viewToggle);
  const showTable = btn.getAttribute('aria-pressed') !== 'true';
  btn.setAttribute('aria-pressed', String(showTable));
  btn.innerHTML = showTable ? `${icon('bars')}<span>Chart</span>` : `${icon('table')}<span>Table</span>`;
  $('.view-chart', card).classList.toggle('hidden', showTable);
  $('.view-table', card).classList.toggle('hidden', !showTable);
});

const miniTable = (head, rows) => `<div class="table-wrap"><table class="table table-compact">
  <thead><tr>${head.map((h, i) => `<th${i ? ' class="num"' : ''}>${h}</th>`).join('')}</tr></thead>
  <tbody>${rows.map((r) => `<tr>${r.map((c, i) => `<td${i ? ' class="num"' : ''}>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;

// Ranked horizontal bars, one hue; "Not set"/"Other" in context grey.
function rankedBars(items, { total, unit = 'hosts', nav } = {}) {
  if (!items.length) return emptyState('bars', 'No data yet', 'This fills in as hosts are added to the inventory.');
  const max = Math.max(...items.map((i) => i.value)) || 1;
  const sum = total ?? items.reduce((a, i) => a + i.value, 0);
  return `<div class="rb">${items.map((it) => {
    const ctx = it.label === NOT_SET_LABEL || it.other;
    const tip = `<b>${esc(it.label)}</b><br>${it.value.toLocaleString()} ${unit} · ${pctOf(it.value, sum)}%`;
    const target = nav && !ctx ? nav(it) : '';
    const tag = target ? 'a' : 'div';
    return `<${tag} class="rb-row${target ? ' rb-link' : ''}" ${target ? `href="${target.href || '#'}" data-dash-nav='${esc(JSON.stringify(target))}'` : 'tabindex="0"'}
        data-viz-tip="${esc(tip)}" aria-label="${esc(`${it.label}: ${it.value} ${unit}`)}">
      <span class="rb-label${ctx ? ' muted' : ''}">${esc(it.label)}</span>
      <span class="rb-track"><span class="rb-bar" style="width:${Math.max(1.5, (100 * it.value) / max)}%;background:${ctx ? DV.context : DV.series}"></span></span>
      <span class="rb-val tabular">${it.value.toLocaleString()}</span>
    </${tag}>`;
  }).join('')}</div>`;
}
const NOT_SET_LABEL = 'Not set';
const rankedTable = (items, unit, total) => {
  const sum = total ?? items.reduce((a, i) => a + i.value, 0);
  return miniTable(['Value', unit, 'Share'], items.map((i) => [esc(i.label), i.value.toLocaleString(), `${pctOf(i.value, sum)}%`]));
};

// Thin segmented bar for one block: used | not in inventory | reserved | free.
function blockBar(b) {
  const parts = [
    ['used', b.used - b.unmanaged], ['unmanaged', b.unmanaged], ['reserved', b.reserved], ['free', b.free],
  ].filter(([, n]) => n > 0);
  return `<div class="seg-bar" role="img" aria-label="${esc(`${b.name}: ${b.used} used, ${b.reserved} reserved, ${b.free} free of ${b.usable}`)}">${parts.map(([k, n]) =>
    `<span style="flex:${n};background:${IP_STATES[k].color}" data-viz-tip="${esc(`<b>${esc(b.name)}</b> · ${IP_STATES[k].label}<br>${n} of ${b.usable} IPs · ${pctOf(n, b.usable)}%`)}"></span>`).join('')}</div>`;
}

function meter(pct, color = DV.series) {
  return `<div class="meter" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><span style="width:${pct}%;background:${color}"></span></div>`;
}

function statusRow(a) {
  const m = STATUS_META[a.level];
  return `<a class="att-row" href="${esc(a.link || '#')}">
    <span class="att-icon" style="color:${DV.status[a.level]}">${icon(m.icon)}</span>
    <span class="att-text"><span class="att-title">${esc(a.title)}</span><span class="att-detail">${esc(a.detail)}</span></span>
    <span class="att-level" style="color:${DV.status[a.level]}">${m.label}</span>
  </a>`;
}

// Drill-down: bars that filter the inventory.
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-dash-nav]');
  if (!el) return;
  e.preventDefault();
  const t = JSON.parse(el.dataset.dashNav);
  if (t.inventory) {
    $('#inv-search').value = t.inventory.q || '';
    $('#inv-category').value = t.inventory.category || '';
    $('#inv-block').value = '';
    inventoryOffset = 0;
    location.hash = '#inventory';
  } else if (t.href) location.hash = t.href;
});

function renderDashboard() {
  const d = dashData;
  const t = d.totals;
  $('#dash-updated').textContent = `Updated ${new Date(d.generated_at).toLocaleTimeString()}`;
  $('#dash-updated').title = t.last_scan ? `Last scan ${fmtDate(t.last_scan)}` : 'No scans yet';

  // Headline numbers: stat tiles, not charts.
  const tile = (k) => `<div class="kpi">
      <span class="kpi-icon" style="color:${tc(k.color)};background:${tc(k.color)}1f">${icon(k.icon)}</span>
      <div class="kpi-body"><div class="kpi-value">${k.value}</div><div class="kpi-label">${esc(k.label)}</div>
        ${k.extra || ''}</div></div>`;
  $('#dash-kpis').innerHTML = [
    { label: 'Hosts', value: t.hosts.toLocaleString(), icon: 'server', color: '#7fb0ff',
      extra: `<div class="kpi-sub">+${t.added_7d} in 7 days</div>` },
    { label: 'IP utilization', value: `${t.utilization}%`, icon: 'grid', color: '#7fb0ff',
      extra: `${meter(t.utilization)}<div class="kpi-sub">${(t.used + t.reserved).toLocaleString()} / ${t.usable.toLocaleString()} IPs</div>` },
    { label: 'Free IPs', value: t.free.toLocaleString(), icon: 'check', color: IP_STATES.free.color,
      extra: `<div class="kpi-sub">in ${t.blocks} blocks</div>` },
    { label: 'Unknown devices', value: t.unknown_devices, icon: 'alert', color: t.unknown_devices ? DV.status.critical : DV.status.good,
      extra: `<div class="kpi-sub">${t.unknown_devices ? 'not in inventory' : 'none found'}</div>` },
    { label: 'Not responding', value: t.not_responding_hosts, icon: 'clock', color: t.not_responding_hosts ? DV.status.warning : DV.status.good,
      extra: `<div class="kpi-sub">on last scan</div>` },
    { label: 'Dependencies', value: t.dependencies, icon: 'link', color: '#c4b5fd',
      extra: `<div class="kpi-sub">${d.quality.find((q) => q.key === 'deps').pct}% of hosts</div>` },
  ].map(tile).join('');

  const cards = [];

  // IP utilization by block: list rows with a thin segmented bar beside the figures.
  const legend = `<div class="legend inline">${['used', 'unmanaged', 'reserved', 'free'].map((k) =>
    `<span><i style="background:${IP_STATES[k].color}"></i>${IP_STATES[k].label}</span>`).join('')}</div>`;
  cards.push(dashCard({
    id: 'dc-blocks', span: 8, title: 'IP utilization by block',
    sub: t.last_scan ? `Scan data as of ${fmtDate(t.last_scan)}` : 'No scans recorded yet',
    action: legend,
    body: d.blocks.length ? `<div class="blk-list">${d.blocks.map((b) => `
      <a class="blk-row" href="#blocks/${b.id}">
        <span class="blk-name"><b>${esc(b.name)}</b><span class="mono muted">${esc(b.cidr)}${b.vlan != null ? ` · VLAN ${b.vlan}` : ''}</span></span>
        ${blockBar(b)}
        <span class="blk-fig tabular"><b>${b.utilization}%</b><span class="muted">${b.used} used · ${b.free} free</span></span>
        <span class="blk-flag">${b.unmanaged ? `<span class="chip danger" title="Not in inventory">${b.unmanaged} unknown</span>` : ''}${b.stale ? '<span class="chip warning">Stale scan</span>' : ''}</span>
      </a>`).join('')}</div>`
      : emptyState('grid', 'No IP blocks yet', 'Add your address blocks on the IP blocks page.', `<a class="btn btn-primary" href="#blocks">${icon('plus')}<span>Add a block</span></a>`),
    table: miniTable(['Block', 'Usable', 'Used', 'Not in inv.', 'Reserved', 'Free', 'Util.'],
      d.blocks.map((b) => [`${esc(b.name)} <span class="mono muted">${esc(b.cidr)}</span>`, b.usable, b.used, b.unmanaged, b.reserved, b.free, `${b.utilization}%`])),
  }));

  // Needs attention: status icon + label, never colour alone.
  cards.push(dashCard({
    id: 'dc-attention', span: 4, title: 'Needs attention', sub: `${d.attention.length || 'No'} item${d.attention.length === 1 ? '' : 's'}`,
    body: `<div class="att-list">${d.attention.length ? d.attention.map(statusRow).join('')
      : statusRow({ level: 'good', title: 'Nothing needs attention', detail: 'Inventory, blocks and scans look healthy.', link: '#blocks' })}</div>`,
  }));

  const invNav = (field) => (it) => ({ inventory: { q: it.label }, href: '#inventory', field });
  cards.push(dashCard({ id: 'dc-env', title: 'Hosts by environment', sub: 'Click a bar to filter the inventory',
    body: rankedBars(d.environments, { total: t.hosts, nav: invNav() }), table: rankedTable(d.environments, 'Hosts', t.hosts) }));
  cards.push(dashCard({ id: 'dc-role', title: 'Hosts by role', sub: 'Top 8; the rest fold into Other',
    body: rankedBars(d.roles, { total: t.hosts, nav: invNav() }), table: rankedTable(d.roles, 'Hosts', t.hosts) }));
  cards.push(dashCard({ id: 'dc-owner', title: 'Hosts by owner', sub: 'Who uses the addresses',
    body: rankedBars(d.owners, { total: t.hosts, nav: invNav() }), table: rankedTable(d.owners, 'Hosts', t.hosts) }));

  const svcItems = d.service_categories.map((c) => ({ label: c.category, value: c.hosts, ports: c.ports }));
  cards.push(dashCard({ id: 'dc-svc', title: 'Services offered', sub: 'Hosts with an open port per service type',
    body: rankedBars(svcItems, { total: t.hosts, nav: (it) => ({ inventory: { category: it.label }, href: '#inventory' }) }),
    table: miniTable(['Service type', 'Hosts', 'Open ports'], svcItems.map((i) => [esc(i.label), i.value, i.ports])) }));

  const depItems = d.dependency_categories.map((c) => ({ label: c.category, value: c.n }));
  cards.push(dashCard({ id: 'dc-dep', title: 'Dependencies by type',
    sub: d.dependency_sources.length ? d.dependency_sources.map((x) => `${x.n} ${esc(x.source)}`).join(' · ') : 'None recorded yet',
    body: depItems.length ? rankedBars(depItems, { unit: 'dependencies', nav: () => ({ href: '#topology' }) })
      : emptyState('link', 'No dependencies yet', 'Open a host and add dependencies or run auto-discovery.'),
    table: depItems.length ? rankedTable(depItems, 'Dependencies') : null }));

  // OS mix: one whole in <= 6 parts, read at a glance -> tall segmented bar.
  const osItems = d.os.items;
  const osTotal = osItems.reduce((a, i) => a + i.value, 0);
  const osColor = (i) => (osItems[i].label === 'Unknown' || osItems[i].other ? DV.context : DV.os[i % DV.os.length]);
  cards.push(dashCard({ id: 'dc-os', title: 'Operating systems',
    sub: d.os.inferred ? `${d.os.inferred} of ${osTotal} inferred from open ports` : 'From recorded OS',
    body: osTotal ? `<div class="tall-bar">${osItems.map((it, i) => {
        const p = pctOf(it.value, osTotal);
        return `<span style="flex:${it.value};background:${osColor(i)}" tabindex="0" data-viz-tip="${esc(`<b>${esc(it.label)}</b><br>${it.value} hosts · ${p}%`)}">${p >= 12 ? `${p}%` : ''}</span>`;
      }).join('')}</div>
      <div class="legend">${osItems.map((it, i) => `<span><i style="background:${osColor(i)}"></i>${esc(it.label)} <b class="tabular">${it.value}</b></span>`).join('')}</div>`
      : emptyState('server', 'No hosts yet', 'Scan a range and save hosts first.'),
    table: osTotal ? rankedTable(osItems, 'Hosts', osTotal) : null }));

  // Most depended-on servers.
  cards.push(dashCard({ id: 'dc-crit', span: 6, title: 'Most depended-on servers', sub: 'An outage here affects the most other servers',
    body: d.critical_servers.length ? miniTable(['Server', 'Used by', 'Services'], d.critical_servers.map((c) => [
      `${c.host_id ? `<button class="link-btn mono" data-open="${c.host_id}">${esc(c.ip)}</button>` : `<span class="mono">${esc(c.ip)}</span>`}
        ${c.hostname ? ` <span class="muted">${esc(c.hostname)}</span>` : ''}${c.host_id ? '' : ' <span class="chip warning">Not in inventory</span>'}`,
      `${c.consumers} server${c.consumers === 1 ? '' : 's'}`,
      `<span class="badge-list right">${c.categories.map(catBadge).join('')}</span>`]))
      : emptyState('link', 'No dependencies yet', 'Map NTP, DNS and database usage per host to see critical servers here.') }));

  // Data quality: coverage meters.
  cards.push(dashCard({ id: 'dc-quality', span: 6, title: 'Inventory completeness', sub: 'Share of active hosts with each field filled in',
    body: `<div class="q-list">${d.quality.map((q) => `
      <div class="q-row" tabindex="0" data-viz-tip="${esc(`<b>${q.label}</b><br>${q.pct}% · ${q.missing} host${q.missing === 1 ? '' : 's'} missing`)}">
        <span class="q-label">${esc(q.label)}</span>${meter(q.pct)}<span class="q-val tabular"><b>${q.pct}%</b><span class="muted">${q.missing} missing</span></span>
      </div>`).join('')}</div>`,
    table: miniTable(['Field', 'Coverage', 'Missing'], d.quality.map((q) => [esc(q.label), `${q.pct}%`, q.missing])) }));

  // Lists to act on.
  cards.push(dashCard({ id: 'dc-unknown', span: 6, title: 'Unknown devices',
    sub: t.unknown_devices > d.unknown_devices.length ? `First ${d.unknown_devices.length} of ${t.unknown_devices}` : 'Answering scans but not in the inventory',
    body: d.unknown_devices.length ? miniTable(['IP address', 'Block', 'Seen', ''], d.unknown_devices.map((u) => [
      `<span class="mono">${esc(u.ip)}</span>${u.hostname ? ` <span class="muted">${esc(u.hostname)}</span>` : ''}`,
      u.block ? `<a href="#blocks/${u.block_id}">${esc(u.block)}</a>` : dash,
      `<span title="${esc(fmtDate(u.last_alive))}">${relTime(u.last_alive)}</span>`,
      `<button class="btn btn-secondary btn-sm" data-dash-assign="${esc(u.ip)}">${icon('user-plus')}<span>Add</span></button>`]))
      : emptyState('check', 'No unknown devices', 'Every device that answered a scan is in the inventory.') }));
  cards.push(dashCard({ id: 'dc-nr', span: 6, title: 'Assigned but not responding',
    sub: t.not_responding_hosts > d.not_responding.length ? `First ${d.not_responding.length} of ${t.not_responding_hosts}` : 'In the inventory, silent on the last scan',
    body: d.not_responding.length ? miniTable(['IP address', 'Owner', 'Last answered'], d.not_responding.map((h) => [
      `<button class="link-btn mono" data-open="${h.id}">${esc(h.ip)}</button>${h.hostname ? ` <span class="muted">${esc(h.hostname)}</span>` : ''}`,
      orDash(h.owner), h.last_alive ? `<span title="${esc(fmtDate(h.last_alive))}">${relTime(h.last_alive)}</span>` : '<span class="muted">Never</span>']))
      : emptyState('check', 'All assigned IPs responding', 'Or not scanned yet — scans flag hosts that stop answering.') }));

  $('#dash-grid').innerHTML = cards.join('');
}

// "Add" on an unknown device: the Assign IP dialog with the address filled in.
document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-dash-assign]');
  if (!btn) return;
  await openAssignPicker();
  af('ip').value = btn.dataset.dashAssign;
  await lookupAssignIp();
  assignSnapshot = assignState(); // the prefilled IP/hostname/status aren't "unsaved edits"
  af('owner').focus();
});

// ------------------------------------------------------------------ init
async function checkHealth() {
  const el = $('#api-status');
  try {
    await api('/health');
    el.className = 'api-status ok'; $('.label', el).textContent = 'API connected';
  } catch {
    el.className = 'api-status down'; $('.label', el).textContent = 'API unreachable';
  }
}

async function startApp() {
  $$('#host-form :is(input, select, textarea)').forEach((f) => { f.disabled = !canWrite(); });
  await loadMeta(); // service type colours are needed by the first page drawn
  showTab(location.hash.slice(1) || 'dashboard');
  checkHealth();
  setInterval(checkHealth, 30000);
  refreshNavCount();
  api('/subnets').then((b) => { $('#nav-blocks').textContent = b.length || ''; }).catch(() => {});
  api('/subnets/scan-all').then((b) => { batch = b; if (batchRunning()) pollBatch(); }).catch(() => {});
}

// Service types feed several dropdowns and the scan help text; reloaded after
// they change on the Service types page.
async function loadMeta() {
  try { META = await api('/meta'); } catch (err) { return toast('Backend not reachable: ' + err.message, true); }
  const opts = META.categories.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  const refill = (select, first = '') => {
    const keep = select.value;
    select.innerHTML = first + opts;
    select.value = keep;
    if (select.selectedIndex < 0) select.selectedIndex = 0;
  };
  refill($('#inv-category'), '<option value="">All service types</option>');
  refill($('#topo-category'), '<option value="">All service types</option>');
  refill($('#dep-category'));
  refill($('#edit-dep-form').elements.category);
  $('#dep-category').dispatchEvent(new Event('change'));
  $('#nav-services').textContent = META.categories.length || '';
  $('#scan-ports-help').textContent =
    `Optional. Leave blank to probe ${META.default_ports.length} service type ports plus DNS/NTP over UDP.`;
  $('#scan-targets-help').textContent =
    `CIDR, ranges or single IPs, separated by commas · up to ${META.max_hosts.toLocaleString()} addresses per scan.`;
}

// ------------------------------------------------------------------ sign-in
const MIN_PASSWORD = 10;
const ROLE_LABELS = { admin: 'Admin', operator: 'Operator', viewer: 'Viewer' };

function showAuth(info = '') {
  document.body.classList.remove('authed');
  $('#auth-view').classList.remove('hidden');
  $('#login-info').textContent = info;
  $('#login-info').classList.toggle('hidden', !info);
  $('#login-form').elements.username.focus();
}

function sessionExpired() {
  ME = null;
  $$('dialog[open]').forEach((d) => d.close());
  showAuth('Your session has ended. Sign in again to continue.');
}

function loginError(msg) {
  $('#login-error').textContent = msg;
  $('#login-error').classList.toggle('hidden', !msg);
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  const username = f.username.value.trim();
  if (!username || !f.password.value) {
    loginError('Enter your username and password.');
    (username ? f.password : f.username).focus();
    return;
  }
  loginError('');
  await withLoading($('#login-btn'), 'Signing in…', async () => {
    try {
      const me = await api('/auth/login', { method: 'POST', body: { username, password: f.password.value, remember: f.remember.checked } });
      f.password.value = '';
      if (me.must_change_password) { ME = me; openPassword(true); return; }
      enterApp();
    } catch (err) {
      loginError(err.status ? err.message : 'Can\'t reach the server. Try again.');
      f.password.value = '';
      f.password.focus();
    }
  });
});

const enterApp = () => { leavingOnPurpose = true; location.reload(); }; // a clean start for the new user

$('#login-form').elements.password.addEventListener('keyup', (e) => {
  $('#login-caps').classList.toggle('hidden', !e.getModifierState?.('CapsLock'));
});

// Show / hide buttons on every password field.
document.addEventListener('click', (e) => {
  const btn = e.target.closest('.pw-toggle');
  if (!btn) return;
  const input = btn.previousElementSibling;
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  btn.setAttribute('aria-pressed', show);
  btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  $('use', btn).setAttribute('href', show ? '#i-eye-off' : '#i-eye');
});

$('#me-logout').addEventListener('click', async () => {
  if (!(await confirmDiscardScan('Discard and sign out', 'Signing out clears these results.'))) return;
  try { await api('/auth/logout', { method: 'POST' }); } catch { /* already signed out */ }
  enterApp();
});

// ------------------------------------------------------------------ change password
let forcedPassword = false;
const pf = () => $('#pw-form').elements;

function pwError(msg) {
  $('#pw-error').textContent = msg;
  $('#pw-error').classList.toggle('hidden', !msg);
}

function openPassword(forced = false) {
  forcedPassword = forced;
  $('#pw-form').reset();
  $$('#pw-form .pw-toggle').forEach((b) => { if (b.previousElementSibling.type === 'text') b.click(); });
  pf().username.value = ME.username;
  pwError('');
  $('#pw-sub').textContent = forced
    ? 'You signed in with a temporary password. Choose your own to continue.'
    : `Other devices signed in as ${ME.username} will be signed out.`;
  $('#pw-rule').textContent = `At least ${MIN_PASSWORD} characters, and it can't contain your username.`;
  $('#pw-close').classList.toggle('hidden', forced);
  $('#pw-cancel span').textContent = forced ? 'Sign out' : 'Cancel';
  $('#pw-dlg').showModal();
  pf().current_password.focus();
}

async function closePassword() {
  if (!forcedPassword) return $('#pw-dlg').close();
  try { await api('/auth/logout', { method: 'POST' }); } catch { /* already signed out */ }
  enterApp();
}
$('#pw-cancel').addEventListener('click', closePassword);
$('#pw-close').addEventListener('click', closePassword);
$('#pw-dlg').addEventListener('cancel', (e) => { if (forcedPassword) e.preventDefault(); });
$('#me-password').addEventListener('click', () => openPassword());

$('#pw-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = pf();
  if (!f.current_password.value) { pwError('Enter your current password.'); return f.current_password.focus(); }
  if (f.new_password.value.length < MIN_PASSWORD) { pwError(`Your new password needs at least ${MIN_PASSWORD} characters.`); return f.new_password.focus(); }
  if (f.new_password.value !== f.confirm_password.value) { pwError('The two new passwords don\'t match.'); return f.confirm_password.focus(); }
  pwError('');
  await withLoading($('#pw-save'), 'Saving…', async () => {
    try {
      await api('/auth/password', { method: 'POST', body: { current_password: f.current_password.value, new_password: f.new_password.value } });
      if (forcedPassword) return enterApp();
      $('#pw-dlg').close();
      toast('Password changed');
    } catch (err) { pwError(err.message); }
  });
});

// ------------------------------------------------------------------ users
let users = [];

async function loadUsers() {
  try { users = await api('/users'); } catch (err) { return toast(err.message, true); }
  $('#nav-users').textContent = users.length || '';
  renderUsers();
}

// Every user is loaded at once, so paging happens here.
let usersOffset = 0;
const usersPageSize = () => Number($('#users-page-size').value);
function renderUsers() {
  const size = usersPageSize();
  // Deleting the last user on the last page leaves this page past the end.
  if (usersOffset >= users.length) usersOffset = Math.max(0, Math.floor((users.length - 1) / size) * size);
  const page = users.slice(usersOffset, usersOffset + size);
  $('#users-body').innerHTML = page.map(userRow).join('');
  const last = usersOffset + page.length;
  $('#users-pager').hidden = !users.length;
  $('#users-range').textContent = `${usersOffset + 1}–${last} of ${users.length}`;
  $('#users-page').textContent = `Page ${Math.floor(usersOffset / size) + 1} of ${Math.ceil(users.length / size)}`;
  $('#users-prev').disabled = usersOffset === 0;
  $('#users-next').disabled = last >= users.length;
}
$('#users-page-size').addEventListener('change', () => { usersOffset = 0; renderUsers(); });
$('#users-prev').addEventListener('click', () => { usersOffset = Math.max(0, usersOffset - usersPageSize()); renderUsers(); });
$('#users-next').addEventListener('click', () => { usersOffset += usersPageSize(); renderUsers(); });

function userRow(u) {
  const self = u.id === ME.id;
  const status = !u.active ? '<span class="chip">Inactive</span>'
    : u.locked ? '<span class="chip danger">Locked</span>'
    : u.must_change_password ? '<span class="chip warning">Password change pending</span>'
    : '<span class="chip success">Active</span>';
  const when = u.last_login
    ? `<span class="tip" tabindex="0" data-tip="${esc(fmtDate(u.last_login))} · ${esc(u.last_login_ip || 'unknown address')}">${esc(relTime(u.last_login))}</span>`
    : '<span class="muted">Never</span>';
  const action = (attr, ic, tip, cls = 'btn-ghost') =>
    `<button class="btn ${cls} btn-sm btn-icon tip" data-${attr}="${u.id}" data-tip="${esc(tip)}" aria-label="${esc(`${tip}: ${u.username}`)}">${icon(ic)}</button>`;
  return `<tr>
    <td><span class="cell-strong">${esc(u.full_name || u.username)}</span>${self ? ' <span class="chip info">You</span>' : ''}
      <div class="muted mono small">${esc(u.username)}</div></td>
    <td>${esc(ROLE_LABELS[u.role])}</td>
    <td>${status}</td>
    <td class="nowrap">${when}</td>
    <td class="num">${u.sessions}</td>
    <td class="col-actions"><div class="row-actions">
      ${u.locked ? action('user-unlock', 'unlock', 'Unlock') : ''}
      ${u.sessions && !self ? action('user-signout', 'logout', 'Sign out everywhere') : ''}
      ${action('user-edit', 'pencil', 'Edit')}
      ${self ? '' : action('user-reset', 'key', 'Reset password')}
      ${self ? '' : action('user-delete', 'trash', 'Delete', 'btn-danger-ghost')}
    </div></td></tr>`;
}

$('#users-body').addEventListener('click', async (e) => {
  const hit = (name) => e.target.closest(`[data-${name}]`);
  const row = hit('user-edit') || hit('user-reset') || hit('user-delete') || hit('user-unlock') || hit('user-signout');
  if (!row) return;
  const u = users.find((x) => String(x.id) === Object.values(row.dataset)[0]);
  if (!u) return;
  if (hit('user-edit')) return openUser(u);
  if (hit('user-reset')) return openReset(u);
  const name = `<b>${esc(u.username)}</b>`;
  try {
    if (hit('user-unlock')) {
      await api(`/users/${u.id}/unlock`, { method: 'POST' });
      toast(`Unlocked ${u.username}`);
    } else if (hit('user-signout')) {
      if (!(await confirmDialog({ title: 'Sign out this user?', body: `<p>${name} will be signed out on every device.</p>`, confirmLabel: 'Sign out', icon: 'logout' }))) return;
      await api(`/users/${u.id}/sign-out`, { method: 'POST' });
      toast(`Signed out ${u.username}`);
    } else {
      if (!(await confirmDialog({ title: 'Delete this user?', body: `<p>${name} will lose access immediately. Inventory data isn't affected.</p><p class="muted">This can't be undone.</p>`, confirmLabel: 'Delete user' }))) return;
      await api(`/users/${u.id}`, { method: 'DELETE' });
      toast(`Deleted ${u.username}`);
    }
    loadUsers();
  } catch (err) { toast(err.message, true); }
});

// Add / edit user dialog
let editingUser = null;
let userSnapshot = '';
const uf = () => $('#user-form').elements;
const userState = () => JSON.stringify([...new FormData($('#user-form'))].concat([['active', uf().active.checked]]));

function userError(msg) {
  $('#user-error').textContent = msg;
  $('#user-error').classList.toggle('hidden', !msg);
}

function openUser(u = null) {
  editingUser = u;
  const self = u?.id === ME.id;
  $('#user-form').reset();
  userError('');
  $('#user-title').textContent = u ? `Edit ${u.username}` : 'Add user';
  $('#user-sub').textContent = self ? "You can't change your own role or deactivate yourself." : '';
  const f = uf();
  f.username.value = u?.username || '';
  f.username.readOnly = !!u;
  f.full_name.value = u?.full_name || '';
  f.role.value = u?.role || 'viewer';
  f.role.disabled = self;
  f.active.checked = u ? u.active : true;
  f.active.disabled = self;
  $('#user-active-wrap').classList.toggle('hidden', !u);
  $('#user-pw-wrap').classList.toggle('hidden', !!u);
  $('#user-must-wrap').classList.toggle('hidden', !!u);
  $('#user-password-error').classList.add('hidden');
  $('#user-username-error').classList.add('hidden');
  userSnapshot = userState();
  $('#user-dlg').showModal();
  (u ? f.full_name : f.username).focus();
}

$('#user-add').addEventListener('click', () => openUser());
guardDialog($('#user-dlg'), {
  isDirty: () => userState() !== userSnapshot,
  describe: () => (editingUser ? esc(editingUser.username) : 'this new user'),
  focus: () => (editingUser ? uf().full_name : uf().username),
  closeButtons: [$('#user-close'), $('#user-cancel')],
});

function fieldMessage(id, msg) {
  const el = $('#' + id);
  el.textContent = msg;
  el.classList.toggle('hidden', !msg);
}

$('#user-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = uf();
  userError('');
  fieldMessage('user-username-error', '');
  fieldMessage('user-password-error', '');
  if (!editingUser) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,31}$/.test(f.username.value.trim())) {
      fieldMessage('user-username-error', 'Use 2-32 letters, digits, dots, dashes or underscores.');
      return f.username.focus();
    }
    if (f.password.value.length < MIN_PASSWORD) {
      fieldMessage('user-password-error', `Use at least ${MIN_PASSWORD} characters.`);
      return f.password.focus();
    }
  }
  const self = editingUser?.id === ME.id;
  const body = editingUser
    ? { full_name: f.full_name.value, ...(self ? {} : { role: f.role.value, active: f.active.checked }) }
    : { username: f.username.value.trim(), full_name: f.full_name.value, role: f.role.value,
        password: f.password.value, must_change_password: f.must_change_password.checked };
  await withLoading($('#user-save'), 'Saving…', async () => {
    try {
      await api(editingUser ? `/users/${editingUser.id}` : '/users', { method: editingUser ? 'PUT' : 'POST', body });
      $('#user-dlg').close();
      toast(editingUser ? `Saved ${editingUser.username}` : `Added ${body.username}`);
      if (self) { ME.full_name = f.full_name.value.trim() || null; renderMe(); }
      loadUsers();
    } catch (err) { userError(err.message); }
  });
});

// Reset password dialog
let resettingUser = null;
const rf = () => $('#reset-form').elements;

function openReset(u) {
  resettingUser = u;
  $('#reset-form').reset();
  $('#reset-password-error').classList.add('hidden');
  $('#reset-sub').textContent = `Sets a temporary password for ${u.username} and signs them out on every device. Share it with them privately.`;
  $('#reset-dlg').showModal();
  rf().password.focus();
}

guardDialog($('#reset-dlg'), {
  isDirty: () => !!rf().password.value,
  describe: () => esc(resettingUser?.username || 'this user'),
  focus: () => rf().password,
  closeButtons: [$('#reset-close'), $('#reset-cancel')],
});

$('#reset-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = rf();
  fieldMessage('reset-password-error', '');
  if (f.password.value.length < MIN_PASSWORD) {
    fieldMessage('reset-password-error', `Use at least ${MIN_PASSWORD} characters.`);
    return f.password.focus();
  }
  await withLoading($('#reset-save'), 'Resetting…', async () => {
    try {
      await api(`/users/${resettingUser.id}/reset-password`, { method: 'POST', body: { password: f.password.value, must_change_password: f.must_change_password.checked } });
      $('#reset-dlg').close();
      toast(`Password reset for ${resettingUser.username}`);
      loadUsers();
    } catch (err) { fieldMessage('reset-password-error', err.message); }
  });
});

// Generate / copy buttons on the temporary-password fields
const PW_CHARS = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function generatePassword(length = 16) {
  // Rejection sampling keeps every character equally likely.
  const limit = 256 - (256 % PW_CHARS.length);
  let out = '';
  while (out.length < length) {
    for (const b of crypto.getRandomValues(new Uint8Array(length * 2))) {
      if (b < limit && out.length < length) out += PW_CHARS[b % PW_CHARS.length];
    }
  }
  return out;
}

document.addEventListener('click', async (e) => {
  const gen = e.target.closest('[data-pw-generate]');
  if (gen) { $('#' + gen.dataset.pwGenerate).value = generatePassword(); return; }
  const copy = e.target.closest('[data-pw-copy]');
  if (!copy) return;
  const input = $('#' + copy.dataset.pwCopy);
  if (!input.value) return;
  // navigator.clipboard needs HTTPS or localhost; this app is often on plain HTTP.
  input.select();
  const ok = navigator.clipboard
    ? await navigator.clipboard.writeText(input.value).then(() => true, () => false)
    : document.execCommand('copy');
  toast(ok ? 'Password copied' : 'Copy failed: select the password and copy it manually', !ok);
});

// ------------------------------------------------------------------ activity log
const activityPageSize = () => Number($('#act-page-size').value);
const ACTIVITY_RESULTS = {
  success: ['success', 'Succeeded'],
  failed: ['warning', 'Failed'],
  denied: ['danger', 'Denied'],
};
let activityOffset = 0;
let activityRequest = 0;

function activityParams() {
  const p = new URLSearchParams();
  const set = (key, value) => { if (value) p.set(key, value); };
  set('q', $('#act-search').value.trim());
  set('category', $('#act-category').value);
  set('outcome', $('#act-outcome').value);
  // Dates are the user's local days; "To" includes the whole of that day.
  const since = $('#act-since').value;
  const until = $('#act-until').value;
  if (since) p.set('since', new Date(`${since}T00:00:00`).toISOString());
  if (until) {
    const end = new Date(`${until}T00:00:00`);
    end.setDate(end.getDate() + 1);
    p.set('until', end.toISOString());
  }
  return p;
}

function activityRow(a) {
  const [cls, label] = ACTIVITY_RESULTS[a.outcome];
  const user = a.username === 'system' ? '<span class="muted">System</span>' : esc(a.username);
  return `<tr>
    <td class="nowrap tabular">${esc(fmtDate(a.at))}</td>
    <td class="nowrap">${user}</td>
    <td class="nowrap">${esc(a.action)}</td>
    <td class="activity-target">${orDash(a.target)}</td>
    <td class="activity-detail">${orDash(a.detail)}</td>
    <td class="nowrap mono small">${orDash(a.ip)}</td>
    <td><span class="chip ${cls}">${label}</span></td>
  </tr>`;
}

async function loadActivity() {
  const request = ++activityRequest;
  const params = activityParams();
  $('#act-export').href = `/api/activity/export.csv?${params}`;
  const size = activityPageSize();
  params.set('limit', size);
  params.set('offset', activityOffset);
  let data;
  try { data = await api(`/activity?${params}`); } catch (err) { return toast(err.message, true); }
  if (request !== activityRequest) return; // a newer filter change already won
  // Old entries pruned meanwhile can leave this page past the end.
  if (data.total && activityOffset >= data.total) {
    activityOffset = Math.floor((data.total - 1) / size) * size;
    return loadActivity();
  }
  $('#act-body').innerHTML = data.items.length
    ? data.items.map(activityRow).join('')
    : emptyRow(7, 'history', 'No activity found', 'Try a wider date range or clear the filters.');
  const first = data.items.length ? activityOffset + 1 : 0;
  const last = activityOffset + data.items.length;
  $('#act-pager').hidden = !data.total;
  $('#act-count').textContent = `${first.toLocaleString()}–${last.toLocaleString()} of ${data.total.toLocaleString()}`;
  $('#act-page').textContent = `Page ${(Math.floor(activityOffset / size) + 1).toLocaleString()} of ${Math.ceil(data.total / size).toLocaleString()}`;
  $('#act-prev').disabled = activityOffset === 0;
  $('#act-next').disabled = last >= data.total;
}

const reloadActivity = () => { activityOffset = 0; loadActivity(); };
let activitySearchTimer;
$('#act-search').addEventListener('input', () => {
  clearTimeout(activitySearchTimer);
  activitySearchTimer = setTimeout(reloadActivity, 250);
});
['#act-category', '#act-outcome', '#act-since', '#act-until', '#act-page-size'].forEach((id) => $(id).addEventListener('change', reloadActivity));
$('#act-refresh').addEventListener('click', (e) => withLoading(e.currentTarget, 'Refreshing…', loadActivity));
$('#act-prev').addEventListener('click', () => { activityOffset = Math.max(0, activityOffset - activityPageSize()); loadActivity(); });
$('#act-next').addEventListener('click', () => { activityOffset += activityPageSize(); loadActivity(); });

// ------------------------------------------------------------------ boot
function renderMe() {
  const name = ME.full_name || ME.username;
  $('#me-name').textContent = name;
  $('#me-role').textContent = ROLE_LABELS[ME.role];
  $('#me-avatar').textContent = name.charAt(0).toUpperCase();
}

(async function boot() {
  try {
    ME = await api('/auth/me');
  } catch (err) {
    showAuth();
    if (err.status !== 401) loginError('Can\'t reach the server. Try again shortly.');
    return;
  }
  if (ME.must_change_password) {
    showAuth();
    return openPassword(true);
  }
  document.body.classList.add('authed');
  document.body.dataset.role = ME.role;
  renderMe();
  if (isAdmin()) api('/users').then((u) => { $('#nav-users').textContent = u.length || ''; }).catch(() => {});
  if (isAdmin()) api('/backups').then((d) => { $('#nav-backups').textContent = d.backups.length || ''; }).catch(() => {});
  refreshAlertCount();
  setInterval(() => { if (ME && !document.hidden) refreshAlertCount(); }, 60000);
  startApp();
})();

// ------------------------------------------------------------------ backup
// Admins only (the API checks too). Restoring is a server command, on purpose.
let backups = [];
let schedule = null;
const fmtSize = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);

async function loadBackups() {
  let data;
  try { data = await api('/backups'); } catch (err) { return toast(err.message, true); }
  backups = data.backups;
  renderSchedule(data.schedule);
  $('#nav-backups').textContent = backups.length || '';
  $('#backup-count').textContent = backups.length;
  $('#backup-note').textContent = `Saved on the server; ${data.schedule.keep === 1 ? 'only the newest is' : `the newest ${data.schedule.keep} are`} kept, manual and scheduled together. Download a copy to keep it somewhere else too.`;
  if (backups.length) $('#backup-restore-name').textContent = backups[0].name;
  $('#backup-body').innerHTML = backups.length ? backups.map((b, i) => `<tr>
      <td><span class="cell-strong mono">${esc(b.name)}</span>${i === 0 ? ' <span class="chip info">Latest</span>' : ''}</td>
      <td>${b.scheduled ? '<span class="chip">Scheduled</span>' : '<span class="chip">Manual</span>'}</td>
      <td><span class="tip" tabindex="0" data-tip="${esc(fmtDate(b.created))}">${esc(relTime(b.created))}</span></td>
      <td class="num tabular">${esc(fmtSize(b.size))}</td>
      <td class="col-actions">
        <a class="btn btn-ghost btn-sm btn-icon tip" href="/api/backups/${encodeURIComponent(b.name)}" download data-tip="Download" aria-label="${esc(`Download ${b.name}`)}">${icon('download')}</a>
        <button class="btn btn-ghost btn-sm btn-icon tip" data-backup-delete="${esc(b.name)}" data-tip="Delete" aria-label="${esc(`Delete ${b.name}`)}">${icon('trash')}</button>
      </td></tr>`).join('')
    : `<tr><td colspan="5"><div class="empty-state compact"><h4>No backups yet</h4><p>Create one to save a copy of the whole database.</p></div></td></tr>`;
}

// Schedule. Times are in the chosen zone; the browser's zone is offered first.
const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const WEEKDAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
function fillZones(selected, sel = $('#sched-tz')) {
  if (!sel.options.length) {
    let zones = [];
    try { zones = Intl.supportedValuesOf('timeZone'); } catch { /* older browser */ }
    zones = [...new Set(['UTC', browserZone, ...zones])];
    sel.innerHTML = zones.map((z) => `<option value="${esc(z)}">${esc(z === browserZone ? `${z} (this browser)` : z)}</option>`).join('');
  }
  if (![...sel.options].some((o) => o.value === selected)) sel.add(new Option(selected, selected));
  sel.value = selected;
}
function untilTime(d) {
  const m = Math.round((new Date(d).getTime() - Date.now()) / 60000);
  if (m < 1) return 'due now';
  if (m < 60) return `in ${m} min`;
  if (m < 48 * 60) return `in ${Math.floor(m / 60)} h ${m % 60} min`;
  return `in ${Math.round(m / 1440)} days`;
}
const fmtInZone = (d, tz) => new Date(d).toLocaleString([], { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' });
function syncScheduleFields() {
  const freq = $('#sched-frequency').value;
  $('#sched-weekday-field').hidden = freq !== 'weekly';
  ['#sched-time', '#sched-tz', '#sched-weekday'].forEach((s) => { $(s).disabled = freq === 'off'; });
}
function renderSchedule(s) {
  schedule = s;
  $('#sched-frequency').value = s.frequency;
  $('#sched-weekday').value = String(s.weekday);
  $('#sched-time').value = s.at_time;
  // A schedule that was never switched on still has the default zone: offer this browser's instead.
  fillZones(s.frequency === 'off' && !s.updated_by ? browserZone : s.tz);
  $('#sched-keep').value = s.keep;
  syncScheduleFields();
  const chip = $('#sched-chip');
  chip.className = 'chip' + (s.frequency === 'off' ? '' : s.last_status === 'failed' ? ' danger' : ' success');
  chip.textContent = s.frequency === 'off' ? 'Off'
    : s.frequency === 'daily' ? `Daily at ${s.at_time}` : `${WEEKDAY_NAMES[s.weekday]}s at ${s.at_time}`;
  const parts = [];
  if (s.frequency !== 'off' && s.next_run) parts.push(`Next backup: <b>${esc(fmtInZone(s.next_run, s.tz))}</b> (${esc(untilTime(s.next_run))})`);
  if (s.last_run) {
    parts.push(s.last_status === 'failed'
      ? `<span class="failed">Last scheduled backup failed ${esc(relTime(s.last_run))}: ${esc(s.last_error || 'unknown error')}</span>`
      : `Last scheduled backup: ${esc(relTime(s.last_run))}`);
  }
  if (s.frequency === 'off') parts.push('Turn on a schedule so backups don\'t depend on someone remembering.');
  $('#sched-status').innerHTML = parts.join(' · ');
}
$('#sched-frequency').addEventListener('change', syncScheduleFields);
$('#sched-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const keep = Number($('#sched-keep').value);
  if (!$('#sched-time').value && $('#sched-frequency').value !== 'off') return toast('Choose a time for the backup', true);
  if (!Number.isInteger(keep) || keep < 1 || keep > 365) return toast('Keep between 1 and 365 backups', true);
  const body = {
    frequency: $('#sched-frequency').value, weekday: Number($('#sched-weekday').value),
    at_time: $('#sched-time').value || schedule.at_time, tz: $('#sched-tz').value, keep,
  };
  return withLoading($('#sched-save'), 'Saving…', async () => {
    if (keep < backups.length && !(await confirmDialog({
      title: 'Delete older backups?', icon: 'alert', confirmLabel: `Keep ${keep}`,
      body: `<p>There are ${backups.length} backups. Keeping ${keep} deletes the ${backups.length - keep} oldest now.</p>`,
    }))) return;
    try {
      await api('/backups/schedule', { method: 'PUT', body });
      toast(body.frequency === 'off' ? 'Scheduled backups turned off' : 'Backup schedule saved');
    } catch (err) { return toast(err.message, true); }
    await loadBackups();
  });
});

$('#backup-create').addEventListener('click', (e) => withLoading(e.currentTarget, 'Creating…', async () => {
  try {
    const b = await api('/backups', { method: 'POST' });
    toast(`Backup created: ${b.name} (${fmtSize(b.size)})`);
  } catch (err) { toast(err.message, true); }
  await loadBackups();
}));

$('#backup-body').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-backup-delete]');
  if (!btn) return;
  const name = btn.dataset.backupDelete;
  if (!(await confirmDialog({ title: 'Delete this backup?', body: `<p><b class="mono">${esc(name)}</b> will be removed from the server. This can't be undone.</p>` }))) return;
  try {
    await api(`/backups/${encodeURIComponent(name)}`, { method: 'DELETE' });
    toast(`Deleted ${name}`);
  } catch (err) { toast(err.message, true); }
  loadBackups();
});

// ------------------------------------------------------------------ alerts
// Raised by the backend when a scan finishes. Everyone can read them;
// operators and admins acknowledge them; admins change the settings.
const ALERT_PAGE = 50;
const ALERT_KINDS = {
  new_device: ['warning', 'New device'],
  host_down: ['danger', 'Stopped responding'],
  host_up: ['success', 'Responding again'],
  port_opened: ['info', 'Ports opened'],
  port_closed: ['', 'Ports closed'],
};
let alertOffset = 0;
let alertRequest = 0;
let alertItems = [];
let alertOpen = 0;

function setAlertCount(n) {
  alertOpen = n;
  $('#nav-alerts').textContent = n ? (n > 999 ? '999+' : n) : '';
  $('#nav-alerts').title = n ? plural(n, 'open alert') : '';
  $('#al-ack-all').disabled = !n;
}
const refreshAlertCount = () => api('/alerts/count').then((d) => setAlertCount(d.open)).catch(() => {});

function alertParams() {
  const p = new URLSearchParams({ state: $('#al-state').value, limit: ALERT_PAGE, offset: alertOffset });
  if ($('#al-kind').value) p.set('kind', $('#al-kind').value);
  if ($('#al-search').value.trim()) p.set('q', $('#al-search').value.trim());
  return p;
}

function alertRow(a) {
  const [cls, label] = ALERT_KINDS[a.kind] || ['', a.kind];
  const addr = a.host_id
    ? `<button class="link-btn mono" data-alert-host="${a.host_id}">${esc(a.ip)}</button>`
    : `<span class="mono">${esc(a.ip)}</span>`;
  const status = a.acknowledged_at
    ? `<span class="chip">Acknowledged</span><div class="alert-ack tip" tabindex="0" data-tip="${esc(fmtDate(a.acknowledged_at))}">${esc(a.acknowledged_by || '')} · ${esc(relTime(a.acknowledged_at))}</div>`
    : `<button class="btn btn-ghost btn-sm" data-alert-ack="${a.id}" aria-label="${esc(`Acknowledge ${label} for ${a.ip}`)}">${icon('check')}<span>Acknowledge</span></button>`;
  return `<tr class="${a.acknowledged_at ? 'is-acked' : ''}">
    <td class="col-check">${a.acknowledged_at ? '' : `<input type="checkbox" data-alert-select="${a.id}" aria-label="${esc(`Select alert for ${a.ip}`)}">`}</td>
    <td class="nowrap"><span class="tip" tabindex="0" data-tip="${esc(fmtDate(a.at))}">${esc(relTime(a.at))}</span></td>
    <td class="nowrap"><span class="chip ${cls}">${esc(label)}</span></td>
    <td class="nowrap">${addr}</td>
    <td>${orDash(a.name)}</td>
    <td class="alert-detail">${orDash(a.detail)}</td>
    <td class="nowrap mono small">${orDash(a.scan)}</td>
    <td class="nowrap">${status}</td>
  </tr>`;
}

async function loadAlerts() {
  const request = ++alertRequest;
  let data;
  try { data = await api(`/alerts?${alertParams()}`); } catch (err) { return toast(err.message, true); }
  if (request !== alertRequest) return;
  if (data.total && alertOffset >= data.total) { alertOffset = clampOffset(alertOffset, data.total, ALERT_PAGE); return loadAlerts(); }
  alertItems = data.items;
  setAlertCount(data.open);
  const state = $('#al-state').value;
  const filtered = $('#al-kind').value || $('#al-search').value.trim();
  $('#al-body').innerHTML = data.items.length ? data.items.map(alertRow).join('')
    : emptyRow(8, state === 'open' && !filtered ? 'check' : 'bell',
      state === 'open' && !filtered ? 'No open alerts' : 'No alerts found',
      state === 'open' && !filtered ? 'Changes found by scans show up here. Schedule scans on the IP blocks page to keep watch.' : 'Try another filter.');
  $('#al-check-all').checked = false;
  $('#al-check-all').disabled = !data.items.some((a) => !a.acknowledged_at);
  syncAlertSelection();
  updatePager('al', alertOffset, data.items.length, data.total, ALERT_PAGE);
}

const selectedAlerts = () => $$('[data-alert-select]:checked').map((c) => Number(c.dataset.alertSelect));
function syncAlertSelection() {
  const n = selectedAlerts().length;
  $('#al-ack-selected').hidden = !n;
  $('#al-ack-selected span').textContent = `Acknowledge ${plural(n, 'selected alert')}`;
}

async function acknowledge(body, btn) {
  await withLoading(btn, 'Saving…', async () => {
    try {
      const r = await api('/alerts/acknowledge', { method: 'POST', body });
      toast(`${plural(r.acknowledged, 'alert')} acknowledged`);
    } catch (err) { toast(err.message, true); }
    await loadAlerts();
  });
  $('#al-ack-all').disabled = !alertOpen; // withLoading re-enabled it
}

$('#al-body').addEventListener('click', (e) => {
  const ack = e.target.closest('[data-alert-ack]');
  if (ack) return acknowledge({ ids: [Number(ack.dataset.alertAck)] }, ack);
  const host = e.target.closest('[data-alert-host]');
  if (host) openHost(Number(host.dataset.alertHost));
});
$('#al-body').addEventListener('change', (e) => {
  if (!e.target.matches('[data-alert-select]')) return;
  const boxes = $$('[data-alert-select]');
  $('#al-check-all').checked = boxes.length > 0 && boxes.every((c) => c.checked);
  syncAlertSelection();
});
$('#al-check-all').addEventListener('change', (e) => {
  $$('[data-alert-select]').forEach((c) => { c.checked = e.target.checked; });
  syncAlertSelection();
});
$('#al-ack-selected').addEventListener('click', (e) => acknowledge({ ids: selectedAlerts() }, e.currentTarget));
$('#al-ack-all').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  const n = alertOpen;
  if (!(await confirmDialog({
    title: 'Acknowledge all open alerts?', icon: 'check', confirmLabel: 'Acknowledge all',
    body: `<p>${esc(n ? `All ${plural(n, 'open alert')}` : 'Every open alert')} will be marked as seen, including ones not on this page.</p>`,
  }))) return;
  acknowledge({ all: true }, btn);
});

const reloadAlerts = () => { alertOffset = 0; loadAlerts(); };
let alertSearchTimer;
$('#al-search').addEventListener('input', () => { clearTimeout(alertSearchTimer); alertSearchTimer = setTimeout(reloadAlerts, 250); });
['#al-state', '#al-kind'].forEach((id) => $(id).addEventListener('change', reloadAlerts));
$('#al-refresh').addEventListener('click', (e) => withLoading(e.currentTarget, 'Refreshing…', loadAlerts));
$('#al-prev').addEventListener('click', () => { alertOffset = Math.max(0, alertOffset - ALERT_PAGE); loadAlerts(); });
$('#al-next').addEventListener('click', () => { alertOffset += ALERT_PAGE; loadAlerts(); });

// ---- settings (admins)
let alertSettings = null;
async function loadAlertSettings() {
  try { renderAlertSettings(await api('/alerts/settings')); } catch (err) { toast(err.message, true); }
}
function renderAlertSettings(s) {
  alertSettings = s;
  $('#al-kinds').innerHTML = Object.entries(s.all_kinds).map(([k, label]) =>
    `<label><input type="checkbox" name="al-kind" value="${esc(k)}"${s.kinds.includes(k) ? ' checked' : ''}><span>${esc(label)}</span></label>`).join('');
  $('#al-missed').value = s.missed_scans;
  $('#al-webhook').value = s.webhook_url || '';
  $('#al-test').disabled = !s.webhook_url;
  const parts = [];
  if (!s.kinds.length) parts.push('<span class="failed">Every alert is switched off: scans won\'t raise any.</span>');
  if (s.webhook_url && s.webhook_last_at) {
    parts.push(s.webhook_last_error
      ? `<span class="failed">Last webhook delivery failed ${esc(relTime(s.webhook_last_at))}: ${esc(s.webhook_last_error)}</span>`
      : `Last webhook delivery: ${esc(relTime(s.webhook_last_at))}, delivered`);
  } else if (s.webhook_url) {
    parts.push('New alerts are sent to the webhook after each scan. Nothing has been sent yet.');
  } else {
    parts.push('Add a webhook to get new alerts in Slack, Mattermost, Discord or Google Chat. Without one, they\'re shown here only.');
  }
  $('#al-status').innerHTML = parts.join(' · ');
}
$('#al-webhook').addEventListener('input', () => { $('#al-test').disabled = !alertSettings?.webhook_url || $('#al-webhook').value.trim() !== alertSettings.webhook_url; });
$('#al-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const missed = Number($('#al-missed').value);
  if (!Number.isInteger(missed) || missed < 1 || missed > 10) return toast('Choose between 1 and 10 missed scans', true);
  const url = $('#al-webhook').value.trim();
  if (url && !/^https?:\/\/[^\s/]+/i.test(url)) return toast('The webhook must start with http:// or https://', true);
  const body = { kinds: $$('[name="al-kind"]:checked').map((c) => c.value), missed_scans: missed, webhook_url: url || null };
  return withLoading($('#al-save'), 'Saving…', async () => {
    try {
      renderAlertSettings(await api('/alerts/settings', { method: 'PUT', body }));
      toast('Alert settings saved');
    } catch (err) { toast(err.message, true); }
  });
});
$('#al-test').addEventListener('click', (e) => withLoading(e.currentTarget, 'Sending…', async () => {
  try {
    await api('/alerts/settings/test', { method: 'POST' });
    toast('Test message delivered to the webhook');
  } catch (err) { toast(err.message, true); }
  await loadAlertSettings();
}));

// ------------------------------------------------------------------ global search
// Ctrl+K (Cmd+K), "/" or the sidebar button. Pages are matched here; hosts,
// blocks, services and addresses come from /api/search.
const searchDlg = $('#search-dlg');
const searchInput = $('#search-input');
const SEARCH_PAGES = [
  ['dashboard', 'Dashboard', 'dashboard', 'overview charts'],
  ['alerts', 'Alerts', 'bell', 'changes new devices down'],
  ['blocks', 'IP blocks', 'grid', 'subnets free used schedule scan'],
  ['inventory', 'Inventory', 'server', 'hosts import export csv mac'],
  ['scan', 'Network scan', 'scan', 'discover ping ports', canWrite],
  ['topology', 'Topology', 'network', 'graph diagram dependencies'],
  ['services', 'Service types', 'tag', 'ports categories'],
  ['users', 'Users', 'users', 'accounts roles passwords', isAdmin],
  ['activity', 'Activity', 'history', 'audit log', isAdmin],
  ['backup', 'Backup & export', 'archive', 'restore database schedule', isAdmin],
];
const SEARCH_STATE = { ...Object.fromEntries(Object.entries(IP_STATES).map(([k, v]) => [k, v.label])),
  network: 'Network address', broadcast: 'Broadcast address' };
let searchItems = [];
let searchActive = 0;
let searchRequest = 0;
let paletteTimer;

function openSearch() {
  if (!ME || searchDlg.open) return;
  searchDlg.showModal();
  searchInput.select();
  runSearch();
}
// Highlight the typed text inside an already-escaped label.
function hl(text, q) {
  const t = esc(text ?? '');
  if (!q) return t;
  const i = String(text ?? '').toLowerCase().indexOf(q.toLowerCase());
  if (i < 0) return t;
  const raw = String(text);
  return `${esc(raw.slice(0, i))}<mark>${esc(raw.slice(i, i + q.length))}</mark>${esc(raw.slice(i + q.length))}`;
}

function renderSearch(groups, q) {
  searchItems = [];
  let html = '';
  for (const [label, items] of groups) {
    if (!items.length) continue;
    html += `<div class="palette-group" role="presentation">${esc(label)}</div>`;
    for (const it of items) {
      const i = searchItems.push(it) - 1;
      html += `<div class="palette-item" role="option" id="sr-${i}" data-sr="${i}" aria-selected="false">${icon(it.icon)}
        <div class="pi-main"><div class="pi-title">${it.title}</div>${it.sub ? `<div class="pi-sub">${it.sub}</div>` : ''}</div>
        ${it.side ? `<span class="pi-side">${it.side}</span>` : ''}</div>`;
    }
  }
  $('#search-results').innerHTML = html || `<div class="palette-empty">${q ? `Nothing matches <b>${esc(q)}</b>.` : 'Type to search.'}</div>`;
  setSearchActive(0);
}
function setSearchActive(i) {
  if (!searchItems.length) { searchInput.removeAttribute('aria-activedescendant'); return; }
  searchActive = (i + searchItems.length) % searchItems.length;
  $$('#search-results [data-sr]').forEach((el) => el.setAttribute('aria-selected', String(Number(el.dataset.sr) === searchActive)));
  const el = $(`#sr-${searchActive}`);
  searchInput.setAttribute('aria-activedescendant', el.id);
  el.scrollIntoView({ block: 'nearest' });
}
function pickSearch(i = searchActive) {
  const it = searchItems[i];
  if (!it) return;
  searchDlg.close();
  it.run();
}
const goTo = (hash) => { if (location.hash === hash) showTab(hash.slice(1)); else location.hash = hash; };

function pageMatches(q) {
  const t = q.toLowerCase();
  return SEARCH_PAGES.filter(([, label, , words, allowed]) => (!allowed || allowed())
    && (!t || label.toLowerCase().includes(t) || words.includes(t)))
    .map(([tab, label, ic]) => ({ icon: ic, title: hl(label, q), side: 'Page', run: () => goTo(`#${tab}`) }));
}

async function runSearch() {
  const q = searchInput.value.trim();
  const request = ++searchRequest;
  if (!q) return renderSearch([['Go to', pageMatches('')]], '');
  let r;
  try { r = await api(`/search?q=${encodeURIComponent(q)}`); } catch (err) {
    if (request === searchRequest) $('#search-results').innerHTML = `<div class="palette-empty">${esc(err.message)}</div>`;
    return;
  }
  if (request !== searchRequest) return; // a newer keystroke already won
  const groups = [];
  if (r.address) {
    const a = r.address;
    const where = a.block ? `in ${esc(a.block.name)} (${esc(a.block.cidr)})` : 'not in any IP block';
    const who = a.host ? ` · ${esc(a.host.hostname || 'in the inventory')}` : a.scan_hostname ? ` · ${esc(a.scan_hostname)}` : '';
    groups.push(['Address', [{
      icon: a.host ? 'server' : 'globe', title: `<span class="mono">${esc(a.ip)}</span>`,
      sub: !a.block && !a.host ? 'Not in the inventory or any IP block' : `${esc(SEARCH_STATE[a.state] || a.state)} ${where}${who}`,
      side: a.host ? 'Open host' : a.block ? 'Open block' : '',
      run: () => (a.host ? openHost(a.host.id) : a.block ? goTo(`#blocks/${a.block.id}`) : null),
    }]]);
  }
  const hosts = r.hosts.filter((h) => !(r.address?.host && r.address.host.id === h.id));
  const MATCHED = { mac: 'MAC', owner: 'Owner', role: 'Role', environment: 'Env', os: 'OS', description: 'Description' };
  const hostItems = hosts.map((h) => ({
    icon: 'server',
    title: `<span class="mono">${hl(h.ip, q)}</span>${h.hostname ? ` <span class="muted">·</span> ${hl(h.hostname, q)}` : ''}`,
    sub: [h.matched === 'mac' ? `MAC <span class="mono">${esc(h.mac)}</span>` : h.mac && `<span class="mono">${esc(h.mac)}</span>`,
      h.owner && (h.matched === 'owner' ? `Owner ${hl(h.owner, q)}` : esc(h.owner)),
      h.role && hl(h.role, q), h.environment && hl(h.environment, q),
      h.matched === 'os' || h.matched === 'description' ? `matched in ${MATCHED[h.matched]}` : ''].filter(Boolean).join(' · '),
    side: h.status !== 'active' ? esc(h.status) : '',
    run: () => openHost(h.id),
  }));
  if (r.more_hosts) {
    hostItems.push({ icon: 'search', title: `See every host matching “${esc(q)}”`, side: 'Inventory',
      run: () => { $('#inv-search').value = q; inventoryOffset = 0; goTo('#inventory'); } });
  }
  groups.push(['Hosts', hostItems]);
  groups.push(['IP blocks', r.blocks.map((b) => ({
    icon: 'grid', title: `${hl(b.name, q)} <span class="mono muted">${hl(b.cidr, q)}</span>`,
    sub: [b.vlan && `VLAN ${b.vlan}`, b.description && hl(b.description.slice(0, 120), q)].filter(Boolean).join(' · '),
    run: () => goTo(`#blocks/${b.id}`),
  }))]);
  const svc = r.services.map((s) => ({
    icon: 'layers', title: `<span class="mono">${s.port}/${esc(s.protocol)}</span> ${hl(s.service, q)} <span class="muted">on</span> <span class="mono">${esc(s.ip)}</span>${s.hostname ? ` ${esc(s.hostname)}` : ''}`,
    sub: esc(s.category), run: () => openHost(s.host_id, 'ports'),
  }));
  if (r.services_total > r.services.length) {
    svc.push({ icon: 'search', title: `${r.services_total - r.services.length} more open ports match: type more to narrow down`, run: () => searchInput.focus() });
  }
  groups.push(['Open ports', svc]);
  groups.push(['Go to', pageMatches(q)]);
  renderSearch(groups, q);
}

$('#search-open').addEventListener('click', openSearch);
searchInput.addEventListener('input', () => { clearTimeout(paletteTimer); paletteTimer = setTimeout(runSearch, 150); });
searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); searchDlg.close(); }   // the browser would only clear the text
  else if (e.key === 'ArrowDown') { e.preventDefault(); setSearchActive(searchActive + 1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); setSearchActive(searchActive - 1); }
  else if (e.key === 'Enter') {
    e.preventDefault();
    clearTimeout(paletteTimer);
    if (searchItems.length) pickSearch();
  }
});
$('#search-results').addEventListener('click', (e) => { const el = e.target.closest('[data-sr]'); if (el) pickSearch(Number(el.dataset.sr)); });
$('#search-results').addEventListener('mousemove', (e) => {
  const el = e.target.closest('[data-sr]');
  if (el && Number(el.dataset.sr) !== searchActive) setSearchActive(Number(el.dataset.sr));
});
searchDlg.addEventListener('click', (e) => { if (e.target === searchDlg) searchDlg.close(); });
document.addEventListener('keydown', (e) => {
  const typing = e.target.closest('input, textarea, select, [contenteditable]');
  if ((e.key.toLowerCase() === 'k' && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey)
      || (e.key === '/' && !typing && !e.ctrlKey && !e.metaKey && !e.altKey)) {
    if ($('dialog[open]') && !searchDlg.open) return;   // don't stack on another dialog
    e.preventDefault();
    if (searchDlg.open) searchInput.select(); else openSearch();
  }
});
if (/Mac|iPhone|iPad/.test(navigator.platform)) {
  $('#search-open .search-kbd').textContent = '⌘K';
  $('#search-open').setAttribute('aria-keyshortcuts', 'Meta+K');
}

// ------------------------------------------------------------------ saved filters
// Named searches per page, kept on the server for each user. Defaults (the
// alerts page showing Open) aren't stored, so "no filter" stays empty.
const SF_PAGES = {
  inventory: {
    fields: { q: '#inv-search', subnet_id: '#inv-block', category: '#inv-category' },
    labels: { q: 'Search', subnet_id: 'Block', category: 'Type' },
    reload: () => reloadInventory(),
  },
  alerts: {
    fields: { q: '#al-search', state: '#al-state', kind: '#al-kind' },
    labels: { q: 'Search', state: 'Status', kind: 'Change' },
    defaults: { state: 'open' },
    reload: () => reloadAlerts(),
  },
  activity: {
    fields: { q: '#act-search', category: '#act-category', outcome: '#act-outcome', since: '#act-since', until: '#act-until' },
    labels: { q: 'Search', category: 'Type', outcome: 'Result', since: 'From', until: 'To' },
    reload: () => reloadActivity(),
  },
};
const sfCache = {};
let sfOpen = null;

function sfCurrent(page) {
  const cfg = SF_PAGES[page];
  const out = {};
  for (const [k, sel] of Object.entries(cfg.fields)) {
    const v = $(sel).value.trim();
    if (v && v !== (cfg.defaults || {})[k]) out[k] = v;
  }
  return out;
}
const sfSame = (a, b) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
function sfDescribe(page, params) {
  const cfg = SF_PAGES[page];
  return Object.entries(params).map(([k, v]) => {
    const el = $(cfg.fields[k]);
    const shown = el?.tagName === 'SELECT' ? ([...el.options].find((o) => o.value === v)?.text || v) : k === 'q' ? `“${v}”` : v;
    return `${cfg.labels[k] || k}: ${shown}`;
  }).join(' · ');
}
function sfApply(page, f) {
  const cfg = SF_PAGES[page];
  const missing = [];
  for (const [k, sel] of Object.entries(cfg.fields)) {
    const el = $(sel);
    const want = f.params[k] ?? (cfg.defaults || {})[k] ?? '';
    el.value = want;
    if (el.tagName === 'SELECT' && el.value !== want) { el.value = (cfg.defaults || {})[k] ?? ''; missing.push(cfg.labels[k].toLowerCase()); }
  }
  cfg.reload();
  syncSfButton(page);
  if (missing.length) toast(`“${f.name}”: the ${missing.join(' and ')} it uses no longer exists, so that part was skipped`, true);
}
function syncSfButton(page) {
  const btn = $(`[data-sf="${page}"] .sf-btn`);
  const cur = sfCurrent(page);
  const hit = Object.keys(cur).length && (sfCache[page] || []).find((f) => sfSame(f.params, cur));
  btn.classList.toggle('is-applied', Boolean(hit));
  btn.querySelector('.sf-label').textContent = hit ? hit.name : 'Saved filters';
  btn.title = hit ? `Saved filter: ${hit.name}` : '';
}
async function sfLoad(page) {
  try { sfCache[page] = await api(`/saved-filters?page=${page}`); } catch (err) { sfCache[page] = []; toast(err.message, true); }
  syncSfButton(page);
  return sfCache[page];
}

function sfItem(page, f, cur) {
  const applied = sfSame(f.params, cur);
  return `<div class="sf-item">
    <button type="button" class="sf-apply" data-sf-apply="${f.id}"${applied ? ' aria-current="true"' : ''}>
      <span class="sf-name">${applied ? icon('check') : ''}<span>${esc(f.name)}</span>${f.shared && f.mine ? '<span class="chip">Shared</span>' : ''}</span>
      <span class="sf-desc">${esc(f.mine ? sfDescribe(page, f.params) : `by ${f.owner} · ${sfDescribe(page, f.params)}`)}</span>
    </button>
    ${f.can_edit ? `<button type="button" class="btn btn-ghost btn-sm btn-icon tip" data-sf-delete="${f.id}" data-tip="Delete" aria-label="${esc(`Delete saved filter ${f.name}`)}">${icon('trash')}</button>` : ''}
  </div>`;
}
async function sfToggle(page) {
  const root = $(`[data-sf="${page}"]`);
  const menu = root.querySelector('.sf-menu');
  if (!menu.hidden) return sfClose();
  sfClose();
  sfOpen = page;
  const btn = root.querySelector('.sf-btn');
  btn.setAttribute('aria-expanded', 'true');
  // Placed against the window: the table card clips anything that overflows it.
  const r = btn.getBoundingClientRect();
  const width = Math.min(320, window.innerWidth - 16);
  menu.style.left = `${Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8))}px`;
  menu.style.top = `${r.bottom + 6}px`;
  menu.style.width = `${width}px`;
  menu.style.maxHeight = `${Math.max(160, window.innerHeight - r.bottom - 20)}px`;
  menu.hidden = false;
  menu.innerHTML = '<div class="sf-empty">Loading…</div>';
  const list = await sfLoad(page);
  if (sfOpen !== page) return;
  const cur = sfCurrent(page);
  const mine = list.filter((f) => f.mine);
  const shared = list.filter((f) => !f.mine);
  const canSave = Object.keys(cur).length > 0;
  menu.innerHTML = `
    <div class="sf-group">My filters</div>
    ${mine.length ? mine.map((f) => sfItem(page, f, cur)).join('') : '<div class="sf-empty">None yet. Set a search or filters, then save them here.</div>'}
    ${shared.length ? `<div class="sf-group">Shared by others</div>${shared.map((f) => sfItem(page, f, cur)).join('')}` : ''}
    <div class="sf-sep"></div>
    <button type="button" class="sf-action" data-sf-save ${canSave ? '' : 'disabled title="Set a search or filter first"'}>${icon('plus')}<span>Save current filter…</span></button>
    ${canSave ? `<button type="button" class="sf-action" data-sf-reset>${icon('x')}<span>Clear filters</span></button>` : ''}`;
  menu.querySelector('button:not(:disabled)')?.focus();
}
function sfClose() {
  if (!sfOpen) return;
  const root = $(`[data-sf="${sfOpen}"]`);
  root.querySelector('.sf-menu').hidden = true;
  root.querySelector('.sf-btn').setAttribute('aria-expanded', 'false');
  sfOpen = null;
}

// Save dialog
const sfDlg = $('#sf-dlg');
let sfSaving = null;
function sfOpenSave(page) {
  const params = sfCurrent(page);
  sfSaving = { page, params };
  $('#sf-sub').textContent = sfDescribe(page, params);
  $('#sf-name').value = '';
  $('#sf-shared').checked = false;
  $('#sf-share-wrap').hidden = !canWrite();
  $('#sf-error').classList.add('hidden');
  sfDlg.showModal();
  $('#sf-name').focus();
}
$('#sf-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = $('#sf-name').value.trim();
  const fail = (msg) => { $('#sf-error').textContent = msg; $('#sf-error').classList.remove('hidden'); $('#sf-name').focus(); };
  if (!name) return fail('Give the filter a name.');
  const { page, params } = sfSaving;
  const shared = canWrite() && $('#sf-shared').checked;
  return withLoading($('#sf-save'), 'Saving…', async () => {
    const existing = (sfCache[page] || []).find((f) => f.mine && f.name.toLowerCase() === name.toLowerCase());
    try {
      if (existing) {
        sfDlg.close();
        if (!(await confirmDialog({ title: `Replace “${existing.name}”?`, icon: 'alert', confirmLabel: 'Replace',
          body: `<p>You already have a filter with this name. It will show <b>${esc(sfDescribe(page, params))}</b> instead.</p>` }))) return;
        await api(`/saved-filters/${existing.id}`, { method: 'PUT', body: { params, shared } });
      } else {
        await api('/saved-filters', { method: 'POST', body: { page, name, params, shared } });
        sfDlg.close();
      }
      toast(`Saved filter “${name}”${shared ? ', shared with everyone' : ''}`);
      sfLoad(page);
    } catch (err) {
      if (!sfDlg.open) toast(err.message, true); else fail(err.message);
    }
  });
});
['#sf-close', '#sf-cancel'].forEach((id) => $(id).addEventListener('click', () => sfDlg.close()));
$('#sf-name').addEventListener('input', () => $('#sf-error').classList.add('hidden'));

document.addEventListener('click', async (e) => {
  const root = e.target.closest('[data-sf]');
  if (!root) { if (sfOpen && !e.target.closest('dialog')) sfClose(); return; }
  const page = root.dataset.sf;
  if (e.target.closest('.sf-btn')) return sfToggle(page);
  const apply = e.target.closest('[data-sf-apply]');
  if (apply) {
    const f = sfCache[page].find((x) => x.id === Number(apply.dataset.sfApply));
    sfClose();
    return sfApply(page, f);
  }
  if (e.target.closest('[data-sf-save]')) { sfClose(); return sfOpenSave(page); }
  if (e.target.closest('[data-sf-reset]')) { sfClose(); return sfApply(page, { name: '', params: {} }); }
  const del = e.target.closest('[data-sf-delete]');
  if (del) {
    const f = sfCache[page].find((x) => x.id === Number(del.dataset.sfDelete));
    sfClose();
    if (!(await confirmDialog({ title: `Delete “${f.name}”?`,
      body: `<p>${f.mine ? (f.shared ? 'It is shared, so it disappears for everyone.' : 'Only the saved filter is deleted, not any data.') : `It was saved and shared by <b>${esc(f.owner)}</b>; it disappears for everyone.`}</p>` }))) return;
    try { await api(`/saved-filters/${f.id}`, { method: 'DELETE' }); toast(`Deleted “${f.name}”`); } catch (err) { toast(err.message, true); }
    sfLoad(page);
  }
});
window.addEventListener('resize', sfClose);
document.addEventListener('scroll', (e) => { if (sfOpen && !e.target.closest?.('.sf-menu')) sfClose(); }, true);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && sfOpen) { const page = sfOpen; sfClose(); $(`[data-sf="${page}"] .sf-btn`).focus(); }
});
// Keep the button label in step when the filters are changed by hand.
Object.entries(SF_PAGES).forEach(([page, cfg]) => Object.values(cfg.fields).forEach((sel) =>
  ['input', 'change'].forEach((t) => $(sel).addEventListener(t, () => { if (sfCache[page]) syncSfButton(page); }))));

// ------------------------------------------------------------------ menu
// Collapses the sidebar to icons; kept per browser. theme-init.js applies it
// before the first paint. Ctrl+B (Cmd+B on a Mac) toggles it too.
const sidebarToggle = $('#sidebar-toggle');
const isCollapsed = () => document.documentElement.dataset.sidebar === 'collapsed';
function syncSidebar() {
  const collapsed = isCollapsed();
  const label = collapsed ? 'Expand menu' : 'Collapse menu';
  sidebarToggle.setAttribute('aria-expanded', String(!collapsed));
  sidebarToggle.setAttribute('aria-label', label);
  sidebarToggle.title = `${label} (Ctrl+B)`;
  sidebarToggle.querySelector('use').setAttribute('href', collapsed ? '#i-panel-open' : '#i-panel-close');
  // With the labels hidden, show each item's name on hover.
  $$('.sidebar .nav-item').forEach((item) => {
    const text = item.querySelector('span:not(.nav-count)');
    if (collapsed && text) item.title = text.textContent;
    else item.removeAttribute('title');
  });
}
function toggleSidebar() {
  const collapsed = !isCollapsed();
  if (collapsed) document.documentElement.dataset.sidebar = 'collapsed';
  else delete document.documentElement.dataset.sidebar;
  try { localStorage.setItem('ipsphere-sidebar', collapsed ? 'collapsed' : 'expanded'); } catch { /* not saved: applies to this visit */ }
  syncSidebar();
  // Diagrams size themselves on window resize; the content area just changed width.
  setTimeout(() => window.dispatchEvent(new Event('resize')), 220);
}
sidebarToggle.addEventListener('click', toggleSidebar);
document.addEventListener('keydown', (e) => {
  if (e.key.toLowerCase() !== 'b' || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
  if (e.target.closest('input, textarea, select, [contenteditable]')) return;  // leave text editing alone
  e.preventDefault();
  toggleSidebar();
});
syncSidebar();

// ------------------------------------------------------------------ theme
// Dark by default; the choice is kept per browser. theme-init.js applies it
// before the first paint, this keeps the switch and colours in step.
function syncThemeToggle() {
  const light = isLight();
  $$('[data-theme-toggle]').forEach((btn) => {  // sidebar and sign-in page
    btn.setAttribute('aria-pressed', String(light));
    btn.querySelector('use').setAttribute('href', light ? '#i-moon' : '#i-sun');
    btn.querySelector('span').textContent = light ? 'Dark theme' : 'Light theme';
  });
}
$$('[data-theme-toggle]').forEach((btn) => btn.addEventListener('click', () => {
  const light = !isLight();
  if (light) document.documentElement.dataset.theme = 'light';
  else delete document.documentElement.dataset.theme;
  try { localStorage.setItem('ipsphere-theme', light ? 'light' : 'dark'); } catch { /* not saved: applies to this visit */ }
  syncThemeToggle();
  // Colours set from JavaScript (stat tiles, chart labels, diagrams) need a redraw.
  if (ME) showTab(location.hash.slice(1));
  graphInputs.forEach(([data, hierarchical], container) => { if (container.isConnected && networks.has(container)) makeNetwork(container, data, hierarchical); });
}));
syncThemeToggle();

// ------------------------------------------------------------------ service types
let serviceTypes = [];
let editingType = null;
let typeSnapshot = '';
const stDlg = $('#st-dlg');
const stForm = $('#st-form');
const MAX_TYPE_PORTS_SHOWN = 12;

async function loadServiceTypes() {
  try { serviceTypes = await api('/service-types'); } catch (err) { return toast(err.message, true); }
  $('#nav-services').textContent = serviceTypes.length || '';
  const ports = serviceTypes.flatMap((t) => t.ports);
  const other = serviceTypes.find((t) => t.system);
  $('#st-stats').innerHTML = kpiTiles([
    { label: 'Service types', value: serviceTypes.length, icon: 'tag', color: '#60a5fa' },
    { label: 'Types in use', value: serviceTypes.filter((t) => t.hosts || t.dependencies).length, icon: 'check', color: '#22c55e' },
    { label: 'Ports listed', value: ports.length, icon: 'layers', color: '#a5b2c7' },
    { label: 'Scanned by default', value: ports.filter((p) => p.protocol === 'tcp').length, icon: 'scan', color: '#c084fc' },
    { label: 'Dependencies', value: serviceTypes.reduce((n, t) => n + t.dependencies, 0), icon: 'link', color: '#fb923c' },
    { label: 'Open ports in OTHER', value: other ? other.open_ports : 0, icon: 'alert', color: other?.open_ports ? '#f87171' : '#a5b2c7' },
  ]);
  renderServiceTypes();
}

const typeMatches = (t, q) => !q || [t.name, t.description || '', ...t.ports.flatMap((p) => [String(p.port), p.service])]
  .some((v) => v.toLowerCase().includes(q));

// The whole list is loaded at once (it is small), so paging happens here.
let typeOffset = 0;
const typePageSize = () => Number($('#st-page-size').value);

function renderServiceTypes() {
  const q = $('#st-search').value.trim().toLowerCase();
  const matches = serviceTypes.filter((t) => typeMatches(t, q));
  const size = typePageSize();
  // A delete or a narrower search can leave this page past the end.
  if (typeOffset >= matches.length) typeOffset = Math.max(0, Math.floor((matches.length - 1) / size) * size);
  const page = matches.slice(typeOffset, typeOffset + size);
  $('#st-count').textContent = q ? `${matches.length} of ${serviceTypes.length} types` : `${serviceTypes.length} types`;
  $('#st-body').innerHTML = page.length ? page.map(typeRow).join('')
    : emptyRow(6, 'search', 'No matching service types', 'Try another name, port number or service.');
  const last = typeOffset + page.length;
  $('#st-pager').hidden = !matches.length;
  $('#st-range').textContent = `${typeOffset + 1}–${last} of ${matches.length}`;
  $('#st-page').textContent = `Page ${Math.floor(typeOffset / size) + 1} of ${Math.ceil(matches.length / size)}`;
  $('#st-prev').disabled = typeOffset === 0;
  $('#st-next').disabled = last >= matches.length;
}
const firstTypePage = () => { typeOffset = 0; renderServiceTypes(); };
$('#st-search').addEventListener('input', firstTypePage);
$('#st-page-size').addEventListener('change', firstTypePage);
$('#st-prev').addEventListener('click', () => { typeOffset = Math.max(0, typeOffset - typePageSize()); renderServiceTypes(); });
$('#st-next').addEventListener('click', () => { typeOffset += typePageSize(); renderServiceTypes(); });

function typeRow(t) {
  const shown = t.ports.slice(0, MAX_TYPE_PORTS_SHOWN).map((p) => portBadge({ ...p, category: t.name })).join('');
  const more = t.ports.length > MAX_TYPE_PORTS_SHOWN
    ? `<span class="badge badge-more">+${t.ports.length - MAX_TYPE_PORTS_SHOWN}</span>` : '';
  const ports = t.ports.length ? `<div class="badge-list">${shown}${more}</div>`
    : `<span class="muted">${t.system ? 'Any port no other type claims' : 'No ports'}</span>`;
  const action = (attr, ic, tip, cls = 'btn-ghost') =>
    `<button class="btn ${cls} btn-sm btn-icon tip" data-${attr}="${esc(t.name)}" data-tip="${esc(tip)}" aria-label="${esc(`${tip}: ${t.name}`)}">${icon(ic)}</button>`;
  return `<tr data-st-row="${esc(t.name)}">
    <td><span class="st-name"><span class="st-dot" style="background:${paletteColor(t.color)}"></span>
      <span class="cell-strong">${esc(t.name)}</span>${t.system ? ' <span class="chip">Built-in</span>' : ''}</span></td>
    <td>${orDash(t.description)}</td>
    <td>${ports}</td>
    <td class="num ${t.hosts ? '' : 'zero'}">${t.hosts}</td>
    <td class="num ${t.dependencies ? '' : 'zero'}">${t.dependencies}</td>
    <td class="col-actions"><div class="row-actions">
      ${action('st-edit', 'pencil', 'Edit')}
      ${t.system ? '' : action('st-delete', 'trash', 'Delete', 'btn-danger-ghost')}
    </div></td></tr>`;
}

// ---- dialog
const stError = (msg) => { $('#st-error').textContent = msg || ''; $('#st-error').classList.toggle('hidden', !msg); };
$('#st-colors').innerHTML = Object.keys(PALETTE).map((k) =>
  `<label class="swatch tip" data-tip="${k}" data-swatch="${k}"><input type="radio" name="color" value="${k}" aria-label="${k}"></label>`).join('');
const paintSwatches = () => $$('#st-colors [data-swatch]').forEach((el) => { el.style.background = paletteColor(el.dataset.swatch); });

function portRow(p = { port: '', protocol: 'tcp', service: '' }) {
  const row = document.createElement('div');
  row.className = 'st-port';
  row.setAttribute('role', 'listitem');
  row.innerHTML = `
    <input type="number" min="1" max="65535" class="mono-input" placeholder="Port" aria-label="Port" data-k="port">
    <select aria-label="Protocol" data-k="protocol"><option value="tcp">TCP</option><option value="udp">UDP</option></select>
    <input maxlength="40" placeholder="Service name, e.g. Prometheus" aria-label="Service name" data-k="service">
    <button type="button" class="btn btn-ghost btn-sm btn-icon tip" data-tip="Remove" aria-label="Remove port">${icon('x')}</button>`;
  row.querySelector('[data-k=port]').value = p.port;
  row.querySelector('[data-k=protocol]').value = p.protocol;
  row.querySelector('[data-k=service]').value = p.service;
  row.querySelector('button').addEventListener('click', () => row.remove());
  return row;
}
const readPorts = () => $$('#st-ports .st-port').map((r) => ({
  port: r.querySelector('[data-k=port]').value.trim(),
  protocol: r.querySelector('[data-k=protocol]').value,
  service: r.querySelector('[data-k=service]').value.trim(),
})).filter((p) => p.port || p.service);
const typeState = () => JSON.stringify([stForm.elements.name.value.trim(), stForm.elements.description.value.trim(),
  stForm.elements.color.value, readPorts()]);

function openType(t = null) {
  editingType = t;
  stForm.reset();
  stError('');
  setFieldError(stForm.elements.name, $('#st-name-error'), '');
  paintSwatches();
  $('#st-title').textContent = t ? `Edit ${t.name}` : 'Add service type';
  $('#st-sub').textContent = t?.system ? 'Ports that no other type lists are filed here. It can’t be renamed or deleted.'
    : t ? `${plural(t.open_ports, 'open port')} on ${plural(t.hosts, 'host')} and ${plural(t.dependencies, 'dependency', 'dependencies')} use this type.` : '';
  stForm.elements.name.value = t?.name || '';
  stForm.elements.name.readOnly = !!t?.system;
  stForm.elements.description.value = t?.description || '';
  const used = new Set(serviceTypes.map((x) => x.color));
  stForm.elements.color.value = t?.color || Object.keys(PALETTE).find((k) => !used.has(k)) || 'cyan';
  $('#st-ports').replaceChildren(...(t?.ports || []).map(portRow));
  typeSnapshot = typeState();
  stDlg.showModal();
  (t ? stForm.elements.description : stForm.elements.name).focus();
}

const closeType = guardDialog(stDlg, {
  isDirty: () => typeState() !== typeSnapshot,
  describe: () => (editingType ? `<b>${esc(editingType.name)}</b>` : 'the new service type'),
  focus: () => stForm.elements.name,
  closeButtons: [$('#st-close'), $('#st-cancel')],
});

$('#st-add').addEventListener('click', () => openType());
$('#st-port-add').addEventListener('click', () => {
  const row = portRow();
  $('#st-ports').append(row);
  row.querySelector('input').focus();
});

stForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  stError('');
  const name = stForm.elements.name.value.trim().toUpperCase().replace(/ /g, '-');
  if (!setFieldError(stForm.elements.name, $('#st-name-error'),
    /^[A-Z0-9][A-Z0-9_-]{1,23}$/.test(name) ? '' : '2-24 letters, digits, dash or underscore')) return stForm.elements.name.focus();
  const ports = readPorts();
  const bad = ports.find((p) => !/^\d+$/.test(p.port) || +p.port < 1 || +p.port > 65535 || !p.service);
  if (bad) return stError(bad.service ? `Port “${bad.port}” must be a number from 1 to 65535.` : `Give port ${bad.port || '(blank)'} a service name.`);
  const keys = ports.map((p) => `${+p.port}/${p.protocol}`);
  const dup = keys.find((k, i) => keys.indexOf(k) !== i);
  if (dup) return stError(`Port ${dup} is listed twice.`);
  const body = {
    name, description: stForm.elements.description.value.trim(), color: stForm.elements.color.value,
    ports: ports.map((p) => ({ ...p, port: +p.port })),
  };
  await withLoading($('#st-save'), 'Saving…', async () => {
    try {
      const saved = await api(editingType ? `/service-types/${encodeURIComponent(editingType.name)}` : '/service-types',
        { method: editingType ? 'PUT' : 'POST', body });
      typeSnapshot = typeState();
      stDlg.close();
      toast(editingType ? `Saved ${saved.name}` : `Added ${saved.name}`);
      await loadMeta();
      loadServiceTypes();
    } catch (err) { stError(err.message); }
  });
});

document.addEventListener('click', async (e) => {
  // Like Inventory rows: clicking a row opens it (for people who can edit).
  const row = !e.target.closest('button, a, .badge') && e.target.closest('[data-st-row]');
  if (row && canWrite()) return openType(serviceTypes.find((t) => t.name === row.dataset.stRow));
  const edit = e.target.closest('[data-st-edit]');
  if (edit) return openType(serviceTypes.find((t) => t.name === edit.dataset.stEdit));
  const del = e.target.closest('[data-st-delete]');
  if (!del) return;
  const t = serviceTypes.find((x) => x.name === del.dataset.stDelete);
  const moved = [t.open_ports && plural(t.open_ports, 'recorded open port'), t.dependencies && plural(t.dependencies, 'dependency', 'dependencies')].filter(Boolean);
  const ok = await confirmDialog({
    title: `Delete ${t.name}?`,
    body: `${moved.length ? `<p>${moved.join(' and ')} labelled <b>${esc(t.name)}</b> will be labelled <b>OTHER</b> instead.</p>` : ''}
      ${t.ports.length ? `<p>Its ${plural(t.ports.length, 'port')} will no longer be checked by default scans.</p>` : ''}
      <p class="muted">You can add the type again, but you would need to re-enter its ports.</p>`,
    confirmLabel: 'Delete service type',
  });
  if (!ok) return;
  try {
    await api(`/service-types/${encodeURIComponent(t.name)}`, { method: 'DELETE' });
    toast(`Deleted ${t.name}`);
    await loadMeta();
    loadServiceTypes();
  } catch (err) { toast(err.message, true); }
});
