/* Physis PEB · CFD Projects: team dashboard (published with GitHub Pages)

   This page contains NO project data. After a team member connects with their GitHub access token, it
   reads data/site.json, data/projects/<id>.json and data/board.json (noticeboard) from the PRIVATE data
   repository named in config.js,
   through the GitHub REST API, and saves every change there as a normal commit made by that member.
   The token is kept only in the member's browser and is sent only to GitHub.

   View-only mode (colleagues of other departments): view-access.js holds a READ-ONLY fine-grained token of the
   data repository, encrypted with a password (AES-GCM, key from PBKDF2-SHA256). Entering the password decrypts it
   and opens the dashboard without any editing controls. Changes are impossible because GitHub itself refuses
   writes with that token; the page also refuses to send any request other than reads in this mode, except posting
   a question or a reply in "Questions and requests". Team members generate view-access.js from the "View-only
   access" dialog (footer), which refuses tokens that can change the data.

   Questions and requests (last row of the noticeboard): anyone who can open the dashboard, view-only visitors
   included, can ask a question, request data or a simulation, and reply. They are GitHub issues (and their comments)
   of the data repository, so they need the "Issues: Read and write" permission on the token (also on the view-only
   one: it lets viewers post questions, not change the data). Each one starts with a hidden marker
   <!-- cfd-question {...} --> holding who asked it (always required), its type and project; issues without it are
   not shown. Team members in edit mode mark them as done (issue closed) or remove them (closed as "not planned").

   Views (the part of the address after #):
     #/                         home: status overview, "needs attention", active work, one card per project,
                                noticeboard (CFDHub cluster / meetings / news, questions and requests)
     #/project/<id>             one project: progress, activity timeline, work items, recent updates
     #/project/<id>/<itemId>    same, opened on one work item

   Nothing can be changed while "Edit mode" (top right) is off: switching it on shows the buttons to log updates,
   post noticeboard notes, add, rename and delete.
   Notes keep their line breaks; lines starting with "- " become a list; `back-ticks` mark a path or command
   (click to copy); links become clickable.

   Steps: every update is a step with a "start" and an "end" date (end null = still running, shown as
   "present"). Logging a new step ends the previous running step of the same work item on the new start date.

   Status rules (same as the original Google Apps Script tracker):
   - a work item's status is the status of its latest update (by date; for the same date, the one later
     in the file wins), its progress is the latest update that has a number, its next action comes from
     the latest update. A work item without updates is "To do".
   - a project's status is the one chosen in its edit dialog ("status" in its file); on "Automatic" (no "status")
     it is derived from its work items.
   - "overall progress" of a project or subproject = average of its work items, where Completed and
     Extended count as 100% and a work item without a progress value counts as 0%. */
(function () {
  'use strict';

  const CONFIG = Object.assign({ dataRepository: '', branch: 'main', apiBase: 'https://api.github.com' }, window.CFD_CONFIG || {});
  const VIEW_ACCESS = validViewAccess(window.CFD_VIEW_ACCESS) ? window.CFD_VIEW_ACCESS : null;
  function validViewAccess(v) {
    return v !== null && typeof v === 'object' && v.version === 1 && Number.isInteger(v.iterations) && v.iterations >= 100000
      && ['salt', 'iv', 'data'].every((k) => typeof v[k] === 'string' && v[k].length > 0);
  }

  // Keep in sync with tools/validate_data.py in the data repository
  const ITEM_STATUSES = ['To do', 'In progress', 'On hold', 'Blocked', 'Completed', 'Extended'];
  // A project's own status, chosen in edit mode (optional: without it, projectStatus() works it out from the work items)
  const PROJECT_STATUSES = ['Not started', 'In progress', 'On hold', 'Blocked', 'Completed'];
  // Pink is the brand and action colour; every status has its own colour (defined in style.css).
  const STATUS_COLOR = {
    'To do': 'var(--todo)', 'In progress': 'var(--blue)', 'On hold': 'var(--amber)',
    'Blocked': 'var(--red)', 'Completed': 'var(--green)', 'Extended': 'var(--violet)'
  };
  const STATUS_CLASS = {
    'In progress': 'blue', 'On hold': 'amber', 'Blocked': 'red', 'Completed': 'green', 'Extended': 'violet'
  };
  const STACK_ORDER = ['Completed', 'Extended', 'In progress', 'On hold', 'Blocked', 'To do']; // segments of a progress bar
  const DONE = ['Completed', 'Extended'];
  const ACTIVE = ['To do', 'In progress', 'On hold'];
  const RECENT_SIZE = 6;
  const ATTENTION_SIZE = 6;      // "Needs attention" rows before "Show all"
  const STALE_DAYS = 21;         // an "In progress" work item without updates for this long needs attention
  const TOKEN_KEY = 'physis-cfd:token';
  const VIEW_KEY = 'physis-cfd:view';   // view-only session: { token, stamp } (stamp = which view-access.js it came from)
  const BY_KEY = 'physis-cfd:by';
  const EDIT_KEY = 'physis-cfd:edit';   // "1" = edit mode switched on
  const VIEW_ITERATIONS = 600000;       // PBKDF2 rounds for new view-access.js files
  const VIEW_MIN_PASSWORD = 10;
  const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
  const SITE_PATH = 'data/site.json';
  const BOARD_PATH = 'data/board.json';  // noticeboard; created by the first note
  const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
  const BASE_TITLE = 'CFD Projects · Physis PEB';
  const projectPath = (id) => `data/projects/${id}.json`;

  const state = {
    token: '', login: '', canEdit: false,
    viewer: false,            // signed in with the view-only password
    site: null,               // { data, sha } of data/site.json
    board: null,              // { data, sha } of data/board.json ({ notes: [] } while the file does not exist)
    notes: [], notesById: new Map(),
    questions: { ok: false, items: [], problem: '' }, // questions and requests; problem = why they cannot be shown
    boardPast: new Set(),     // noticeboard sections whose past notes (or done questions) are shown
    lastChange: null,         // Date of the latest commit that changed data/ (header "Last update")
    files: new Map(),         // project id -> { data, sha }
    loadProblems: [], problems: [],
    projects: [], items: [], updates: [],
    projectsById: new Map(), updatesByUid: new Map(),
    busy: false,
    route: { view: 'home', projectId: '', itemId: '' },
    expanded: new Set(),      // "<projectId>/<itemId>" of the work items whose details are open
    itemFilter: 'all',        // all | open | done
    recentAll: false,
    attentionAll: false,
    editMode: false           // team members: show the add / edit / delete buttons
  };
  const $ = (id) => document.getElementById(id);
  // Every change (logging an update, posting a note, adding, renaming, deleting) is possible only in edit mode.
  const canUseEditMode = () => state.canEdit && !state.viewer; // signed in with a token that can write
  const editing = () => canUseEditMode() && state.editMode;

  /* ---------- small helpers ---------- */
  const esc = (value) => String(value == null ? '' : value)
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const text = (v) => (typeof v === 'string' ? v.trim() : (v == null ? '' : String(v).trim()));
  const list = (v) => (Array.isArray(v) ? v : []);
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const statusKey = (status) => (ITEM_STATUSES.includes(status) ? status : 'To do');
  const badge = (status) => `<span class="badge ${STATUS_CLASS[status] || ''}">${esc(status)}</span>`;
  const projectBadge = (p) => `<span class="badge ${STATUS_CLASS[p.status] || ''}" title="${p.chosenStatus ? 'Project status chosen by the team' : 'Worked out from the work items'}">${esc(p.status)}</span>`;
  const clone = (v) => JSON.parse(JSON.stringify(v));

  function isValidDate(value) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (!m) return false;
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
  }
  // "2026-11-27" -> "27-11-2026" (string based, so no time-zone surprises)
  function formatDate(value) {
    if (!value) return '';
    const [y, m, d] = value.split('-');
    return `${d}-${m}-${y}`;
  }
  function todayIso() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  const dayNumber = (iso) => { const [y, m, d] = iso.split('-').map(Number); return Date.UTC(y, m - 1, d) / 86400000; };
  // Turn http(s) links of already escaped text into clickable anchors.
  function linkify(escaped) {
    return escaped.replace(/https?:\/\/(?:(?!&(?:lt|gt|quot|#39);)[^\s])+/g, (url) => {
      const trail = /[.,;:!?)\]]+$/.exec(url);
      const cut = trail ? trail[0] : '';
      const href = cut ? url.slice(0, -cut.length) : url;
      return `<a href="${href}" target="_blank" rel="noopener noreferrer">${href}</a>${cut}`;
    });
  }
  // `text between back-ticks` = a path, command or setting: shown as code, copied with a click.
  function richInline(line) {
    const parts = line.split('`');
    if (parts.length % 2 === 0) { const last = parts.pop(); parts[parts.length - 1] += '`' + last; } // unclosed back-tick: plain text
    return parts.map((part, i) => (i % 2 ? `<code class="copyable" title="Click to copy">${esc(part)}</code>` : linkify(esc(part)))).join('');
  }
  // Notes as written: line breaks kept, lines starting with "- " shown as a list, `code` and links.
  function rich(value) {
    let afterText = false;
    return String(value == null ? '' : value).split(/\r?\n/).map((line) => {
      const bullet = /^\s*[-*•]\s+(.*)$/.exec(line);
      if (bullet) { afterText = false; return `<span class="li">${richInline(bullet[1])}</span>`; }
      const html = (afterText ? '<br>' : '') + richInline(line);
      afterText = true;
      return html;
    }).join('');
  }
  // The same text on one line, without formatting marks (tooltips, card previews).
  const plain = (value) => String(value == null ? '' : value).replace(/`/g, '').replace(/^\s*[-*•]\s+/gm, '• ').replace(/\s*\n\s*/g, ' ').trim();
  function uniqueNames(values) {
    const seen = new Set();
    return values.flatMap((v) => String(v || '').split(/[;,]/)).map((v) => v.trim()).filter((v) => {
      const key = v.toLocaleLowerCase('en');
      if (!v || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  function describeJsonError(err, source) {
    let msg = err && err.message ? err.message : String(err);
    const m = /position (\d+)/.exec(msg);
    if (m && !/line \d+/.test(msg)) {
      const before = source.slice(0, Number(m[1]));
      msg += ` (line ${before.split('\n').length}, column ${Number(m[1]) - before.lastIndexOf('\n')})`;
    }
    return msg;
  }
  // "Moving Reference Frame (MRF)" -> "moving-reference-frame-mrf"
  function slugify(value) {
    const s = String(value || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/g, '');
    return s || 'item';
  }
  function uniqueId(base, taken) {
    const root = slugify(base);
    let id = root;
    for (let n = 2; taken.has(id); n += 1) id = `${root}-${n}`;
    return id;
  }

  const itemKey = (i) => `${i.project.id}/${i.id}`;
  const itemDomId = (i) => `item--${i.project.id}--${i.id}`;
  const subDomId = (s) => `sub--${s.project.id}--${s.id}`;
  const projectHref = (pid) => `#/project/${encodeURIComponent(pid)}`;
  const itemHref = (pid, iid) => `#/project/${encodeURIComponent(pid)}/${encodeURIComponent(iid)}`;
  const githubUrl = (path) => `https://github.com/${CONFIG.dataRepository}/blob/${encodeURIComponent(CONFIG.branch)}/${path}`;

  const ICON_EDIT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z"/></svg>';
  const ICON_DELETE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6m4-6v6M5 7l1 14h12l1-14M9 7V4h6v3"/></svg>';
  const ICON_PLUS = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
  const ICON_CALENDAR = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>';
  // Keep the ids in sync with tools/validate_data.py in the data repository
  const BOARD_SECTIONS = [
    { id: 'cluster', name: 'CFDHub cluster', noun: 'note', empty: 'How to use the cluster: queues, modules, paths, rules.',
      icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01M11 7.5h6M11 16.5h6"/></svg>' },
    { id: 'meetings', name: 'Meetings', noun: 'meeting', empty: 'Next meetings, reviews and deadlines.', icon: ICON_CALENDAR },
    { id: 'news', name: 'News', noun: 'news item', empty: 'Important news about our work.',
      icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 10v4a1 1 0 0 0 1 1h3l6 4V5L7 9H4a1 1 0 0 0-1 1Z"/><path d="M17 9a4 4 0 0 1 0 6M19.5 6.5a8 8 0 0 1 0 11"/></svg>' }
  ];
  // Questions and requests (GitHub issues of the data repository). Keep the ids: they are stored in the issues.
  const QUESTION_TYPES = [
    { id: 'question', name: 'Question', color: 'var(--blue)' },
    { id: 'results', name: 'Simulation results', color: 'var(--violet)' },
    { id: 'data', name: 'Data request', color: 'var(--amber)' },
    { id: 'simulation', name: 'Simulation request', color: 'var(--pink)' },
    { id: 'other', name: 'Other', color: 'var(--todo)' }
  ];
  const Q_MARK = 'cfd-question';   // hidden marker at the start of a question (issue body)
  const R_MARK = 'cfd-reply';      // and of a reply (issue comment) sent from the dashboard
  const ICON_QUESTION = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1.1-4.6A8 8 0 1 1 21 12Z"/><path d="M9.8 9.6a2.3 2.3 0 1 1 3.2 2.1c-.6.3-1 .8-1 1.5v.3M12 16h.01"/></svg>';

  /* ---------- errors ---------- */
  class ApiError extends Error { constructor(status, message) { super(message); this.status = status; } }
  class UserError extends Error {}

  function errorText(err) {
    if (err instanceof UserError) return err.message;
    if (err instanceof ApiError) {
      if (!err.status) return err.message;
      if (state.viewer && [401, 403, 404].includes(err.status)) return 'View-only access is not working any more (it may have expired or been switched off). Sign out and ask the CFD team.';
      if (err.status === 401) return 'GitHub did not accept your token (mistyped, expired or revoked). Sign out and connect again with a valid token.';
      if (err.status === 403 && /rate limit/i.test(err.message)) return 'GitHub limits how many requests can be made per hour. Wait a few minutes and try again.';
      if (err.status === 403) return `Your token is not allowed to do this. It needs access to ${CONFIG.dataRepository} with the "Contents: Read and write" permission.`;
      if (err.status === 404) return `GitHub could not find this in ${CONFIG.dataRepository}. Check that your token has access to that repository.`;
      if (err.status === 409) return 'Someone else changed the same file at the same moment. Please try again.';
      return `GitHub answered: ${err.message}`;
    }
    // not GitHub, not the data: an error of the page itself (e.g. a browser that mixed old and new files)
    return `The page ran into an unexpected error (${err && err.message ? err.message : String(err)}). Reload it with Ctrl+Shift+R; if it happens again, tell the CFD team.`;
  }

  /* ---------- GitHub API ---------- */
  const encodePath = (path) => path.split('/').map(encodeURIComponent).join('/');
  const repoUrl = () => '/repos/' + encodePath(CONFIG.dataRepository);

  function api(method, path, body) {
    // view-only mode never changes the data (GitHub would refuse it anyway: the view-only token cannot write contents);
    // the only thing it can send is a new question or a reply
    if (state.viewer && method !== 'GET' && !viewerMayPost(method, path)) return Promise.reject(new UserError('View-only mode: changes cannot be saved.'));
    return apiWith(state.token, method, path, body);
  }
  function viewerMayPost(method, path) {
    const base = repoUrl();
    return method === 'POST' && path.startsWith(base + '/') && /^\/issues(?:\/\d+\/comments)?$/.test(path.slice(base.length));
  }
  async function apiWith(token, method, path, body) {
    const headers = { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token };
    if (body) headers['Content-Type'] = 'application/json';
    let response;
    try {
      response = await fetch(CONFIG.apiBase.replace(/\/+$/, '') + path, {
        method, headers, cache: 'no-store', body: body ? JSON.stringify(body) : undefined
      });
    } catch (err) {
      throw new ApiError(0, 'Could not reach GitHub. Check your internet connection and try again.');
    }
    let data = null;
    try { data = await response.json(); } catch (err) { data = null; }
    if (!response.ok) throw new ApiError(response.status, (data && data.message) || `HTTP ${response.status}`);
    return data;
  }
  function decodeBase64(b64) {
    const binary = atob(String(b64).replace(/\s/g, ''));
    return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
  }
  function encodeBase64(value) {
    const bytes = new TextEncoder().encode(value);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  }
  async function readFile(path) {
    const d = await api('GET', `${repoUrl()}/contents/${encodePath(path)}?ref=${encodeURIComponent(CONFIG.branch)}`);
    if (!isObject(d) || d.type !== 'file' || d.encoding !== 'base64' || typeof d.content !== 'string') {
      throw new ApiError(0, `${path} could not be read through the GitHub API (is it larger than 1 MB?).`);
    }
    return { text: decodeBase64(d.content), sha: d.sha };
  }
  async function readJson(path) {
    const file = await readFile(path);
    try {
      return { data: JSON.parse(file.text), sha: file.sha };
    } catch (err) {
      throw new ApiError(0, `${path} is not valid JSON: ${describeJsonError(err, file.text)}`);
    }
  }
  async function writeJson(path, data, sha, message) {
    const body = { message, content: encodeBase64(JSON.stringify(data, null, 2) + '\n'), branch: CONFIG.branch };
    if (sha) body.sha = sha;
    await api('PUT', `${repoUrl()}/contents/${encodePath(path)}`, body);
  }
  async function deleteFile(path, sha, message) {
    await api('DELETE', `${repoUrl()}/contents/${encodePath(path)}`, { message, sha, branch: CONFIG.branch });
  }

  /* ---------- token ---------- */
  // A saved session is either a team member's own token (TOKEN_KEY) or a view-only one (VIEW_KEY).
  function readToken() {
    try {
      for (const [store, remember] of [[localStorage, true], [sessionStorage, false]]) {
        const saved = store.getItem(TOKEN_KEY);
        if (saved) return { token: saved, remember, viewer: false };
        const view = JSON.parse(store.getItem(VIEW_KEY) || 'null');
        if (isObject(view) && typeof view.token === 'string' && view.token) return { token: view.token, remember, viewer: true, stamp: view.stamp };
      }
    } catch (err) { /* storage unavailable or damaged */ }
    return { token: '', remember: false, viewer: false };
  }
  function storeToken(token, remember, viewer) {
    try {
      clearToken();
      const store = remember ? localStorage : sessionStorage;
      if (viewer) store.setItem(VIEW_KEY, JSON.stringify({ token, stamp: viewStamp() }));
      else store.setItem(TOKEN_KEY, token);
    } catch (err) { /* storage unavailable: the token lasts until the page is closed */ }
  }
  function clearToken() {
    try { [localStorage, sessionStorage].forEach((s) => { s.removeItem(TOKEN_KEY); s.removeItem(VIEW_KEY); }); } catch (err) { /* ignore */ }
  }

  /* ---------- view-only password ---------- */
  const canCrypt = () => Boolean(window.crypto && window.crypto.subtle && window.isSecureContext !== false);
  const toB64 = (bytes) => btoa(String.fromCharCode.apply(null, bytes));
  const fromB64 = (value) => Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
  // Identifies the current view-access.js, so a saved view-only session ends when the password is changed.
  const viewStamp = () => (VIEW_ACCESS ? VIEW_ACCESS.data.slice(-24) : '');

  async function viewKey(password, salt, iterations) {
    const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, material,
      { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  async function sealViewToken(token, password) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await viewKey(password, salt, VIEW_ITERATIONS);
    const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(token)));
    return { version: 1, kdf: 'PBKDF2-SHA256', cipher: 'AES-256-GCM', iterations: VIEW_ITERATIONS, salt: toB64(salt), iv: toB64(iv), data: toB64(data) };
  }
  // Returns the token, or '' when the password is wrong (AES-GCM refuses to decrypt with a wrong key).
  async function openViewToken(password) {
    try {
      const key = await viewKey(password, fromB64(VIEW_ACCESS.salt), VIEW_ACCESS.iterations);
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(VIEW_ACCESS.iv) }, key, fromB64(VIEW_ACCESS.data));
      return new TextDecoder().decode(plain);
    } catch (err) {
      return '';
    }
  }

  /* ---------- loading and data model ---------- */
  function problem(file, message) { state.problems.push({ file, message }); }

  function siteProjectIds(report) {
    const ids = [];
    const raw = state.site && state.site.data;
    if (!isObject(raw) || !Array.isArray(raw.projects)) {
      if (report) problem(SITE_PATH, '"projects" must be a list of project ids, e.g. ["project-a", "project-b"].');
      return ids;
    }
    raw.projects.forEach((id) => {
      if (typeof id !== 'string' || !SLUG.test(id)) { if (report) problem(SITE_PATH, `${JSON.stringify(id)} is not a valid project id.`); }
      else if (ids.includes(id)) { if (report) problem(SITE_PATH, `project "${id}" is listed twice.`); }
      else ids.push(id);
    });
    return ids;
  }

  async function loadAll() {
    const questionsRead = loadQuestions(); // never fails: a problem is shown inside the questions box
    const boardRead = readJson(BOARD_PATH).then((value) => ({ value }), (error) => ({ error }));
    const lastChangeRead = api('GET', `${repoUrl()}/commits?sha=${encodeURIComponent(CONFIG.branch)}&path=data&per_page=1`)
      .then((commits) => {
        const date = Array.isArray(commits) && commits[0] && commits[0].commit && commits[0].commit.committer && commits[0].commit.committer.date;
        return date && !Number.isNaN(Date.parse(date)) ? new Date(date) : null;
      }, () => null); // not available: the header falls back to the dates in the data
    const site = await readJson(SITE_PATH);
    state.site = site;
    const ids = siteProjectIds(false);
    const results = await Promise.allSettled(ids.map((id) => readJson(projectPath(id))));
    const board = await boardRead;
    const files = new Map();
    const loadProblems = [];
    results.forEach((result, index) => {
      const file = projectPath(ids[index]);
      if (result.status === 'fulfilled') { files.set(ids[index], result.value); return; }
      const err = result.reason;
      if (err instanceof ApiError && err.status === 404) loadProblems.push({ file, message: 'file not found in the data repository.' });
      else if (err instanceof ApiError && !err.status) loadProblems.push({ file, message: err.message.startsWith(file + ' ') ? err.message.slice(file.length + 1) : err.message });
      else throw err;
    });
    if (board.error) {
      const err = board.error;
      if (!(err instanceof ApiError) || err.status !== 404) {
        if (err instanceof ApiError && !err.status) loadProblems.push({ file: BOARD_PATH, message: err.message.startsWith(BOARD_PATH + ' ') ? err.message.slice(BOARD_PATH.length + 1) : err.message });
        else throw err;
      }
    }
    state.board = board.value || { data: { notes: [] }, sha: '' }; // no file yet: an empty noticeboard
    state.lastChange = await lastChangeRead;
    state.questions = await questionsRead;
    state.files = files;
    state.loadProblems = loadProblems;
    rebuild();
  }

  function rebuild() {
    state.problems = state.loadProblems.slice();
    state.projects = []; state.items = []; state.updates = [];
    state.projectsById = new Map(); state.updatesByUid = new Map();
    siteProjectIds(true).forEach((id, order) => {
      const file = state.files.get(id);
      if (!file) return;
      const project = normalizeProject(id, file.data, order);
      if (!project) return;
      state.projects.push(project);
      state.projectsById.set(id, project);
      state.items.push(...project.items);
      state.updates.push(...project.updates);
    });
    normalizeBoard();
  }

  function normalizeBoard() {
    state.notes = []; state.notesById = new Map();
    if (!state.board) return; // signed out
    const raw = state.board.data;
    if (!isObject(raw) || !Array.isArray(raw.notes)) { problem(BOARD_PATH, 'the file must look like { "notes": [ ... ] }.'); return; }
    raw.notes.forEach((n, index) => {
      const where = `note #${index + 1}`;
      if (!isObject(n)) { problem(BOARD_PATH, `${where} is not an object { ... } and was skipped.`); return; }
      const section = BOARD_SECTIONS.find((sec) => sec.id === n.section);
      if (!section) { problem(BOARD_PATH, `${where}: "section" ${JSON.stringify(n.section)} must be one of: ${BOARD_SECTIONS.map((sec) => sec.id).join(', ')}. The note was skipped.`); return; }
      let id = text(n.id);
      if (!id || state.notesById.has(id)) { problem(BOARD_PATH, `${where} needs a unique "id".`); id = `note-${index + 1}-${id || 'x'}`; }
      const date = text(n.date);
      if (date && !isValidDate(date)) problem(BOARD_PATH, `${where}: "date" ${JSON.stringify(n.date)} must look like "2026-11-27".`);
      const time = text(n.time);
      if (time && !TIME_RE.test(time)) problem(BOARD_PATH, `${where}: "time" ${JSON.stringify(n.time)} must look like "09:30".`);
      const note = {
        id, index, raw: n, section: section.id, title: text(n.title) || '(untitled note)', text: text(n.text),
        date: isValidDate(date) ? date : '', time: isValidDate(date) && TIME_RE.test(time) ? time : '',
        pinned: n.pinned === true, posted: isValidDate(text(n.posted)) ? text(n.posted) : '', by: text(n.by)
      };
      state.notes.push(note);
      state.notesById.set(id, note);
    });
  }

  /* ---------- questions and requests (GitHub issues) ---------- */
  // "2026-12-01T09:30:00Z" -> "2026-12-01" in the visitor's time zone
  function localDay(timestamp) {
    const d = new Date(timestamp);
    if (!timestamp || Number.isNaN(d.getTime())) return '';
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  // Hidden marker with the details of a question or reply. < and > are escaped so the text can never end the comment.
  const metaComment = (mark, meta) => `<!-- ${mark} ${JSON.stringify(meta).replace(/</g, '\\u003c').replace(/>/g, '\\u003e')} -->`;
  function readMeta(body, mark) {
    const m = new RegExp(`<!--\\s*${mark}\\s+([\\s\\S]*?)\\s*-->`).exec(String(body || ''));
    if (!m) return null;
    try { const meta = JSON.parse(m[1]); return isObject(meta) ? meta : null; } catch (err) { return null; }
  }
  // a name or title on one line of GitHub Markdown (the dashboard itself reads them from the marker)
  const mdLine = (value) => String(value).replace(/\s+/g, ' ').replace(/[\\`*_[\]<>#|~]/g, '\\$&');
  // The text written by the person: the body without the marker and the "From:" line shown on GitHub.
  const bodyText = (body) => String(body || '').replace(/\r\n?/g, '\n')
    .replace(/^\s*<!--\s*cfd-(?:question|reply)\s[\s\S]*?-->[ \t]*\n?/, '')
    .replace(/^> \*\*From:\*\*[^\n]*(?:\n|$)/, '').trim();
  function questionBody(f, type, project) {
    const meta = { by: f.by, type: type.id, project: project ? project.id : '', projectName: project ? project.name : '' };
    const line = [`**From:** ${mdLine(f.by)}`, `**Type:** ${type.name}`, project ? `**Project:** ${mdLine(project.name)}` : '', '_sent from the CFD dashboard_'];
    return `${metaComment(Q_MARK, meta)}\n> ${line.filter(Boolean).join(' · ')}\n\n${f.text || ''}`.trim() + '\n';
  }
  function replyBody(f, team) {
    return `${metaComment(R_MARK, { by: f.by, team })}\n> **From:** ${mdLine(f.by)}${team ? ' (CFD team)' : ''} · _sent from the CFD dashboard_\n\n${f.text}\n`;
  }

  function normalizeQuestion(issue) {
    if (!isObject(issue) || issue.pull_request || !Number.isInteger(issue.number)) return null;
    const meta = readMeta(issue.body, Q_MARK);
    if (!meta) return null; // an issue opened on GitHub, not a question from the dashboard
    if (issue.state === 'closed' && issue.state_reason === 'not_planned') return null; // removed
    return {
      number: issue.number, title: text(issue.title) || '(no subject)', text: bodyText(issue.body), by: text(meta.by) || 'Unknown',
      type: QUESTION_TYPES.find((t) => t.id === meta.type) || QUESTION_TYPES[QUESTION_TYPES.length - 1],
      projectId: text(meta.project), projectName: text(meta.projectName),
      createdAt: text(issue.created_at), created: localDay(issue.created_at),
      closed: issue.state === 'closed', closedAt: text(issue.closed_at), closedDay: localDay(issue.closed_at),
      url: /^https:\/\/github\.com\//.test(text(issue.html_url)) ? text(issue.html_url) : '',
      commentCount: Number(issue.comments) || 0, replies: []
    };
  }
  // A reply sent from the dashboard carries its author; a comment written on GitHub is a team member's.
  function normalizeReply(comment) {
    const meta = readMeta(comment.body, R_MARK);
    const login = text(comment.user && comment.user.login);
    return {
      id: comment.id, createdAt: text(comment.created_at), created: localDay(comment.created_at), text: bodyText(comment.body),
      by: meta ? text(meta.by) || 'Unknown' : (state.viewer ? 'CFD team' : login || 'CFD team'), // viewers never see GitHub accounts
      team: meta ? meta.team === true : true
    };
  }
  // GET a list, page after page (at most maxPages)
  async function readPages(path, perPage, maxPages) {
    const all = [];
    for (let page = 1; page <= maxPages; page += 1) {
      const batch = await api('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=${perPage}&page=${page}`);
      if (!Array.isArray(batch)) break;
      all.push(...batch);
      if (batch.length < perPage) break;
    }
    return all;
  }
  // Why the questions cannot be read (writing = false) or sent (writing = true).
  function questionProblem(err, writing) {
    if (!(err instanceof ApiError) || ![401, 403, 404, 410].includes(err.status) || /rate limit/i.test(err.message)) return errorText(err);
    if (err.status === 410) return 'Questions and requests are switched off: Issues are disabled in the data repository (on GitHub: Settings → General → Features → Issues).';
    if (err.status === 401) return errorText(err);
    if (state.viewer) {
      return writing
        ? 'View-only access cannot send questions yet. Please ask the CFD team to give the view-only token the "Issues: Read and write" permission.'
        : 'Questions and requests are not switched on for view-only access yet. Please ask the CFD team.';
    }
    return `Your GitHub token cannot ${writing ? 'send' : 'read'} questions: it needs the "Issues: Read and write" permission on ${CONFIG.dataRepository}. `
      + 'Add it on GitHub (Settings → Developer settings → Personal access tokens → your token → Edit), then reload the page.';
  }
  // runs a change to a question, with a clear message when the token is not allowed to make it
  async function questionCall(work) {
    try { return await work(); }
    catch (err) {
      if (err instanceof ApiError && [401, 403, 404, 410].includes(err.status) && !/rate limit/i.test(err.message)) throw new UserError(questionProblem(err, true));
      throw err;
    }
  }
  async function loadQuestions() {
    try {
      const base = `${repoUrl()}/issues`;
      const [open, closed] = await Promise.all([
        readPages(`${base}?state=open&sort=created&direction=desc`, 100, 3),
        readPages(`${base}?state=closed&sort=updated&direction=desc`, 50, 1) // the most recently done ones
      ]);
      const items = open.concat(closed).map(normalizeQuestion).filter(Boolean);
      const discussed = items.filter((q) => q.commentCount > 0);
      if (discussed.length) {
        // all replies in one go: the comments of the whole repository since the oldest question that has some
        const since = discussed.reduce((min, q) => (q.createdAt < min ? q.createdAt : min), discussed[0].createdAt);
        const comments = await readPages(`${repoUrl()}/issues/comments?sort=created&direction=asc&since=${encodeURIComponent(since)}`, 100, 5);
        const byNumber = new Map(items.map((q) => [q.number, q]));
        comments.forEach((c) => {
          const m = isObject(c) && /\/issues\/(\d+)$/.exec(text(c.issue_url));
          const q = m && byNumber.get(Number(m[1]));
          if (q) q.replies.push(normalizeReply(c));
        });
      }
      return { ok: true, items, problem: '' };
    } catch (err) {
      return { ok: false, items: [], problem: questionProblem(err, false) };
    }
  }

  function normalizeProject(fileId, raw, order) {
    const file = projectPath(fileId);
    if (!isObject(raw)) { problem(file, 'the file must contain one project object { ... }.'); return null; }
    if (raw.id !== fileId) problem(file, `"id" is ${JSON.stringify(raw.id)} but must be "${fileId}" (the file name).`);
    const project = {
      id: fileId, file, order, name: text(raw.name) || fileId, objective: text(raw.objective),
      lead: text(raw.lead), team: text(raw.team), subprojects: [], items: [], updates: [], itemsById: new Map(), subsById: new Map()
    };
    const chosen = text(raw.status);
    project.chosenStatus = PROJECT_STATUSES.find((s) => s.toLowerCase() === chosen.toLowerCase()) || '';
    if (chosen && !project.chosenStatus) problem(file, `"status" ${JSON.stringify(raw.status)} must be one of: ${PROJECT_STATUSES.join(', ')}, or be left out to work it out from the work items.`);
    const subIds = new Set();
    list(raw.subprojects).forEach((rawSub, si) => {
      if (!isObject(rawSub)) { problem(file, `subproject #${si + 1} is not an object { ... }.`); return; }
      let subId = text(rawSub.id);
      if (!subId || subIds.has(subId)) {
        problem(file, `subproject "${text(rawSub.name) || '#' + (si + 1)}" needs a unique "id".`);
        subId = `subproject-${si + 1}`;
      }
      subIds.add(subId);
      const sub = { id: subId, project, name: text(rawSub.name) || '(unnamed subproject)', objective: text(rawSub.objective), lead: text(rawSub.lead), items: [] };
      project.subsById.set(subId, sub);
      list(rawSub.workItems).forEach((rawItem, wi) => {
        if (!isObject(rawItem)) { problem(file, `work item #${wi + 1} of "${sub.name}" is not an object { ... }.`); return; }
        const title = text(rawItem.title) || '(untitled work item)';
        let id = text(rawItem.id);
        if (!id) { problem(file, `work item "${title}" has no "id", so updates cannot refer to it.`); id = `item-${si + 1}-${wi + 1}`; }
        else if (project.itemsById.has(id)) { problem(file, `work item id "${id}" is used twice; updates go to the first one.`); id = `${id}-duplicate-${si + 1}-${wi + 1}`; }
        const item = { id, project, sub, title, description: text(rawItem.description), assignedTo: text(rawItem.assignedTo), history: [] };
        project.itemsById.set(id, item);
        sub.items.push(item);
        project.items.push(item);
      });
      project.subprojects.push(sub);
    });
    if (raw.updates !== undefined && !Array.isArray(raw.updates)) problem(file, '"updates" must be a list [ ... ].');
    list(raw.updates).forEach((rawUpdate, ui) => {
      const where = `update #${ui + 1}`;
      if (!isObject(rawUpdate)) { problem(file, `${where} is not an object { ... } and was skipped.`); return; }
      const startRaw = rawUpdate.start !== undefined ? rawUpdate.start : rawUpdate.date; // "date" = old format
      const date = text(startRaw);
      if (!isValidDate(date)) { problem(file, `${where}: "start" ${JSON.stringify(startRaw)} must look like "2026-11-27". The update was skipped.`); return; }
      let end = null;
      if (rawUpdate.end !== undefined && rawUpdate.end !== null && rawUpdate.end !== '') {
        const e = text(rawUpdate.end);
        if (!isValidDate(e)) problem(file, `${where} (${date}): "end" ${JSON.stringify(rawUpdate.end)} must look like "2026-11-27", or be null while the step is still running.`);
        else if (e < date) problem(file, `${where} (${date}): "end" (${e}) is before "start".`);
        else end = e;
      }
      const item = project.itemsById.get(text(rawUpdate.workItem));
      if (!item) { problem(file, `${where} (${date}): "workItem" ${JSON.stringify(rawUpdate.workItem)} does not match any work item id in this file. The update was skipped.`); return; }
      let status = text(rawUpdate.status);
      const known = ITEM_STATUSES.find((s) => s.toLowerCase() === status.toLowerCase());
      if (known) status = known;
      else { problem(file, `${where} (${date}): unknown status ${JSON.stringify(rawUpdate.status)}. Use one of: ${ITEM_STATUSES.join(', ')}.`); status = status || 'To do'; }
      let progress = null;
      if (rawUpdate.progress !== undefined && rawUpdate.progress !== null && rawUpdate.progress !== '') {
        const n = typeof rawUpdate.progress === 'number' ? rawUpdate.progress : Number(String(rawUpdate.progress).replace('%', '').trim());
        if (Number.isFinite(n) && n >= 0 && n <= 100 && typeof rawUpdate.progress !== 'boolean') {
          progress = n;
          if (typeof rawUpdate.progress !== 'number') problem(file, `${where} (${date}): write "progress" as a plain number, e.g. 50 (not "50" or "50%").`);
        } else {
          problem(file, `${where} (${date}): "progress" ${JSON.stringify(rawUpdate.progress)} must be a number from 0 to 100 and was ignored.`);
        }
      }
      const update = {
        uid: `${fileId}/${ui}`, index: ui, raw: rawUpdate, date, start: date, end, item, project, status, progress, by: text(rawUpdate.by),
        summary: text(rawUpdate.summary), nextAction: text(rawUpdate.nextAction), notes: text(rawUpdate.notes)
      };
      if (!update.summary) problem(file, `${where} (${date}): "summary" is empty.`);
      item.history.push(update);
      project.updates.push(update);
      state.updatesByUid.set(update.uid, update);
    });
    project.items.forEach(deriveItem);
    project.autoStatus = projectStatus(project.items);
    project.status = project.chosenStatus || project.autoStatus;
    project.lastDate = project.updates.reduce((max, u) => (u.date > max ? u.date : max), '');
    return project;
  }

  const byDateAsc = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.index - b.index);
  const byDateDesc = (a, b) => (a.date > b.date ? -1 : a.date < b.date ? 1 : (a.project.order - b.project.order) || (b.index - a.index));

  function deriveItem(item) {
    const ordered = item.history.slice().sort(byDateAsc);
    item.status = 'To do';
    item.progress = null;
    item.nextAction = '';
    ordered.forEach((u) => {
      item.status = u.status || 'To do';
      if (u.progress !== null) item.progress = u.progress;
      item.nextAction = u.nextAction || '';
    });
    item.timeline = ordered.slice().reverse();
    item.start = ordered.length ? ordered[0].date : '';
    item.last = ordered.length ? ordered[ordered.length - 1].date : '';
    const lastStep = ordered[ordered.length - 1];
    item.end = DONE.includes(item.status) && lastStep ? (lastStep.end || lastStep.date) : ''; // finished on
    item.people = uniqueNames([item.assignedTo, ...ordered.map((u) => u.by)]).join(', ');
  }

  function projectStatus(items) {
    if (!items.length) return 'Not started';
    if (items.every((i) => DONE.includes(i.status))) return 'Completed';
    if (items.some((i) => i.status === 'Blocked')) return 'Blocked';
    if (items.some((i) => i.status === 'In progress')) return 'In progress';
    if (items.some((i) => i.status === 'On hold')) return 'On hold';
    return 'Not started';
  }

  // Progress used for bars and averages: done = 100%, no value = 0%.
  function itemPct(i) {
    if (DONE.includes(i.status)) return 100;
    return Number.isFinite(i.progress) ? Math.max(0, Math.min(100, i.progress)) : 0;
  }
  const hasPct = (i) => DONE.includes(i.status) || Number.isFinite(i.progress);
  const avgPct = (items) => (items.length ? Math.round(items.reduce((sum, i) => sum + itemPct(i), 0) / items.length) : null);
  function countStatuses(items) {
    const counts = Object.fromEntries(ITEM_STATUSES.map((s) => [s, 0]));
    items.forEach((i) => { counts[statusKey(i.status)] += 1; });
    return counts;
  }

  /* ---------- steps ---------- */
  const stepStart = (x) => text(x.start !== undefined ? x.start : x.date);
  const stepRange = (u) => `${formatDate(u.start)} – ${u.end ? formatDate(u.end) : 'present'}`;
  // A step ends when the next step of the same work item starts: give the previous running step that end date.
  function closePreviousStep(updates, itemId, start) {
    let prev = null;
    updates.forEach((x, idx) => {
      if (!isObject(x) || x.workItem !== itemId || !isValidDate(stepStart(x)) || stepStart(x) > start) return;
      if (!prev || stepStart(x) > stepStart(prev.x) || (stepStart(x) === stepStart(prev.x) && idx > prev.idx)) prev = { x, idx };
    });
    if (prev && (prev.x.end === undefined || prev.x.end === null || prev.x.end === '')) prev.x.end = start;
  }

  /* ---------- checks before saving (same rules as tools/validate_data.py) ---------- */
  function validateProjectData(fileId, d) {
    const errs = [];
    if (!isObject(d)) return ['the file must contain one project object'];
    if (d.id !== fileId) errs.push(`"id" must be "${fileId}"`);
    if (!text(d.name)) errs.push('the project needs a name');
    if (d.status !== undefined && !PROJECT_STATUSES.includes(d.status)) errs.push('the project status is unknown');
    if (!Array.isArray(d.subprojects)) errs.push('"subprojects" must be a list');
    if (!Array.isArray(d.updates)) errs.push('"updates" must be a list');
    const subIds = new Set();
    const itemIds = new Set();
    list(d.subprojects).forEach((s) => {
      if (!isObject(s)) { errs.push('a subproject is not an object'); return; }
      if (!SLUG.test(String(s.id))) errs.push(`subproject "${text(s.name)}" has an invalid id`);
      else if (subIds.has(s.id)) errs.push(`subproject id "${s.id}" is used twice`);
      else subIds.add(s.id);
      if (!text(s.name)) errs.push('a subproject has no name');
      if (!Array.isArray(s.workItems)) errs.push(`subproject "${text(s.name)}": "workItems" must be a list`);
      list(s.workItems).forEach((w) => {
        if (!isObject(w)) { errs.push('a work item is not an object'); return; }
        if (!SLUG.test(String(w.id))) errs.push(`work item "${text(w.title)}" has an invalid id`);
        else if (itemIds.has(w.id)) errs.push(`work item id "${w.id}" is used twice`);
        else itemIds.add(w.id);
        if (!text(w.title)) errs.push('a work item has no title');
      });
    });
    list(d.updates).forEach((u) => {
      if (!isObject(u)) { errs.push('an update is not an object'); return; }
      const start = stepStart(u);
      const where = `the update of ${start} "${text(u.summary).slice(0, 40)}"`;
      if (!isValidDate(start)) errs.push(`${where} has an invalid start date`);
      if (u.end !== undefined && u.end !== null && !(isValidDate(text(u.end)) && text(u.end) >= start)) errs.push(`${where} has an invalid end date`);
      if (!itemIds.has(u.workItem)) errs.push(`${where} refers to an unknown work item`);
      if (!ITEM_STATUSES.includes(u.status)) errs.push(`${where} has an unknown status`);
      if (!text(u.summary)) errs.push(`${where} has an empty summary`);
      if (u.progress !== undefined && u.progress !== null && !(typeof u.progress === 'number' && u.progress >= 0 && u.progress <= 100)) errs.push(`${where} has a progress outside 0–100`);
    });
    return errs;
  }
  function validateSiteData(d) {
    if (!isObject(d) || !Array.isArray(d.projects)) return ['"projects" must be a list'];
    const errs = [];
    const seen = new Set();
    d.projects.forEach((id) => {
      if (typeof id !== 'string' || !SLUG.test(id)) errs.push(`${JSON.stringify(id)} is not a valid project id`);
      else if (seen.has(id)) errs.push(`project "${id}" is listed twice`);
      seen.add(id);
    });
    return errs;
  }
  function validateBoardData(d) {
    if (!isObject(d) || !Array.isArray(d.notes)) return ['the file must look like { "notes": [ ... ] }'];
    const errs = [];
    const ids = new Set();
    d.notes.forEach((n) => {
      if (!isObject(n)) { errs.push('a note is not an object'); return; }
      const where = `the note "${text(n.title).slice(0, 40)}"`;
      if (!SLUG.test(String(n.id))) errs.push(`${where} has an invalid id`);
      else if (ids.has(n.id)) errs.push(`note id "${n.id}" is used twice`);
      else ids.add(n.id);
      if (!BOARD_SECTIONS.some((sec) => sec.id === n.section)) errs.push(`${where} has an unknown section`);
      if (!text(n.title)) errs.push('a note has no title');
      if (n.date !== undefined && n.date !== null && !isValidDate(n.date)) errs.push(`${where} has an invalid date`);
      if (n.time !== undefined && n.time !== null && !TIME_RE.test(String(n.time))) errs.push(`${where} has an invalid time`);
      if (n.pinned !== undefined && typeof n.pinned !== 'boolean') errs.push(`${where}: "pinned" must be true or false`);
    });
    return errs;
  }
  // errors present after the change and not before it (as a multiset, so unrelated old problems never block a save)
  function newErrors(before, after) {
    const counts = new Map();
    before.forEach((e) => counts.set(e, (counts.get(e) || 0) + 1));
    return after.filter((e) => {
      const n = counts.get(e) || 0;
      if (n > 0) { counts.set(e, n - 1); return false; }
      return true;
    });
  }
  // Same field order as the existing files, with "updates" always last.
  function canonProject(d) {
    if (!isObject(d)) return d;
    const out = { id: d.id, name: d.name };
    if (d.status !== undefined) out.status = d.status; // chosen project status (absent = automatic)
    Object.assign(out, { objective: d.objective === undefined ? '' : d.objective, lead: d.lead === undefined ? '' : d.lead, team: d.team === undefined ? '' : d.team });
    Object.keys(d).forEach((k) => { if (!['id', 'name', 'status', 'objective', 'lead', 'team', 'subprojects', 'updates'].includes(k)) out[k] = d[k]; });
    out.subprojects = d.subprojects === undefined ? [] : d.subprojects;
    out.updates = d.updates === undefined ? [] : d.updates;
    return out;
  }

  /* ---------- saving ---------- */
  // Re-reads the latest version of the file right before saving, so a teammate's change is never overwritten.
  async function saveJson(path, validate, canon, mutate, message, empty) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let fresh;
      try {
        fresh = await readJson(path);
      } catch (err) {
        if (!(empty && err instanceof ApiError && err.status === 404)) throw err;
        fresh = { data: empty(), sha: '' }; // created by this save
      }
      const before = validate(fresh.data);
      const next = canon(mutate(clone(fresh.data)));
      const added = newErrors(before, validate(next));
      if (added.length) throw new UserError(`Not saved: this change would make ${path} invalid (${added[0]}).`);
      try {
        await writeJson(path, next, fresh.sha, message);
        return;
      } catch (err) {
        if (err instanceof ApiError && (err.status === 409 || (!fresh.sha && err.status === 422))) continue; // the file changed (or was created) meanwhile: retry on the new version
        throw err;
      }
    }
    throw new UserError('Someone else is saving changes to the same project right now. Please try again in a moment.');
  }
  const saveProject = (id, mutate, message) => saveJson(projectPath(id), (d) => validateProjectData(id, d), canonProject, mutate, message);
  const saveSite = (mutate, message) => saveJson(SITE_PATH, validateSiteData, (d) => d, mutate, message);
  const saveBoard = (mutate, message) => saveJson(BOARD_PATH, validateBoardData, (d) => Object.assign({}, d, { notes: list(d.notes) }), mutate, message, () => ({ notes: [] }));
  // the note as stored in data/board.json
  function noteData(f, id, old) {
    const date = isValidDate(f.date || '') ? f.date : null;
    return {
      id, section: f.section, title: f.title, text: f.text || '', date, time: date && TIME_RE.test(f.time || '') ? f.time : null,
      pinned: f.pinned === 'on', posted: old && isValidDate(old.posted || '') ? old.posted : todayIso(), by: f.by || ''
    };
  }
  function findNoteIndex(d, note) {
    const target = JSON.stringify(note.raw);
    const index = list(d.notes).findIndex((x) => isObject(x) && (note.raw.id ? x.id === note.raw.id : JSON.stringify(x) === target));
    if (index < 0) throw gone('note');
    return index;
  }

  function gone(what) { return new UserError(`This ${what} no longer exists: someone may have just changed it. The page has been refreshed.`); }
  function findSub(d, subId) {
    const sub = list(d.subprojects).find((s) => isObject(s) && s.id === subId);
    if (!sub) throw gone('subproject');
    return sub;
  }
  function findItem(d, itemId) {
    for (const sub of list(d.subprojects)) {
      if (!isObject(sub)) continue;
      const item = list(sub.workItems).find((w) => isObject(w) && w.id === itemId);
      if (item) return { sub, item };
    }
    throw gone('work item');
  }
  function findUpdateIndex(d, snapshot) {
    const target = JSON.stringify(snapshot);
    const index = list(d.updates).findIndex((u) => JSON.stringify(u) === target);
    if (index < 0) throw gone('update');
    return index;
  }
  const itemIdsOf = (d) => new Set(list(d.subprojects).filter(isObject).flatMap((s) => list(s.workItems).filter(isObject).map((w) => w.id)));
  const subIdsOf = (d) => new Set(list(d.subprojects).filter(isObject).map((s) => s.id));

  const act = {
    // returns the id of the new project
    async addProject(f) {
      const site = await readJson(SITE_PATH);
      const taken = new Set(list(site.data && site.data.projects));
      let id = uniqueId(f.name, taken);
      for (let n = 0; n < 50; n += 1) { // never overwrite an existing (unlisted) file
        try { await readFile(projectPath(id)); taken.add(id); id = uniqueId(f.name, taken); }
        catch (err) { if (err instanceof ApiError && err.status === 404) break; throw err; }
      }
      const data = canonProject({ id, name: f.name, status: f.status || undefined, objective: f.objective, lead: f.lead, team: f.team, subprojects: [], updates: [] });
      await writeJson(projectPath(id), data, '', `Add project "${f.name}" (dashboard)`);
      await saveSite((s) => { s.projects = list(s.projects).filter((x) => x !== id).concat(id); return s; }, `Show project "${f.name}" on the dashboard`);
      return id;
    },
    editProject: (p, f) => saveProject(p.id, (d) => {
      Object.assign(d, { name: f.name, lead: f.lead, objective: f.objective, team: f.team });
      if (f.status) d.status = f.status; else delete d.status; // "Automatic" = no status in the file
      return d;
    }, `Edit project "${f.name}" (dashboard)`),
    async deleteProject(p) {
      await saveSite((s) => { s.projects = list(s.projects).filter((x) => x !== p.id); return s; }, `Remove project "${p.name}" from the dashboard`);
      try {
        const file = await readFile(projectPath(p.id));
        await deleteFile(projectPath(p.id), file.sha, `Delete project "${p.name}" (dashboard)`);
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 404)) throw err;
      }
    },
    addSubproject: (p, f) => saveProject(p.id, (d) => {
      d.subprojects = list(d.subprojects);
      d.subprojects.push({ id: uniqueId(f.name, subIdsOf(d)), name: f.name, objective: f.objective, lead: f.lead, workItems: [] });
      return d;
    }, `Add subproject "${f.name}" to ${p.name} (dashboard)`),
    editSubproject: (s, f) => saveProject(s.project.id, (d) => {
      Object.assign(findSub(d, s.id), { name: f.name, lead: f.lead, objective: f.objective });
      return d;
    }, `Edit subproject "${f.name}" (dashboard)`),
    deleteSubproject: (s) => saveProject(s.project.id, (d) => {
      const sub = findSub(d, s.id);
      const ids = new Set(list(sub.workItems).filter(isObject).map((w) => w.id));
      d.subprojects = list(d.subprojects).filter((x) => x !== sub);
      d.updates = list(d.updates).filter((u) => !(isObject(u) && ids.has(u.workItem)));
      return d;
    }, `Delete subproject "${s.name}" (dashboard)`),
    addWorkItem: (s, f) => saveProject(s.project.id, (d) => {
      const sub = findSub(d, s.id);
      sub.workItems = list(sub.workItems);
      sub.workItems.push({ id: uniqueId(f.title, itemIdsOf(d)), title: f.title, description: f.description, assignedTo: f.assignedTo });
      return d;
    }, `Add work item "${f.title}" (dashboard)`),
    editWorkItem: (i, f) => saveProject(i.project.id, (d) => {
      Object.assign(findItem(d, i.id).item, { title: f.title, description: f.description, assignedTo: f.assignedTo });
      return d;
    }, `Edit work item "${f.title}" (dashboard)`),
    deleteWorkItem: (i) => saveProject(i.project.id, (d) => {
      const found = findItem(d, i.id);
      found.sub.workItems = list(found.sub.workItems).filter((w) => w !== found.item);
      d.updates = list(d.updates).filter((u) => !(isObject(u) && u.workItem === i.id));
      return d;
    }, `Delete work item "${i.title}" (dashboard)`),
    addUpdate: (i, u) => saveProject(i.project.id, (d) => {
      findItem(d, i.id);
      d.updates = list(d.updates);
      closePreviousStep(d.updates, i.id, u.start);
      d.updates.push(u);
      return d;
    }, `Update on "${i.title}": ${u.summary.slice(0, 60)} (dashboard)`),
    editUpdate: (old, u) => saveProject(old.project.id, (d) => {
      d.updates[findUpdateIndex(d, old.raw)] = u;
      return d;
    }, `Edit update of ${u.start} on "${old.item.title}" (dashboard)`),
    deleteUpdate: (old) => saveProject(old.project.id, (d) => {
      d.updates.splice(findUpdateIndex(d, old.raw), 1);
      return d;
    }, `Delete update of ${old.date} on "${old.item.title}" (dashboard)`),
    addNote: (f) => saveBoard((d) => {
      d.notes = list(d.notes);
      d.notes.push(noteData(f, uniqueId(f.title, new Set(d.notes.filter(isObject).map((n) => n.id)))));
      return d;
    }, `Noticeboard: post "${f.title}" (dashboard)`),
    editNote: (note, f) => saveBoard((d) => {
      const index = findNoteIndex(d, note);
      d.notes[index] = noteData(f, d.notes[index].id || uniqueId(f.title, new Set(d.notes.filter(isObject).map((n) => n.id))), d.notes[index]);
      return d;
    }, `Noticeboard: edit "${f.title}" (dashboard)`),
    deleteNote: (note) => saveBoard((d) => {
      d.notes.splice(findNoteIndex(d, note), 1);
      return d;
    }, `Noticeboard: delete "${note.title}" (dashboard)`),
    // questions and requests: anyone who can open the dashboard (view-only visitors too) asks and replies
    addQuestion(f) {
      const type = QUESTION_TYPES.find((t) => t.id === f.type) || QUESTION_TYPES[0];
      const project = state.projectsById.get(f.project) || null;
      return questionCall(() => api('POST', `${repoUrl()}/issues`, { title: f.title, body: questionBody(f, type, project) }));
    },
    addReply: (q, f) => questionCall(() => api('POST', `${repoUrl()}/issues/${q.number}/comments`, { body: replyBody(f, canUseEditMode()) })),
    // team members in edit mode: done = closed as completed, removed = closed as not planned (no longer shown)
    setQuestionState: (q, how) => questionCall(() => api('PATCH', `${repoUrl()}/issues/${q.number}`,
      how === 'reopen' ? { state: 'open' } : { state: 'closed', state_reason: how === 'remove' ? 'not_planned' : 'completed' }))
  };

  async function runSave(button, work, success) {
    if (state.busy) { toast('Please wait: another change is still being saved.', 'error'); return false; }
    state.busy = true;
    document.body.classList.add('saving');
    const label = button ? button.innerHTML : '';
    if (button) {
      button.disabled = true;
      if (!button.classList.contains('icon-button')) button.textContent = 'Saving…';
    }
    let ok = false;
    try {
      await work();
      ok = true;
    } catch (err) {
      toast(errorText(err), 'error');
      if (err instanceof UserError) { try { await refresh(); } catch (e) { /* the message above is enough */ } }
    }
    if (ok) {
      try { await refresh(); toast(success, 'ok'); }
      catch (err) { toast(`${success} Reload the page to see it (${errorText(err)})`, 'ok'); }
    }
    state.busy = false;
    document.body.classList.remove('saving');
    if (button && button.isConnected) { button.disabled = false; button.innerHTML = label; }
    return ok;
  }
  async function refresh() {
    await loadAll();
    render();
  }

  // paths and commands written between back-ticks: one click copies them
  async function copyText(value) {
    try {
      await navigator.clipboard.writeText(value);
    } catch (err) {
      const area = document.createElement('textarea');
      area.value = value;
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      area.remove();
    }
    toast(`Copied: ${value.length > 70 ? value.slice(0, 70) + '…' : value}`, 'ok');
  }

  let toastTimer = 0;
  function toast(message, kind) {
    const box = $('toast');
    box.textContent = message;
    box.className = `toast ${kind}`;
    box.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { box.hidden = true; }, kind === 'error' ? 9000 : 3500);
  }

  /* ---------- routing ---------- */
  function parseRoute() {
    const parts = location.hash.replace(/^#/, '').split('/').filter(Boolean);
    let decoded = [];
    try { decoded = parts.map(decodeURIComponent); } catch (err) { decoded = []; }
    if (decoded[0] === 'project' && decoded[1]) return { view: 'project', projectId: decoded[1], itemId: decoded[2] || '' };
    return { view: 'home', projectId: '', itemId: '' };
  }
  function onRouteChange() {
    const before = state.route;
    render();
    const now = state.route;
    if (now.view === 'project' && now.itemId) focusItem(now.projectId, now.itemId);
    // a new page starts at the top, without the smooth-scroll animation
    else if (before.view !== now.view || before.projectId !== now.projectId) window.scrollTo({ top: 0, behavior: 'instant' });
  }
  function focusItem(projectId, itemId) {
    const p = state.projectsById.get(projectId);
    const item = p && p.itemsById.get(itemId);
    if (!item) return;
    state.expanded.add(itemKey(item));
    if (!matchesFilter(item)) state.itemFilter = 'all';
    render();
    const row = document.getElementById(itemDomId(item));
    if (!row) return;
    row.scrollIntoView({ block: 'start', behavior: 'instant' });
    row.classList.remove('highlight');
    void row.offsetWidth; // restart the animation
    row.classList.add('highlight');
  }

  /* ---------- rendering: shared pieces ---------- */
  function render() {
    state.route = parseRoute();
    renderProblems();
    renderHeaderMeta();
    renderAccount();
    const onProject = state.route.view === 'project';
    document.body.classList.toggle('on-project', onProject); // slimmer header on project pages
    renderPageBar();
    $('homeView').hidden = onProject;
    $('projectView').hidden = !onProject;
    if (onProject) {
      renderProjectPage(state.projectsById.get(state.route.projectId));
    } else {
      document.title = BASE_TITLE;
      renderOverview();
      renderProjectGrid();
      renderBoard();
      $('projectView').innerHTML = '';
    }
  }

  function renderPageBar() {
    const onProject = state.route.view === 'project';
    const p = onProject ? state.projectsById.get(state.route.projectId) : null;
    $('crumbs').innerHTML = onProject
      ? `<a href="#/">← All projects</a>${p ? `<span aria-hidden="true">/</span><span>${esc(p.name)}</span>` : ''}` : '';
    $('editToggle').hidden = !canUseEditMode();
    $('editToggle').setAttribute('aria-checked', String(editing()));
    $('pageBar').hidden = !onProject && !canUseEditMode();
  }
  function setEditMode(on) {
    if (!canUseEditMode()) return;
    state.editMode = on;
    try { localStorage.setItem(EDIT_KEY, on ? '1' : '0'); } catch (err) { /* storage unavailable */ }
    render();
    if (on) toast('Edit mode: you can now log updates, post notes, mark questions as done, and add, rename and delete projects, subprojects, work items, updates and notes.', 'ok');
  }

  // Pink-to-green gradient bar with quarter marks: the home page and the overall bar at the top of a project.
  function thermo(pct, label) {
    const value = pct === null ? 0 : pct;
    return `<div class="thermometer-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${value}" aria-label="${esc(label)}"><div class="thermometer-fill" style="width:${value}%"></div></div>`;
  }
  // Progress bar of one work item, in the colour of its status (project pages).
  function meter(pct, label, status) {
    const value = pct === null ? 0 : pct;
    return `<div class="meter" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${value}" aria-label="${esc(label)}">`
      + `<span style="width:${value}%;background:${STATUS_COLOR[statusKey(status)]}"></span></div>`;
  }
  // Progress bar of several work items: its length is their average progress, split by status
  // (e.g. green = progress of completed items, blue = progress of items in progress, red = blocked).
  function stackMeter(items, label) {
    const pct = avgPct(items);
    const segments = items.length ? STACK_ORDER.map((s) => {
      const group = items.filter((i) => statusKey(i.status) === s);
      const width = group.reduce((sum, i) => sum + itemPct(i), 0) / items.length;
      return width > 0 ? `<span style="width:${width.toFixed(2)}%;background:${STATUS_COLOR[s]}" title="${esc(`${s}: ${plural(group.length, 'work item')}`)}"></span>` : '';
    }).join('') : '';
    return `<div class="meter" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct || 0}" aria-label="${esc(label)}">${segments}</div>`;
  }
  const countChips = (counts) => ITEM_STATUSES.filter((s) => counts[s])
    .map((s) => `<span class="count-chip"><i style="background:${STATUS_COLOR[s]}"></i>${counts[s]} ${esc(s.toLowerCase())}</span>`).join('');

  function renderProblems() {
    // data problems are for the team, who can fix them; viewers just see the data that could be read
    if (!state.problems.length || state.viewer) { $('alerts').innerHTML = ''; return; }
    const items = state.problems.map((p) => `<li><code>${esc(p.file)}</code>: ${esc(p.message)}</li>`).join('');
    $('alerts').innerHTML = `<div class="alert warning" role="status"><h2>Some project data needs fixing</h2>
      <p>The rest of the page is shown normally. Fix the files in the data repository on GitHub
      (<a href="${esc(githubUrl('GUIDE.md'))}" target="_blank" rel="noopener">guide</a>). The repository's <strong>Actions</strong> tab lists every problem.</p><ul>${items}</ul></div>`;
  }

  // "Last update" = the last time the project data or the noticeboard was changed (from GitHub's history);
  // without it, the most recent date found in the data.
  function renderHeaderMeta() {
    const parts = [];
    const changed = state.lastChange;
    if (changed) {
      const day = `${changed.getFullYear()}-${String(changed.getMonth() + 1).padStart(2, '0')}-${String(changed.getDate()).padStart(2, '0')}`;
      const time = `${String(changed.getHours()).padStart(2, '0')}:${String(changed.getMinutes()).padStart(2, '0')}`;
      parts.push(`Last update: <time datetime="${esc(changed.toISOString())}" title="Last change to the project data or the noticeboard">${esc(formatDate(day))} at ${esc(time)}</time>`);
    } else {
      const today = todayIso();
      const dates = [...state.updates.flatMap((u) => [u.start, u.end || '']), ...state.notes.map((n) => n.posted)].filter((d) => d && d <= today);
      const last = dates.reduce((max, d) => (d > max ? d : max), '');
      if (last) parts.push(`Last update: <time datetime="${esc(last)}">${esc(formatDate(last))}</time>`);
    }
    parts.push(plural(state.projects.length, 'project'), plural(state.items.length, 'work item'), plural(state.updates.length, 'update'));
    $('headerMeta').innerHTML = parts.join(' · ');
  }

  function renderAccount() {
    const signOutButton = '<button type="button" class="linklike" id="signOut">Sign out</button>';
    if (state.viewer) { $('account').innerHTML = `<strong>View-only mode</strong> · ${signOutButton}`; return; }
    const who = state.login ? `<strong>${esc(state.login)}</strong>` : 'GitHub';
    const viewAccess = state.canEdit && canCrypt() ? ' · <button type="button" class="linklike" id="viewAccessOpen">View-only access</button>' : '';
    $('account').innerHTML = `Connected as ${who}${state.canEdit ? '' : ' (read-only)'} · <a href="${esc(githubUrl('GUIDE.md'))}" target="_blank" rel="noopener">Guide</a>${viewAccess} · ${signOutButton}`;
  }

  function actionButtons(kind, ref, label) {
    if (!editing()) return '';
    return `<span class="entity-actions"><button type="button" class="icon-button edit" data-edit="${kind}" data-ref="${esc(ref)}" title="Edit ${esc(label)}" aria-label="Edit ${esc(label)}">${ICON_EDIT}</button><button type="button" class="icon-button delete" data-delete="${kind}" data-ref="${esc(ref)}" title="Delete ${esc(label)}" aria-label="Delete ${esc(label)}">${ICON_DELETE}</button></span>`;
  }

  /* ---------- rendering: home ---------- */
  function renderOverview() {
    const counts = countStatuses(state.items);
    const total = state.items.length;
    $('statTotal').textContent = total;
    renderAttention();
    let offset = 0;
    const stops = total
      ? ITEM_STATUSES.filter((s) => counts[s] > 0).map((s) => { const start = offset; offset += (counts[s] / total) * 100; return `${STATUS_COLOR[s]} ${start}% ${offset}%`; }).join(',')
      : '#454650 0% 100%';
    $('statusRing').style.background = `conic-gradient(${stops})`;
    $('statusRing').setAttribute('aria-label', 'Work items by status: ' + ITEM_STATUSES.map((s) => `${s} ${counts[s]}`).join(', '));
    $('statusLegend').innerHTML = ITEM_STATUSES.map((s) => `<li class="legend-item"><i class="legend-dot" style="background:${STATUS_COLOR[s]}"></i><span>${esc(s)} · ${counts[s]}</span></li>`).join('');

    const cmp = (a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' });
    const active = state.items.filter((i) => ACTIVE.includes(statusKey(i.status)))
      .sort((a, b) => cmp(a.project.name, b.project.name) || cmp(a.sub.name, b.sub.name) || cmp(a.title, b.title));
    $('activeHeading').hidden = !active.length;
    $('activeList').innerHTML = active.length ? active.map((item) => {
      const has = Number.isFinite(item.progress);
      const pct = has ? Math.max(0, Math.min(100, item.progress)) : 0;
      const context = `${item.project.name} › ${item.sub.name}`;
      return `<div class="active-progress-row">
        <div class="active-work-label"><a href="${itemHref(item.project.id, item.id)}" title="${esc(item.title)}">${esc(item.title)}</a><span title="${esc(context)}">${esc(context)}</span></div>
        ${thermo(has ? pct : null, `${item.title} progress${has ? '' : ' not set'}`)}
        ${badge(item.status)}<span class="progress-value">${has ? pct + '%' : '—'}</span></div>`;
    }).join('') : '<div class="empty-note">No active work items.</div>';
  }

  // Blocked and on-hold work items, and work in progress without any update for a while.
  function renderAttention() {
    const today = dayNumber(todayIso());
    const rank = { Blocked: 0, 'On hold': 1, 'In progress': 2 };
    const rows = state.items.map((item) => {
      const status = statusKey(item.status);
      let since = '';
      for (const u of item.timeline) { if (statusKey(u.status) !== status) break; since = u.start; } // start of the current status
      const idle = item.last ? today - dayNumber(item.last) : 0;
      if (status === 'Blocked' || status === 'On hold') return { item, status, since, why: `${status}${since ? ` since ${formatDate(since)}` : ''}` };
      if (status === 'In progress' && idle >= STALE_DAYS) return { item, status, since: item.last, why: `No update for ${idle} days` };
      return null;
    }).filter(Boolean).sort((a, b) => (rank[a.status] - rank[b.status]) || (a.since < b.since ? -1 : a.since > b.since ? 1 : 0));
    $('attentionCount').textContent = rows.length ? rows.length : '';
    const shown = state.attentionAll ? rows : rows.slice(0, ATTENTION_SIZE);
    $('attentionList').innerHTML = rows.length ? shown.map(({ item, status, why }) => `
      <a class="attention-row" href="${itemHref(item.project.id, item.id)}">
        <i style="background:${STATUS_COLOR[status]}"></i>
        <span class="attention-main"><span class="attention-title">${esc(item.title)}</span>
          <span class="attention-where">${esc(item.project.name)} › ${esc(item.sub.name)}${item.people ? ` · ${esc(item.people)}` : ''}</span></span>
        <span class="attention-why ${STATUS_CLASS[status] || ''}">${esc(why)}</span>
        ${item.nextAction ? `<span class="attention-next"><b>Next</b>${esc(plain(item.nextAction))}</span>` : ''}
      </a>`).join('')
      + (rows.length > ATTENTION_SIZE ? `<button type="button" class="secondary small" data-attention-more>${state.attentionAll ? 'Show fewer' : `Show all ${rows.length}`}</button>` : '')
      : `<div class="empty-note">Nothing blocked, on hold or without updates for ${STALE_DAYS} days.</div>`;
  }

  function projectTile(p) {
    const counts = countStatuses(p.items);
    const pct = avgPct(p.items);
    const latest = p.updates.slice().sort(byDateDesc)[0];
    const legend = ITEM_STATUSES.filter((s) => counts[s]).map((s) => `<span><i style="background:${STATUS_COLOR[s]}"></i>${counts[s]} ${esc(s.toLowerCase())}</span>`).join('');
    return `<a class="project-tile" href="${projectHref(p.id)}" data-project-tile="${esc(p.id)}">
      <div class="tile-head"><h3>${esc(p.name)}</h3>${projectBadge(p)}</div>
      ${p.lead ? `<div class="tile-lead">Lead: ${esc(p.lead)}</div>` : ''}
      <div class="tile-progress"><span>Overall progress</span><strong>${pct === null ? '—' : pct + '%'}</strong></div>
      ${thermo(pct, `${p.name} overall progress`)}
      <div class="tile-legend">${legend || '<span>No work items yet</span>'}</div>
      <div class="tile-latest">${latest ? `<span>Latest update · ${esc(formatDate(latest.date))}</span><p>${esc(plain(latest.summary))}</p>` : '<span>No updates yet</span>'}</div>
      <div class="tile-foot"><span>${esc(plural(p.subprojects.length, 'subproject'))} · ${esc(plural(p.items.length, 'work item'))}</span><span class="tile-open">Open →</span></div>
    </a>`;
  }

  function renderProjectGrid() {
    $('projectsActions').innerHTML = editing() ? `<button type="button" class="secondary small" data-create="project">${ICON_PLUS}New project</button>` : '';
    $('projectGrid').innerHTML = state.projects.map(projectTile).join('')
      || `<div class="panel empty">No projects yet.${state.canEdit ? ' Switch on “Edit mode” (top right), then use “New project”.' : ''}</div>`;
  }

  /* ---------- rendering: noticeboard ---------- */
  // pinned first, then notes with a date (soonest first), then the others (newest first)
  function noteOrder(a, b) {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (Boolean(a.date) !== Boolean(b.date)) return a.date ? -1 : 1;
    const whenA = a.date + a.time;
    const whenB = b.date + b.time;
    if (whenA !== whenB) return whenA < whenB ? -1 : 1;
    if (a.posted !== b.posted) return a.posted > b.posted ? -1 : 1;
    return b.index - a.index;
  }
  function renderBoard() {
    // view-only visitors do not see empty note columns, but always see the questions box (the last row)
    const showNotes = canUseEditMode() || state.notes.length > 0;
    $('boardSection').hidden = false;
    $('board').innerHTML = (showNotes ? noteColumns() : '') + questionsBox();
  }
  function noteColumns() {
    const today = todayIso();
    return BOARD_SECTIONS.map((sec) => {
      const notes = state.notes.filter((n) => n.section === sec.id);
      const past = notes.filter((n) => n.date && n.date < today).sort((a, b) => (a.date + a.time > b.date + b.time ? -1 : 1));
      const current = notes.filter((n) => !(n.date && n.date < today)).sort(noteOrder);
      const open = state.boardPast.has(sec.id);
      return `<section class="board-col" aria-labelledby="board-${sec.id}">
        <div class="board-head">${sec.icon}<h3 id="board-${sec.id}">${esc(sec.name)}</h3>${current.length ? `<span class="count">${current.length}</span>` : ''}
          ${editing() ? `<button type="button" class="secondary small board-add" data-create="note" data-section="${sec.id}" title="Post a note in ${esc(sec.name)}">${ICON_PLUS}Add</button>` : ''}</div>
        ${current.length ? current.map(noteCard).join('') : `<p class="empty-note board-empty">${esc(sec.empty)}</p>`}
        ${past.length ? `<button type="button" class="toggle board-past" data-board-past="${sec.id}" aria-expanded="${open}">${esc(plural(past.length, 'past ' + sec.noun))}</button>
          <div class="board-past-list"${open ? '' : ' hidden'}>${past.map(noteCard).join('')}</div>` : ''}
      </section>`;
    }).join('');
  }

  // "Questions and requests": the whole last row of the noticeboard. Open ones newest first; done ones folded.
  function questionsBox() {
    const Q = state.questions;
    const open = Q.items.filter((q) => !q.closed).sort((a, b) => b.number - a.number);
    const done = Q.items.filter((q) => q.closed).sort((a, b) => (a.closedAt > b.closedAt ? -1 : a.closedAt < b.closedAt ? 1 : b.number - a.number));
    const showDone = state.boardPast.has('questions');
    const ask = Q.ok ? `<button type="button" class="small board-add" data-ask title="Ask the CFD team a question, or request data or a simulation">${ICON_PLUS}Ask a question</button>` : '';
    let body;
    if (!Q.ok) body = `<p class="empty-note board-empty">${esc(Q.problem || 'Questions and requests could not be loaded.')}</p>`;
    else if (open.length) body = `<div class="q-grid">${open.map(questionCard).join('')}</div>`;
    else body = `<p class="empty-note board-empty">${done.length ? 'No open questions.' : 'No questions yet.'} Use “Ask a question” to ask about the results of a simulation, request data or a new simulation, or ask anything about our CFD work.</p>`;
    return `<section class="board-col board-wide" aria-labelledby="board-questions">
      <div class="board-head">${ICON_QUESTION}<h3 id="board-questions">Questions and requests</h3>${open.length ? `<span class="count" title="Open questions and requests">${open.length}</span>` : ''}${ask}</div>
      ${Q.ok ? '<p class="board-intro">Questions about results, requests for data or for a simulation: anyone who can open the dashboard can ask and reply, always with their name. The CFD team answers here.</p>' : ''}
      ${body}
      ${done.length ? `<button type="button" class="toggle board-past" data-board-past="questions" aria-expanded="${showDone}">${esc(`${done.length} done`)}</button>
        <div class="board-past-list q-grid"${showDone ? '' : ' hidden'}>${done.map(questionCard).join('')}</div>` : ''}
    </section>`;
  }
  // long texts are folded after 8 lines ("more" opens them)
  function foldedText(value, extraClass) {
    const long = value.length > 420 || value.split('\n').length > 8;
    return `<div class="note-text${extraClass ? ' ' + extraClass : ''}${long ? ' clamp' : ''}">${rich(value)}</div>`
      + (long ? '<button type="button" class="linklike more-link" data-more aria-expanded="false">more</button>' : '');
  }
  function questionCard(q) {
    const teamReplied = q.replies.some((r) => r.team);
    const status = q.closed ? badgeOf('Done', 'green', 'Marked as done by the CFD team')
      : teamReplied ? badgeOf('Replied', 'blue', 'The CFD team has replied') : badgeOf('Open', 'pink', 'Waiting for the CFD team');
    const p = q.projectId && state.projectsById.get(q.projectId);
    const about = p ? `about <a href="${projectHref(p.id)}">${esc(p.name)}</a>` : (q.projectName ? `about ${esc(q.projectName)}` : '');
    const meta = [`From <strong>${esc(q.by)}</strong>`, q.created ? `<time datetime="${esc(q.created)}">${esc(formatDate(q.created))}</time>` : '', about,
      q.closed && q.closedDay ? `done ${esc(formatDate(q.closedDay))}` : ''].filter(Boolean).join(' · ');
    const replies = q.replies.length ? `<ol class="q-replies" aria-label="Replies">${q.replies.map((r) => `<li${r.team ? ' class="team"' : ''}>
        <div class="q-reply-head"><strong>${esc(r.by)}</strong>${r.team && r.by !== 'CFD team' ? '<span class="q-team">CFD team</span>' : ''}${r.created ? ` · <time datetime="${esc(r.created)}">${esc(formatDate(r.created))}</time>` : ''}</div>
        ${r.text ? foldedText(r.text, 'q-reply-text') : ''}</li>`).join('')}</ol>` : '';
    const tools = [
      `<button type="button" class="secondary small" data-reply="${q.number}">Reply</button>`,
      editing() ? `<button type="button" class="secondary small" data-q-state="${q.closed ? 'reopen' : 'done'}" data-ref="${q.number}">${q.closed ? 'Reopen' : 'Mark as done'}</button>` : '',
      editing() ? `<button type="button" class="icon-button delete" data-q-state="remove" data-ref="${q.number}" title="Remove from the dashboard" aria-label="Remove the question ${esc(q.title)}">${ICON_DELETE}</button>` : '',
      canUseEditMode() && q.url ? `<a class="q-github" href="${esc(q.url)}" target="_blank" rel="noopener">On GitHub ↗</a>` : ''
    ].join('');
    return `<article class="q-card${q.closed ? ' done' : ''}">
      <div class="q-top"><span class="q-type" style="--c:${q.type.color}"><i></i>${esc(q.type.name)}</span>${status}</div>
      <h4>${esc(q.title)}</h4>
      <div class="q-meta">${meta}</div>
      ${q.text ? foldedText(q.text) : ''}
      ${replies}
      <div class="q-actions">${tools}</div>
    </article>`;
  }
  const badgeOf = (label, cls, title) => `<span class="badge ${cls}" title="${esc(title)}">${esc(label)}</span>`;
  const findQuestion = (ref) => state.questions.items.find((q) => String(q.number) === String(ref));
  function noteCard(n) {
    const today = todayIso();
    let when = '';
    if (n.date) {
      const days = dayNumber(n.date) - dayNumber(today);
      const soon = days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : days > 1 && days < 7 ? `In ${days} days` : '';
      const weekday = new Date(dayNumber(n.date) * 86400000).toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' });
      when = `<div class="note-when${days === 0 || days === 1 ? ' soon' : ''}">${ICON_CALENDAR}<time datetime="${esc(n.date)}${n.time ? 'T' + esc(n.time) : ''}">${esc(weekday)} ${esc(formatDate(n.date))}${n.time ? ` · ${esc(n.time)}` : ''}</time>${soon ? `<b>${soon}</b>` : ''}</div>`;
    }
    const long = n.text.length > 420 || n.text.split('\n').length > 8;
    const foot = [n.by, n.posted ? `posted ${formatDate(n.posted)}` : ''].filter(Boolean).map(esc).join(' · ');
    return `<article class="note-card${n.pinned ? ' pinned' : ''}${n.date && n.date < today ? ' past' : ''}">
      <div class="note-head"><h4>${esc(n.title)}</h4>${n.pinned ? '<span class="note-pin">Pinned</span>' : ''}${actionButtons('note', n.id, 'note ' + n.title)}</div>
      ${when}
      ${n.text ? `<div class="note-text${long ? ' clamp' : ''}">${rich(n.text)}</div>${long ? '<button type="button" class="linklike more-link" data-more aria-expanded="false">more</button>' : ''}` : ''}
      ${foot ? `<div class="note-foot">${foot}</div>` : ''}
    </article>`;
  }

  // One update in the project's "Recent updates".
  function noteItem(u) {
    const meta = [u.by ? `by ${esc(u.by)}` : '', u.progress !== null ? `${esc(u.progress)}%` : ''].filter(Boolean).join(' · ');
    return `<li><div class="recent-top"><time datetime="${esc(u.start)}">${esc(stepRange(u))}</time>${badge(u.status)}</div>
      <a class="recent-item" href="${itemHref(u.project.id, u.item.id)}">${esc(u.item.title)}</a>
      <p>${rich(u.summary)}</p>
      ${meta ? `<div class="recent-meta">${meta}</div>` : ''}</li>`;
  }

  /* ---------- rendering: project page ---------- */
  const matchesFilter = (i) => state.itemFilter === 'all' || (state.itemFilter === 'done' ? DONE.includes(i.status) : !DONE.includes(i.status));

  function renderProjectPage(p) {
    const box = $('projectView');
    if (!p) {
      document.title = BASE_TITLE;
      box.innerHTML = '<div class="panel empty">This project does not exist (any more). Go back to <a href="#/">all projects</a>.</div>';
      return;
    }
    document.title = `${p.name} · ${BASE_TITLE}`;
    const counts = countStatuses(p.items);
    const pct = avgPct(p.items);
    const done = p.items.filter((i) => DONE.includes(i.status)).length;
    const people = [p.lead ? `Lead: ${esc(p.lead)}` : '', p.team ? `Team: ${esc(p.team)}` : ''].filter(Boolean).join(' · ');
    const heroButtons = [
      editing() && p.items.length ? `<button type="button" data-log-project="${esc(p.id)}">${ICON_PLUS}Log an update</button>` : '',
      editing() ? `<button type="button" class="secondary" data-create="subproject" data-project="${esc(p.id)}">${ICON_PLUS}Add subproject</button>` : ''
    ].join('');
    const heroActions = heroButtons ? `<div class="hero-actions">${heroButtons}</div>` : '';
    box.innerHTML = `
      <section class="panel hero" aria-labelledby="heroTitle">
        <div class="hero-grid">
          <div class="hero-info">
            <div class="hero-title"><h2 id="heroTitle">${esc(p.name)}</h2>${projectBadge(p)}${actionButtons('project', p.id, 'project ' + p.name)}</div>
            ${people ? `<div class="hero-people">${people}</div>` : ''}
            ${p.objective ? `<p class="hero-objective">${rich(p.objective)}</p>` : ''}
          </div>
          <div class="hero-stats">
            <div class="hero-pct"><strong>${pct === null ? '—' : pct + '%'}</strong><span>overall progress</span></div>
            ${thermo(pct, `${p.name} overall progress`)}
            <div class="hero-done">${done} of ${esc(plural(p.items.length, 'work item'))} completed · ${esc(plural(p.updates.length, 'update'))}${p.lastDate ? ` · last on ${esc(formatDate(p.lastDate))}` : ''}</div>
            ${p.items.length ? `<div class="count-chips">${countChips(counts)}</div>` : ''}
          </div>
        </div>
        ${heroActions}
      </section>
      ${activityPanel(p)}
      <div class="project-columns">
        <div class="work-column">
          <div class="section-title"><h2>Work items</h2>${filterControl()}</div>
          ${p.subprojects.length ? p.subprojects.map(subBlock).join('') : `<div class="panel empty">No subprojects yet.${state.canEdit ? ' Switch on “Edit mode” (top right), then use “Add subproject”.' : ''}</div>`}
        </div>
        <aside class="recent-column">${recentPanel(p)}</aside>
      </div>`;
  }

  function activityPanel(p) {
    const rows = p.subprojects.flatMap((sub) => sub.items).filter((i) => i.timeline.length);
    if (!rows.length) return '';
    const today = todayIso();
    const stepEnd = (u) => u.end || (u.start > today ? u.start : today); // running steps reach today
    const first = Math.min(...rows.map((i) => dayNumber(i.start)));
    const lastDay = Math.max(dayNumber(today), ...p.updates.map((u) => dayNumber(stepEnd(u))));
    const span = Math.max(lastDay - first, 30);
    const from = first - span * 0.03;
    const to = first + span * 1.03;
    const pos = (iso) => ((dayNumber(iso) - from) / (to - from)) * 100;
    // month ticks: one label every 1, 2, 3 or 6 months so that there are at most ~8 labels
    const months = span / 30.44;
    const step = months <= 8 ? 1 : months <= 16 ? 2 : months <= 30 ? 3 : 6;
    const ticks = [];
    const startDate = new Date(Math.ceil(from) * 86400000);
    let y = startDate.getUTCFullYear();
    let m = startDate.getUTCMonth() + 1; // first day of the next month
    if (m > 11) { m = 0; y += 1; }
    for (let k = 0; k < 120; k += 1) {
      const day = Date.UTC(y, m, 1) / 86400000;
      if (day > to) break;
      if ((y * 12 + m) % step === 0) {
        const label = new Date(day * 86400000).toLocaleDateString('en-GB', { month: 'short', year: '2-digit', timeZone: 'UTC' });
        ticks.push(`<span class="tl-tick${ticks.length % 2 ? ' minor' : ''}" style="left:${(((day - from) / (to - from)) * 100).toFixed(2)}%">${esc(label)}</span>`);
      }
      m += 1;
      if (m > 11) { m = 0; y += 1; }
    }
    const todayLine = `<span class="tl-today" style="left:${pos(today).toFixed(2)}%"></span>`;
    const rowsHtml = rows.map((i) => {
      const chronological = i.timeline.slice().reverse();
      const steps = chronological.map((u, k) => {
        const left = pos(u.start);
        const width = Math.max(pos(stepEnd(u)) - left, 0.7);
        const tip = `${stepRange(u)} · ${u.status}${u.progress !== null ? ` · ${u.progress}%` : ''}${u.by ? ` · ${u.by}` : ''}\n${plain(u.summary)}`;
        const color = STATUS_COLOR[statusKey(u.status)];
        return `<span class="tl-seg${u.end ? '' : ' open'}" style="left:${left.toFixed(2)}%;width:${width.toFixed(2)}%;--c:${color}" title="${esc(tip)}"></span>`
          + `<span class="tl-dot${k === chronological.length - 1 ? ' last' : ''}" style="left:${left.toFixed(2)}%;--c:${color}" title="${esc(tip)}"></span>`;
      }).join('');
      return `<div class="tl-row"><a class="tl-label" href="${itemHref(p.id, i.id)}" title="${esc(i.title)}">${esc(i.title)}</a>
        <div class="tl-track" role="img" aria-label="${esc(`${i.title}: ${plural(i.timeline.length, 'step')} from ${formatDate(i.start)}`)}">${todayLine}${steps}</div></div>`;
    }).join('');
    const legend = ITEM_STATUSES.map((s) => `<span><i style="background:${STATUS_COLOR[s]}"></i>${esc(s)}</span>`).join('');
    return `<section class="panel activity" aria-labelledby="activityTitle">
      <div class="panel-head"><h3 id="activityTitle">Activity</h3><span class="muted">Each bar is a step, from its start to its end (point at it to read it) · the thin vertical line is today</span></div>
      <div class="tl"><div class="tl-row tl-axis-row"><span></span><div class="tl-axis">${ticks.join('')}${todayLine}</div></div>${rowsHtml}</div>
      <div class="legend-inline">${legend}</div></section>`;
  }

  function filterControl() {
    const options = [['all', 'All'], ['open', 'Open'], ['done', 'Done']];
    return `<div class="segmented" role="group" aria-label="Show work items">${options.map(([value, label]) => `<button type="button" data-filter="${value}" aria-pressed="${state.itemFilter === value}">${label}</button>`).join('')}</div>`;
  }

  function subBlock(s) {
    const pct = avgPct(s.items);
    const visible = s.items.filter(matchesFilter);
    const addItem = editing() ? `<button type="button" class="secondary small" data-create="workItem" data-project="${esc(s.project.id)}" data-sub="${esc(s.id)}">${ICON_PLUS}Work item</button>` : '';
    const meta = [s.lead ? `Lead: ${esc(s.lead)}` : '', esc(plural(s.items.length, 'work item')), pct !== null ? `${pct}% overall` : ''].filter(Boolean).join(' · ');
    return `<section class="sub-block" id="${esc(subDomId(s))}">
      <div class="sub-block-head">
        <div class="sub-block-info"><h3>${esc(s.name)}</h3><div class="sub-block-meta">${meta}</div>
          ${s.items.length ? `<div class="sub-meter">${stackMeter(s.items, `${s.name} overall progress`)}</div>` : ''}
          ${s.objective ? (s.objective.length > 170
            ? `<p class="sub-block-objective clamp">${rich(s.objective)}</p><button type="button" class="linklike more-link" data-more aria-expanded="false">more</button>`
            : `<p class="sub-block-objective">${rich(s.objective)}</p>`) : ''}</div>
        <div class="sub-block-actions">${addItem}${actionButtons('subproject', `${s.project.id}/${s.id}`, 'subproject ' + s.name)}</div>
      </div>
      <div class="item-list">${s.items.length ? s.items.map(itemRow).join('') : '<div class="empty-note">No work items yet.</div>'}
        ${s.items.length && !visible.length ? `<div class="empty-note">No ${state.itemFilter === 'done' ? 'completed' : 'open'} work items here.</div>` : ''}</div>
    </section>`;
  }

  function itemRow(i) {
    const key = itemKey(i);
    const open = state.expanded.has(key);
    const show = hasPct(i);
    const pct = itemPct(i);
    const meta = [
      i.people ? esc(i.people) : '',
      i.start ? `started ${esc(formatDate(i.start))}` : 'not started yet',
      i.end ? `finished ${esc(formatDate(i.end))}` : (i.timeline.length ? `current step since ${esc(formatDate(i.timeline[0].start))}` : '')
    ].filter(Boolean).join(' · ');
    const toggleLabel = `${plural(i.timeline.length, 'update')}${i.description ? ' and description' : ''}`;
    return `<article class="item-row${open ? ' open' : ''}" id="${esc(itemDomId(i))}" data-key="${esc(key)}"${matchesFilter(i) ? '' : ' hidden'}>
      <div class="item-top">
        <div class="item-main">
          <div class="item-title"><i class="status-dot" style="background:${STATUS_COLOR[statusKey(i.status)]}"></i><h4>${esc(i.title)}</h4></div>
          <div class="item-meta">${meta}</div>
          ${i.nextAction ? `<div class="item-next"><span>Next</span>${rich(i.nextAction)}</div>` : ''}
        </div>
        <div class="item-progress">
          <div class="item-progress-top">${badge(i.status)}<strong>${show ? pct + '%' : '—'}</strong></div>
          ${meter(show ? pct : null, `${i.title} progress`, i.status)}
        </div>
      </div>
      <div class="item-bar">
        <button type="button" class="toggle" data-toggle="${esc(key)}" aria-expanded="${open}">${esc(toggleLabel)}</button>
        <span class="item-tools">${editing() ? `<button type="button" class="secondary small" data-log="${esc(key)}">${ICON_PLUS}Log update</button>` : ''}${actionButtons('workItem', key, 'work item ' + i.title)}</span>
      </div>
      <div class="item-details"${open ? '' : ' hidden'}>
        ${i.description ? `<p class="work-desc">${rich(i.description)}</p>` : ''}
        <div class="timeline">${i.timeline.length ? i.timeline.map(updateEntry).join('') : '<div class="muted">No updates have been logged yet.</div>'}</div>
      </div>
    </article>`;
  }

  function updateEntry(u) {
    return `<div class="entry${editing() ? ' editable' : ''}" style="--c:${STATUS_COLOR[statusKey(u.status)]}">${actionButtons('update', u.uid, `update of ${formatDate(u.date)}`)}<div class="entry-head"><strong><time datetime="${esc(u.start)}">${esc(stepRange(u))}</time></strong>${badge(u.status)}
      ${u.by ? `<span class="muted">· ${esc(u.by)}</span>` : ''}${u.progress !== null ? `<span class="muted">· ${esc(u.progress)}%</span>` : ''}</div>
      ${u.summary ? `<p>${rich(u.summary)}</p>` : ''}${u.notes ? `<p class="notes"><strong>Notes:</strong> ${rich(u.notes)}</p>` : ''}
      ${u.nextAction ? `<p class="next"><strong>Next action:</strong> ${rich(u.nextAction)}</p>` : ''}</div>`;
  }

  function recentPanel(p) {
    const all = p.updates.slice().sort(byDateDesc);
    const shown = state.recentAll ? all : all.slice(0, RECENT_SIZE);
    const entries = shown.map((u) => noteItem(u)).join('');
    return `<section class="panel recent" aria-labelledby="recentTitle">
      <div class="panel-head"><h3 id="recentTitle">Recent updates</h3><span class="count">${all.length}</span></div>
      ${all.length ? `<ol class="recent-list">${entries}</ol>` : '<p class="empty-note">No updates yet.</p>'}
      ${all.length > RECENT_SIZE ? `<button type="button" class="secondary small" data-recent-more>${state.recentAll ? 'Show fewer' : `Show all ${all.length}`}</button>` : ''}
    </section>`;
  }

  function setItemOpen(row, open) {
    const key = row.dataset.key;
    if (open) state.expanded.add(key); else state.expanded.delete(key);
    row.classList.toggle('open', open);
    row.querySelector('.item-details').hidden = !open;
    row.querySelector('[data-toggle]').setAttribute('aria-expanded', String(open));
  }

  /* ---------- forms and dialogs ---------- */
  let fieldSeq = 0;
  const field = (name, label, value, opts = {}) => {
    const id = `fld${(fieldSeq += 1)}`;
    return `<div class="${opts.full ? 'full' : ''}"><label for="${id}">${esc(label)}${opts.required ? ' *' : ''}</label>
      <input id="${id}" name="${name}" value="${esc(value || '')}" maxlength="${opts.max || 200}" ${opts.required ? 'required' : ''} placeholder="${esc(opts.placeholder || '')}"></div>`;
  };
  const area = (name, label, value, opts = {}) => {
    const id = `fld${(fieldSeq += 1)}`;
    return `<div class="full"><label for="${id}">${esc(label)}</label>
      <textarea id="${id}" name="${name}" maxlength="${opts.max || 3000}" placeholder="${esc(opts.placeholder || '')}">${esc(value || '')}</textarea></div>`;
  };
  const projectFields = (p = {}) => field('name', 'Project name', p.name, { required: true, max: 140, placeholder: 'e.g. Fairing aerodynamics' })
    + field('lead', 'Project lead', p.lead, { max: 120, placeholder: 'Who coordinates this project' })
    + projectStatusField(p)
    + area('objective', 'Objective / scope', p.objective, { max: 1500, placeholder: 'CFD study objective, component, or scenario to analyse' })
    + field('team', 'Team members', p.team, { max: 250, placeholder: 'Names separated by commas', full: true });
  // "Automatic" (empty value) = worked out from the work items; any other choice is saved as the project's "status"
  function projectStatusField(p) {
    const chosen = p.chosenStatus || '';
    const options = [['', p.autoStatus ? `Automatic · now ${p.autoStatus}` : 'Automatic', 'var(--pink)']]
      .concat(PROJECT_STATUSES.map((s) => [s, s, STATUS_COLOR[s] || 'var(--todo)']));
    const chips = options.map(([value, label, color]) => `<label class="chip" style="--c:${color}"><input type="radio" name="status" value="${esc(value)}"${value === chosen ? ' checked' : ''}><span>${value ? '<i></i>' : ''}${esc(label)}</span></label>`).join('');
    return `<fieldset class="full status-field"><legend>Project status</legend><div class="status-chips">${chips}</div>
      <p class="field-hint hint-after">Automatic works it out from the work items (for example Blocked as soon as one work item is blocked). Choose a status to show that one instead.</p></fieldset>`;
  }
  const subFields = (s = {}) => field('name', 'Subproject name', s.name, { required: true, max: 140, placeholder: 'e.g. Diffuser optimisation' })
    + field('lead', 'Lead', s.lead, { max: 120, placeholder: 'Name' })
    + area('objective', 'Objective / scope', s.objective, { max: 1500, placeholder: 'What will this workstream focus on?' });
  const itemFields = (i = {}) => field('title', 'Title', i.title, { required: true, max: 180, placeholder: 'e.g. Compare k-ω SST vs. realizable k-ε' })
    + field('assignedTo', 'Assigned to', i.assignedTo, { max: 120, placeholder: 'Name(s)' })
    + area('description', 'Description', i.description, { max: 2000, placeholder: 'Question to answer, case to simulate, or expected result' });

  function noteFields(n, sectionId) {
    const section = n ? n.section : (sectionId || BOARD_SECTIONS[0].id);
    const chips = BOARD_SECTIONS.map((sec, i) => `<label class="chip" style="--c:var(--pink)"><input type="radio" name="section" value="${sec.id}"${sec.id === section ? ' checked' : ''}${i === 0 ? ' required' : ''}><span>${esc(sec.name)}</span></label>`).join('');
    let by = n ? n.by : '';
    if (!n) { try { by = localStorage.getItem(BY_KEY) || ''; } catch (err) { by = ''; } }
    const id = (k) => `note-${k}-${(fieldSeq += 1)}`;
    const ids = { text: id('text'), date: id('date'), time: id('time'), by: id('by') };
    return `<fieldset class="full status-field"><legend>Section *</legend><div class="status-chips">${chips}</div></fieldset>`
      + field('title', 'Title', n ? n.title : '', { required: true, max: 160, full: true, placeholder: 'e.g. New queue rules on CFDHub · Weekly CFD meeting' })
      + `<div class="full"><label for="${ids.text}">Text</label><textarea id="${ids.text}" name="text" maxlength="4000" placeholder="Details, links, commands…">${esc(n ? n.text : '')}</textarea>
        <p class="field-hint hint-after">Line breaks and “- ” lists are kept · \`back-ticks\` mark a path or command (click it on the page to copy) · links become clickable</p></div>`
      + `<div><label for="${ids.date}">Date <span class="label-note">(meetings, deadlines)</span></label><input id="${ids.date}" name="date" type="date" value="${esc(n ? n.date : '')}"></div>`
      + `<div><label for="${ids.time}">Time</label><input id="${ids.time}" name="time" type="time" value="${esc(n ? n.time : '')}"></div>`
      + `<div><label for="${ids.by}">By</label><input id="${ids.by}" name="by" maxlength="120" value="${esc(by)}" placeholder="Your name" autocomplete="name"></div>`
      + `<div class="pin-field"><label class="check"><input type="checkbox" name="pinned"${n && n.pinned ? ' checked' : ''}> Pin at the top of its column</label></div>`
      + '<p class="field-hint full">Notes with a date in the past move to “past” automatically. Everyone who can open the dashboard sees the noticeboard, view-only visitors included: never write passwords here.</p>';
  }

  function savedBy() {
    try { return localStorage.getItem(BY_KEY) || ''; } catch (err) { return ''; }
  }
  // the asker's / replier's name: always required
  function byField(full) {
    const id = `q-by-${(fieldSeq += 1)}`;
    return `<div${full ? ' class="full"' : ''}><label for="${id}">Your name *</label><input id="${id}" name="by" maxlength="120" required value="${esc(savedBy())}" placeholder="First name and surname" autocomplete="name"></div>`;
  }
  function questionFields() {
    const id = (k) => `q-${k}-${(fieldSeq += 1)}`;
    const ids = { title: id('title'), text: id('text'), project: id('project') };
    const chips = QUESTION_TYPES.map((t, i) => `<label class="chip" style="--c:${t.color}"><input type="radio" name="type" value="${t.id}"${i === 0 ? ' checked required' : ''}><span><i></i>${esc(t.name)}</span></label>`).join('');
    const projects = state.projects.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
    return `<fieldset class="full status-field"><legend>Type *</legend><div class="status-chips">${chips}</div></fieldset>`
      + `<div class="full"><label for="${ids.title}">Subject *</label><input id="${ids.title}" name="title" maxlength="160" required placeholder="e.g. Pressure distribution of hull B at 25 kn · Run propeller P2 at J = 0.9"></div>`
      + `<div class="full"><label for="${ids.text}">Details</label><textarea id="${ids.text}" name="text" maxlength="4000" placeholder="What you would like to know or receive: which case or results, conditions, format, by when…"></textarea>
        <p class="field-hint hint-after">Line breaks and “- ” lists are kept · links become clickable</p></div>`
      + `<div><label for="${ids.project}">Project <span class="label-note">(optional)</span></label><select id="${ids.project}" name="project"><option value="">Not about one project</option>${projects}</select></div>`
      + byField(false)
      + '<p class="field-hint full">Your name is required, so the CFD team knows who is asking and whom to answer. Everyone who can open the dashboard can read questions and replies, view-only visitors included: never write passwords here.</p>';
  }
  function replyFields() {
    const id = `q-reply-${(fieldSeq += 1)}`;
    return `<div class="full"><label for="${id}">Reply *</label><textarea id="${id}" name="text" maxlength="4000" required placeholder="Your answer, or more details about the question"></textarea>
        <p class="field-hint hint-after">Line breaks and “- ” lists are kept · \`back-ticks\` mark a path or command · links become clickable</p></div>`
      + byField(false)
      + '<p class="field-hint full">Your name is required. Everyone who can open the dashboard can read the replies, view-only visitors included.</p>';
  }

  function formValues(form) {
    const values = {};
    new FormData(form).forEach((v, k) => { values[k] = String(v).trim(); });
    return values;
  }
  // "required" accepts a field that contains only spaces: check the trimmed value too.
  function requireText(form, name, message) {
    const input = form.elements[name];
    if (input && !input.value.trim()) {
      input.setCustomValidity(message);
      input.reportValidity();
      input.setCustomValidity('');
      return false;
    }
    return true;
  }

  function lookup(kind, ref) {
    if (kind === 'project') return state.projectsById.get(ref);
    if (kind === 'update') return state.updatesByUid.get(ref);
    if (kind === 'note') return state.notesById.get(ref);
    const [pid, id] = String(ref).split('/');
    const p = state.projectsById.get(pid);
    if (!p) return null;
    return kind === 'subproject' ? p.subsById.get(id) : p.itemsById.get(id);
  }

  // One dialog to create or edit a project, a subproject or a work item.
  let entity = null; // { kind, mode, target, parent }
  const KIND_NAME = { project: 'project', subproject: 'subproject', workItem: 'work item', note: 'note' };
  // kind 'question' (ask) and 'reply' (target = the question) are open to everyone, view-only visitors included
  function openEntityDialog(kind, mode, target, parent) {
    entity = { kind, mode, target, parent };
    $('editTitle').textContent = kind === 'question' ? 'Ask a question or make a request' : kind === 'reply' ? 'Reply'
      : `${mode === 'create' ? 'New' : 'Edit'} ${KIND_NAME[kind]}`;
    const context = kind === 'question' ? 'Questions and requests · the CFD team answers on the dashboard'
      : kind === 'reply' ? `${target.type.name}: ${target.title} (from ${target.by})`
      : kind === 'note' ? 'Noticeboard'
      : kind === 'subproject' && parent ? `in ${parent.name}`
      : kind === 'workItem' && parent ? `in ${parent.project.name} › ${parent.name}`
        : kind === 'workItem' && target ? `in ${target.project.name} › ${target.sub.name}`
          : kind === 'subproject' && target ? `in ${target.project.name}` : '';
    $('editContext').textContent = context;
    $('editFields').innerHTML = kind === 'question' ? questionFields() : kind === 'reply' ? replyFields()
      : kind === 'note' ? noteFields(target, parent)
      : kind === 'project' ? projectFields(target || {}) : kind === 'subproject' ? subFields(target || {}) : itemFields(target || {});
    $('editSubmit').textContent = kind === 'question' ? 'Send' : kind === 'reply' ? 'Send reply'
      : mode === 'create' ? (kind === 'note' ? 'Post note' : `Create ${KIND_NAME[kind]}`) : 'Save changes';
    $('editDialog').showModal();
    const first = $('editFields').querySelector('input:not([type="radio"]), textarea');
    if (first) first.focus();
  }
  async function onQuestionSubmit(form, kind, question) {
    if (kind === 'question' && !requireText(form, 'title', 'Please write the subject.')) return;
    if (kind === 'reply' && !requireText(form, 'text', 'Please write your reply.')) return;
    if (!requireText(form, 'by', 'Please write your name, so the CFD team knows who is writing.')) return;
    const f = formValues(form);
    try { localStorage.setItem(BY_KEY, f.by); } catch (err) { /* storage unavailable */ }
    const work = kind === 'question' ? () => act.addQuestion(f) : () => act.addReply(question, f);
    const message = kind === 'question' ? 'Sent. The CFD team will find it in “Questions and requests”.' : 'Reply sent.';
    if (await runSave($('editSubmit'), work, message)) $('editDialog').close();
  }
  async function onQuestionState(button) {
    const q = findQuestion(button.dataset.ref);
    const how = button.dataset.qState;
    if (!q) return;
    if (how === 'remove' && !window.confirm(`Remove "${q.title}" (from ${q.by}) from the dashboard?\n\n(It is closed as “not planned” in the issues of the data repository on GitHub, where it can still be read and reopened.)`)) return;
    await runSave(button, () => act.setQuestionState(q, how), how === 'done' ? 'Marked as done.' : how === 'reopen' ? 'Reopened.' : 'Removed from the dashboard.');
  }
  async function onEntitySubmit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!entity || !form.reportValidity()) return;
    const { kind, mode, target, parent } = entity;
    if (kind === 'question' || kind === 'reply') { await onQuestionSubmit(form, kind, target); return; }
    const titled = kind === 'workItem' || kind === 'note';
    if (!requireText(form, titled ? 'title' : 'name', 'Please fill in this field.')) return;
    const f = formValues(form);
    const name = titled ? f.title : f.name;
    if (kind === 'note') {
      if (f.time && !f.date) { const t = form.elements.time; t.setCustomValidity('Give a date too, or leave the time empty.'); t.reportValidity(); t.setCustomValidity(''); return; }
      try { if (f.by) localStorage.setItem(BY_KEY, f.by); } catch (err) { /* storage unavailable */ }
    }
    let createdProject = '';
    let work;
    if (kind === 'note') {
      work = mode === 'create' ? () => act.addNote(f) : () => act.editNote(target, f);
    } else if (mode === 'create') {
      work = kind === 'project' ? async () => { createdProject = await act.addProject(f); }
        : kind === 'subproject' ? () => act.addSubproject(parent, f)
          : () => act.addWorkItem(parent, f);
    } else {
      work = kind === 'project' ? () => act.editProject(target, f)
        : kind === 'subproject' ? () => act.editSubproject(target, f)
          : () => act.editWorkItem(target, f);
    }
    const message = mode === 'create' ? (kind === 'note' ? `Note "${name}" posted.` : `${KIND_NAME[kind][0].toUpperCase()}${KIND_NAME[kind].slice(1)} "${name}" created.`) : 'Changes saved.';
    if (await runSave($('editSubmit'), work, message)) {
      $('editDialog').close();
      if (createdProject) location.hash = projectHref(createdProject);
    }
  }

  // The update dialog: opened on one work item, or on a project with a work item selector.
  let dialogItem = null;
  let dialogUpdate = null;
  let dialogProject = null;
  function setUpdateDefaults(item) {
    const f = $('updateForm').elements;
    f.status.value = item.status === 'To do' || !ITEM_STATUSES.includes(item.status) ? 'In progress' : item.status;
    f.progress.value = Number.isFinite(item.progress) ? item.progress : ''; // starts from the current progress
    syncProgressRange();
  }
  // the slider and the number box show the same progress; an empty box = no progress given (slider dimmed)
  function syncProgressRange() {
    const box = $('fProgress');
    const range = $('fProgressRange');
    const n = Number(box.value);
    range.value = box.value.trim() !== '' && Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0;
    range.classList.toggle('unset', box.value.trim() === '');
  }
  function statusChips() {
    return ITEM_STATUSES.map((s) => `<label class="chip" style="--c:${STATUS_COLOR[s]}"><input type="radio" name="status" value="${esc(s)}"${s === ITEM_STATUSES[0] ? ' required' : ''}><span><i></i>${esc(s)}</span></label>`).join('');
  }
  function openUpdateDialog(item, update, project) {
    dialogItem = item;
    dialogUpdate = update || null;
    dialogProject = project || null;
    const form = $('updateForm');
    form.reset();
    const f = form.elements;
    const chooser = $('fItem');
    $('fItemRow').hidden = !project;
    chooser.disabled = !project;
    if (project) {
      chooser.innerHTML = project.subprojects.filter((s) => s.items.length).map((s) => `<optgroup label="${esc(s.name)}">${s.items.map((i) => `<option value="${esc(i.id)}">${esc(i.title)}</option>`).join('')}</optgroup>`).join('');
      chooser.value = item.id;
    }
    $('updateDialogTitle').textContent = update ? 'Edit update' : 'Log an update';
    $('updateContext').textContent = project ? project.name : `${item.project.name} › ${item.sub.name} › ${item.title}`;
    $('updateSubmit').textContent = update ? 'Save changes' : 'Save update';
    if (update) {
      f.start.value = update.start;
      f.end.value = update.end || '';
      f.status.value = ITEM_STATUSES.includes(update.status) ? update.status : 'In progress';
      f.summary.value = update.summary;
      f.progress.value = update.progress === null ? '' : update.progress;
      syncProgressRange();
      f.by.value = update.by;
      f.nextAction.value = update.nextAction;
      f.notes.value = update.notes;
    } else {
      f.start.value = todayIso();
      f.end.value = '';
      setUpdateDefaults(item);
      try { f.by.value = localStorage.getItem(BY_KEY) || ''; } catch (err) { /* storage unavailable */ }
    }
    $('updateDialog').showModal();
    (project ? chooser : f.summary).focus();
  }
  async function onUpdateSubmit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!dialogItem || !form.reportValidity()) return;
    const f = form.elements;
    const item = dialogProject ? dialogProject.itemsById.get($('fItem').value) : dialogItem;
    if (!item) return;
    const u = {
      start: f.start.value, end: f.end.value || null, workItem: item.id, by: f.by.value.trim(), status: f.status.value,
      progress: f.progress.value.trim() === '' ? null : Number(f.progress.value),
      summary: f.summary.value.trim(), nextAction: f.nextAction.value.trim(), notes: f.notes.value.trim()
    };
    if (!isValidDate(u.start)) { f.start.setCustomValidity('Choose a valid start date.'); f.start.reportValidity(); f.start.setCustomValidity(''); return; }
    if (u.end !== null && (!isValidDate(u.end) || u.end < u.start)) {
      f.end.setCustomValidity('The end cannot be before the start.'); f.end.reportValidity(); f.end.setCustomValidity(''); return;
    }
    if (u.end === null && DONE.includes(u.status)) u.end = u.start; // completed step without an end: reference date, to correct later
    if (!requireText(form, 'summary', 'Describe the update.')) return;
    if (u.progress !== null && !(Number.isFinite(u.progress) && u.progress >= 0 && u.progress <= 100)) {
      f.progress.setCustomValidity('Use a number from 0 to 100.'); f.progress.reportValidity(); f.progress.setCustomValidity(''); return;
    }
    try { if (u.by) localStorage.setItem(BY_KEY, u.by); } catch (err) { /* storage unavailable */ }
    const old = dialogUpdate;
    const work = old ? () => act.editUpdate(old, u) : () => act.addUpdate(item, u);
    if (await runSave($('updateSubmit'), work, old ? 'Update changed.' : 'Update saved.')) $('updateDialog').close();
  }

  async function onDelete(button) {
    const kind = button.dataset.delete;
    const target = lookup(kind, button.dataset.ref);
    if (!target) return;
    const questions = {
      project: `Delete the project "${target.name}"?\nThis also deletes all its subprojects, work items and updates.`,
      subproject: `Delete the subproject "${target.name}"?\nThis also deletes its work items and their updates.`,
      workItem: `Delete the work item "${target.title}"?\nIts update history is deleted too.`,
      note: `Delete the note "${target.title}" from the noticeboard?`,
      update: `Delete the update of ${formatDate(target.date)}${target.summary ? ` ("${target.summary.slice(0, 60)}")` : ''}?`
    };
    if (!window.confirm(`${questions[kind]}\n\n(It can still be recovered later from the history of the data repository on GitHub.)`)) return;
    const work = { project: () => act.deleteProject(target), subproject: () => act.deleteSubproject(target), workItem: () => act.deleteWorkItem(target), update: () => act.deleteUpdate(target), note: () => act.deleteNote(target) }[kind];
    const ok = await runSave(button, work, 'Deleted.');
    if (ok && kind === 'project' && state.route.projectId === target.id) location.hash = '#/';
  }

  /* ---------- connect / sign out ---------- */
  // where: 'team' (token form) or 'view' (password form) = the form that shows the message
  function showConnect(message, where) {
    $('loading').hidden = true;
    $('dashboard').hidden = true;
    $('connectPanel').hidden = false;
    $('connectError').textContent = where === 'view' ? '' : (message || '');
    $('viewError').textContent = where === 'view' ? (message || '') : '';
  }
  function clearData() {
    state.site = null; state.board = null; state.files = new Map(); state.loadProblems = []; state.boardPast = new Set(); state.lastChange = null;
    state.questions = { ok: false, items: [], problem: '' };
    rebuild();
    state.problems = [];
    state.expanded = new Set();
    ['alerts', 'activeList', 'projectGrid', 'projectsActions', 'projectView', 'statusLegend', 'account', 'headerMeta'].forEach((id) => { $(id).innerHTML = ''; });
    ['attentionList', 'attentionCount', 'crumbs', 'board'].forEach((id) => { $(id).innerHTML = ''; });
    $('statTotal').textContent = '0';
    state.attentionAll = false; state.recentAll = false;
    $('statusRing').style.background = '';
    document.title = BASE_TITLE;
  }
  async function connectWith(token, remember, viewer) {
    state.token = token;
    state.viewer = Boolean(viewer);
    $('connectPanel').hidden = true;
    $('loading').hidden = false;
    let repo;
    try {
      repo = await api('GET', repoUrl());
    } catch (err) {
      state.token = ''; state.viewer = false;
      if (err instanceof ApiError && [401, 403, 404].includes(err.status)) clearToken();
      if (viewer && err instanceof ApiError && [401, 403, 404].includes(err.status)) {
        return showConnect('The password is right, but view-only access is not working at the moment (it may have expired or been switched off). Please tell the CFD team.', 'view');
      }
      if (err instanceof ApiError && err.status === 401) return showConnect('GitHub did not accept this token: check that you copied all of it and that it has not expired.');
      if (err instanceof ApiError && (err.status === 403 || err.status === 404)) return showConnect(`This token cannot see the repository ${CONFIG.dataRepository}. Create it with access to that repository, and make sure you are a collaborator.`);
      return showConnect(errorText(err), viewer ? 'view' : 'team');
    }
    storeToken(token, remember, viewer);
    // the view-only token's account is the repository owner's: never show it, and never offer editing
    state.canEdit = !viewer && Boolean(repo && repo.permissions && repo.permissions.push);
    state.login = '';
    if (!viewer) { try { const me = await api('GET', '/user'); state.login = (me && me.login) || ''; } catch (err) { state.login = ''; } }
    $('loading').hidden = true;
    $('connectPanel').hidden = true;
    $('dashboard').hidden = false;
    try {
      await loadAll();
      onRouteChange();
    } catch (err) {
      renderAccount();
      $('alerts').innerHTML = `<div class="alert error" role="alert"><h2>${err instanceof ApiError ? 'The project data could not be loaded' : 'The page could not be shown'}</h2><p>${esc(errorText(err))}</p>
        ${viewer || !(err instanceof ApiError) ? '' : `<p>The data must be in <code>${esc(SITE_PATH)}</code> and <code>data/projects/</code> of ${esc(CONFIG.dataRepository)} (branch ${esc(CONFIG.branch)}).</p>`}</div>`;
    }
  }
  async function onViewSubmit(event) {
    event.preventDefault();
    const input = $('viewPassword');
    const button = $('viewSubmit');
    if (!input.value || button.disabled) return;
    button.disabled = true;
    button.textContent = 'Checking…';
    $('viewError').textContent = '';
    const token = await openViewToken(input.value);
    button.disabled = false;
    button.textContent = 'View the dashboard';
    if (!token) { $('viewError').textContent = 'Wrong password.'; input.select(); return; }
    input.value = '';
    connectWith(token, $('rememberView').checked, true);
  }
  function signOut() {
    const wasViewer = state.viewer;
    clearToken();
    state.token = ''; state.login = ''; state.canEdit = false; state.viewer = false;
    clearData();
    if (wasViewer) showConnect('You are signed out.', 'view');
    else showConnect('You are signed out. Your token has been removed from this browser.');
  }

  /* ---------- view-only access setup (team members) ---------- */
  // owner/name of the repository that publishes this page, when it can be told from the address (owner.github.io/name/)
  function dashboardRepository() {
    const host = location.hostname.toLowerCase();
    if (!host.endsWith('.github.io')) return '';
    const owner = host.slice(0, -'.github.io'.length);
    const first = location.pathname.split('/').filter(Boolean)[0];
    return first && first !== 'index.html' ? `${owner}/${first}` : `${owner}/${host}`;
  }
  function openViewAccessDialog() {
    const form = $('viewAccessForm');
    form.reset();
    $('vaError').textContent = '';
    $('vaWarn').hidden = true;
    $('vaResult').hidden = true;
    $('vaOutput').value = '';
    $('vaSubmit').hidden = false;
    $('vaOwner').textContent = CONFIG.dataRepository.split('/')[0];
    $('vaRepo').textContent = CONFIG.dataRepository;
    $('vaState').innerHTML = VIEW_ACCESS
      ? '<span class="badge green">On</span> View-only access is switched on. Generating again replaces the current password.'
      : '<span class="badge">Off</span> View-only access is switched off: the sign-in page shows only the token form.';
    const repo = dashboardRepository();
    $('vaFileLink').innerHTML = repo
      ? `<a href="https://github.com/${esc(repo)}/edit/main/view-access.js" target="_blank" rel="noopener"><code>view-access.js</code> of ${esc(repo)}</a>`
      : '<code>view-access.js</code> of the dashboard repository';
    $('vaEdit').hidden = !repo;
    if (repo) $('vaEdit').href = `https://github.com/${repo}/edit/main/view-access.js`;
    $('viewAccessDialog').showModal();
    $('vaToken').focus();
  }
  // The token must read the data and must NOT be able to write: otherwise anyone with the password could change it.
  async function checkViewToken(token) {
    if (/^gh[po]_/.test(token)) throw new UserError('This is a classic token: classic tokens can always change private repositories. Create a fine-grained token (it starts with github_pat_) with Contents: Read-only and Issues: Read and write, nothing else.');
    try {
      await apiWith(token, 'GET', repoUrl());
      await apiWith(token, 'GET', `${repoUrl()}/contents/${encodePath(SITE_PATH)}?ref=${encodeURIComponent(CONFIG.branch)}`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) throw new UserError('GitHub did not accept this token: check that you copied all of it and that it has not expired.');
      if (err instanceof ApiError && (err.status === 403 || err.status === 404)) throw new UserError(`This token cannot read ${CONFIG.dataRepository}. Under Repository access choose that repository, and give Contents the access Read-only.`);
      throw err;
    }
    // Write test that cannot change anything: create a branch pointing to a commit that does not exist.
    // A token that can write gets 422 (no such commit); a read-only token gets 403 (not allowed).
    try {
      await apiWith(token, 'POST', `${repoUrl()}/git/refs`, { ref: `refs/heads/view-access-check-${Date.now()}`, sha: '0'.repeat(40) });
    } catch (err) {
      if (err instanceof ApiError && (err.status === 403 || err.status === 404)) return;
      if (err instanceof ApiError && err.status === 422) throw new UserError('This token can CHANGE the data, so it cannot be used for view-only access. Create a new fine-grained token with Contents: Read-only and Issues: Read and write, nothing else.');
      throw err;
    }
    throw new UserError('This token can CHANGE the data, so it cannot be used for view-only access. Create a new fine-grained token with Contents: Read-only and Issues: Read and write, nothing else.');
  }
  // Can view-only visitors post in "Questions and requests"? Test that cannot create anything: a question without a
  // title. A token allowed to open issues gets 422 (title missing); one without the Issues permission gets 403/404.
  // Returns true / false, or null when it cannot be told.
  async function viewTokenCanAsk(token) {
    try {
      await apiWith(token, 'POST', `${repoUrl()}/issues`, {});
      return true;
    } catch (err) {
      if (!(err instanceof ApiError)) return null;
      if (err.status === 422) return true;
      if ([403, 404, 410].includes(err.status)) return false;
      return null;
    }
  }
  async function onViewAccessSubmit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const token = $('vaToken').value.trim();
    const pass = $('vaPass').value;
    $('vaError').textContent = '';
    if (!form.reportValidity()) return;
    if (pass.length < VIEW_MIN_PASSWORD) { $('vaError').textContent = `The password needs at least ${VIEW_MIN_PASSWORD} characters.`; return; }
    if (pass !== $('vaPass2').value) { $('vaError').textContent = 'The two passwords are different.'; return; }
    const button = $('vaSubmit');
    button.disabled = true;
    button.textContent = 'Checking the token…';
    try {
      await checkViewToken(token);
      const canAsk = await viewTokenCanAsk(token);
      button.textContent = 'Encrypting…';
      const sealed = await sealViewToken(token, pass);
      $('vaOutput').value = [
        `// View-only access for colleagues of other departments: ON (generated on ${todayIso()}). Do not edit by hand.`,
        '// It contains a GitHub token that can READ the data repository (and post questions in its issues), encrypted with the viewers\' password.',
        '// To change the password, generate it again from the dashboard (footer → "View-only access").',
        '// To switch it off: delete the token in GitHub settings, and put back: window.CFD_VIEW_ACCESS = null;',
        `window.CFD_VIEW_ACCESS = ${JSON.stringify(sealed, null, 2)};`,
        ''
      ].join('\n');
      $('vaWarn').hidden = canAsk !== false; // works, but viewers will not be able to ask questions
      $('vaResult').hidden = false;
      $('vaSubmit').hidden = true;
      $('vaToken').value = ''; $('vaPass').value = ''; $('vaPass2').value = '';
      $('vaOutput').focus();
      $('vaOutput').select();
    } catch (err) {
      $('vaError').textContent = errorText(err);
    }
    button.disabled = false;
    button.textContent = 'Generate';
  }
  async function copyViewAccess() {
    const output = $('vaOutput');
    try { await navigator.clipboard.writeText(output.value); }
    catch (err) { output.select(); document.execCommand('copy'); }
    toast('Copied. Now paste it into view-access.js on GitHub and commit.', 'ok');
  }

  function onDocumentClick(event) {
    const t = event.target;
    const toggle = t.closest('[data-toggle]');
    if (toggle) {
      const row = toggle.closest('.item-row');
      if (row) setItemOpen(row, !row.classList.contains('open'));
      return;
    }
    const filter = t.closest('[data-filter]');
    if (filter) { state.itemFilter = filter.dataset.filter; render(); return; }
    if (t.closest('[data-recent-more]')) { state.recentAll = !state.recentAll; render(); return; }
    const more = t.closest('[data-more]');
    if (more) {
      const paragraph = more.previousElementSibling;
      const open = !paragraph.classList.contains('expanded');
      paragraph.classList.toggle('expanded', open);
      more.textContent = open ? 'less' : 'more';
      more.setAttribute('aria-expanded', String(open));
      return;
    }
    const code = t.closest('code.copyable');
    if (code) { copyText(code.textContent); return; }
    if (t.closest('#editToggle')) { setEditMode(!state.editMode); return; }
    if (t.closest('[data-attention-more]')) { state.attentionAll = !state.attentionAll; renderAttention(); return; }
    const past = t.closest('[data-board-past]');
    if (past) {
      const id = past.dataset.boardPast;
      if (state.boardPast.has(id)) state.boardPast.delete(id); else state.boardPast.add(id);
      renderBoard();
      return;
    }
    if (t.closest('#signOut')) { signOut(); return; }
    if (t.closest('#viewAccessOpen')) { openViewAccessDialog(); return; }
    // asking and replying: everyone, view-only visitors included, without edit mode
    if (t.closest('[data-ask]')) { if (!state.busy && state.questions.ok) openEntityDialog('question', 'create'); return; }
    const reply = t.closest('[data-reply]');
    if (reply) { const q = findQuestion(reply.dataset.reply); if (q && !state.busy) openEntityDialog('reply', 'create', q); return; }
    // every button that changes something works only in edit mode (and not while a save is running)
    if ((state.busy || !editing()) && t.closest('[data-create],[data-log],[data-log-project],[data-edit],[data-delete],[data-q-state]')) return;
    const questionState = t.closest('[data-q-state]');
    if (questionState) { onQuestionState(questionState); return; }
    const create = t.closest('[data-create]');
    if (create) {
      const kind = create.dataset.create;
      const p = state.projectsById.get(create.dataset.project);
      if (kind === 'note') openEntityDialog('note', 'create', null, create.dataset.section);
      else if (kind === 'project') openEntityDialog('project', 'create');
      else if (kind === 'subproject' && p) openEntityDialog('subproject', 'create', null, p);
      else if (kind === 'workItem' && p && p.subsById.get(create.dataset.sub)) openEntityDialog('workItem', 'create', null, p.subsById.get(create.dataset.sub));
      return;
    }
    const logProject = t.closest('[data-log-project]');
    if (logProject) {
      const p = state.projectsById.get(logProject.dataset.logProject);
      if (p && p.items.length) openUpdateDialog(p.items.find((i) => !DONE.includes(i.status)) || p.items[0], null, p);
      return;
    }
    const log = t.closest('[data-log]');
    if (log) { const item = lookup('workItem', log.dataset.log); if (item) openUpdateDialog(item); return; }
    const edit = t.closest('[data-edit]');
    if (edit) {
      const target = lookup(edit.dataset.edit, edit.dataset.ref);
      if (!target) return;
      if (edit.dataset.edit === 'update') openUpdateDialog(target.item, target);
      else openEntityDialog(edit.dataset.edit, 'edit', target);
      return;
    }
    const del = t.closest('[data-delete]');
    if (del) { onDelete(del); return; }
    // clicking a link to the work item that is already in the address: open and show it again
    const link = t.closest('a[href^="#/project/"]');
    if (link && link.getAttribute('href') === location.hash) {
      event.preventDefault();
      const r = parseRoute();
      if (r.itemId) focusItem(r.projectId, r.itemId);
    }
  }

  function bindStaticEvents() {
    $('connectForm').addEventListener('submit', (event) => {
      event.preventDefault();
      const token = $('tokenInput').value.trim();
      if (!token) return;
      $('tokenInput').value = '';
      connectWith(token, $('rememberToken').checked);
    });
    $('viewForm').addEventListener('submit', onViewSubmit);
    $('viewAccessForm').addEventListener('submit', onViewAccessSubmit);
    $('vaCopy').addEventListener('click', copyViewAccess);
    $('updateForm').addEventListener('submit', onUpdateSubmit);
    $('fStatusChips').innerHTML = statusChips();
    $('fStatusChips').addEventListener('change', () => {
      // a finished work item is at 100%
      if (DONE.includes($('updateForm').elements.status.value)) { $('fProgress').value = 100; syncProgressRange(); }
    });
    $('fProgressRange').addEventListener('input', () => { $('fProgress').value = $('fProgressRange').value; syncProgressRange(); });
    $('fProgress').addEventListener('input', syncProgressRange);
    $('editForm').addEventListener('submit', onEntitySubmit);
    $('fItem').addEventListener('change', () => {
      const item = dialogProject && dialogProject.itemsById.get($('fItem').value);
      if (item && !dialogUpdate) { dialogItem = item; setUpdateDefaults(item); }
    });
    ['updateDialog', 'editDialog', 'viewAccessDialog'].forEach((id) => {
      const dialog = $(id);
      dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
      dialog.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => dialog.close()));
    });
    document.addEventListener('click', onDocumentClick);
    window.addEventListener('hashchange', () => { if (state.token && !$('dashboard').hidden) onRouteChange(); });
  }

  function init() {
    try { state.editMode = localStorage.getItem(EDIT_KEY) === '1'; } catch (err) { state.editMode = false; }
    bindStaticEvents();
    $('repoName').textContent = CONFIG.dataRepository || '(not set)';
    if (!/^[\w.-]+\/[\w.-]+$/.test(CONFIG.dataRepository)) {
      showConnect('config.js: "dataRepository" must look like "owner/repository-name".');
      $('connectForm').querySelector('button').disabled = true;
      return;
    }
    const viewable = Boolean(VIEW_ACCESS) && canCrypt();
    $('viewOption').hidden = !viewable;
    $('teamTitle').hidden = !viewable;
    $('tokenHelp').open = !viewable; // with two ways to sign in, keep the page short
    const saved = readToken();
    if (saved.token && saved.viewer && (!viewable || saved.stamp !== viewStamp())) {
      clearToken(); // the password was changed or view-only access was switched off
      showConnect(viewable ? 'The view-only password has changed: please enter the new one.' : '', 'view');
    } else if (saved.token) connectWith(saved.token, saved.remember, saved.viewer);
    else showConnect('');
  }

  // Handy for debugging from the browser console (e.g. CFD.state.items).
  window.CFD = { state, deriveItem, projectStatus, formatDate, rich, esc, slugify, validateProjectData, itemPct, avgPct };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
