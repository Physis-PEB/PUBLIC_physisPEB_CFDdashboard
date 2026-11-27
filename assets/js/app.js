/* Physis PEB · CFD Projects: team dashboard (published with GitHub Pages)

   This page contains NO project data. After a team member connects with their GitHub access token, it
   reads data/site.json and data/projects/<id>.json from the PRIVATE data repository named in config.js,
   through the GitHub REST API, and saves every change there as a normal commit made by that member.
   The token is kept only in the member's browser and is sent only to GitHub.

   Status rules (same as the original Google Apps Script tracker):
   - a work item's status is the status of its latest update (by date; for the same date, the one later
     in the file wins), its progress is the latest update that has a number, its next action comes from
     the latest update. A work item without updates is "To do".
   - a project's status is derived from its work items. */
(function () {
  'use strict';

  const CONFIG = Object.assign({ dataRepository: '', branch: 'main', apiBase: 'https://api.github.com' }, window.CFD_CONFIG || {});

  // Keep in sync with tools/validate_data.py in the data repository
  const ITEM_STATUSES = ['To do', 'In progress', 'On hold', 'Blocked', 'Completed', 'Extended'];
  const STATUS_COLOR = {
    'To do': 'var(--todo)', 'In progress': 'var(--pink)', 'On hold': 'var(--amber)',
    'Blocked': 'var(--red)', 'Completed': 'var(--green)', 'Extended': 'var(--blue)'
  };
  const STATUS_CLASS = {
    'In progress': 'pink', 'On hold': 'amber', 'Blocked': 'red', 'Completed': 'green', 'Extended': 'blue'
  };
  const DONE = ['Completed', 'Extended'];
  const ACTIVE = ['To do', 'In progress', 'On hold'];
  const FEED_SIZE = 8;
  const TOKEN_KEY = 'physis-cfd:token';
  const BY_KEY = 'physis-cfd:by';
  const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
  const SITE_PATH = 'data/site.json';
  const projectPath = (id) => `data/projects/${id}.json`;

  const state = {
    token: '', login: '', canEdit: false,
    site: null,               // { data, sha } of data/site.json
    files: new Map(),         // project id -> { data, sha }
    loadProblems: [], problems: [],
    projects: [], items: [], updates: [],
    projectsById: new Map(), itemsByAnchor: new Map(), updatesByUid: new Map(),
    busy: false, feedAll: false
  };
  const $ = (id) => document.getElementById(id);

  /* ---------- small helpers ---------- */
  const esc = (value) => String(value == null ? '' : value)
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const text = (v) => (typeof v === 'string' ? v.trim() : (v == null ? '' : String(v).trim()));
  const list = (v) => (Array.isArray(v) ? v : []);
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const statusKey = (status) => (ITEM_STATUSES.includes(status) ? status : 'To do');
  const badge = (status) => `<span class="badge ${STATUS_CLASS[status] || ''}">${esc(status)}</span>`;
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
  // Escape, then turn http(s) links into clickable anchors.
  function rich(value) {
    return esc(value).replace(/https?:\/\/(?:(?!&(?:lt|gt|quot|#39);)[^\s])+/g, (url) => {
      const trail = /[.,;:!?)\]]+$/.exec(url);
      const cut = trail ? trail[0] : '';
      const href = cut ? url.slice(0, -cut.length) : url;
      return `<a href="${href}" target="_blank" rel="noopener noreferrer">${href}</a>${cut}`;
    });
  }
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

  const projectAnchor = (p) => `prj--${p.id}`;
  const subAnchor = (s) => `prj--${s.project.id}--${s.id}`;
  const itemAnchor = (i) => `wi--${i.project.id}--${i.id}`;
  const anchorHref = (anchor) => '#' + encodeURIComponent(anchor);
  const githubUrl = (path) => `https://github.com/${CONFIG.dataRepository}/blob/${encodeURIComponent(CONFIG.branch)}/${path}`;

  const ICON_EDIT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z"/></svg>';
  const ICON_DELETE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6m4-6v6M5 7l1 14h12l1-14M9 7V4h6v3"/></svg>';
  const ICON_PLUS = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';

  /* ---------- errors ---------- */
  class ApiError extends Error { constructor(status, message) { super(message); this.status = status; } }
  class UserError extends Error {}

  function errorText(err) {
    if (err instanceof UserError) return err.message;
    if (err instanceof ApiError) {
      if (!err.status) return err.message;
      if (err.status === 401) return 'GitHub did not accept your token (mistyped, expired or revoked). Sign out and connect again with a valid token.';
      if (err.status === 403 && /rate limit/i.test(err.message)) return 'GitHub limits how many requests can be made per hour. Wait a few minutes and try again.';
      if (err.status === 403) return `Your token is not allowed to do this. It needs access to ${CONFIG.dataRepository} with the "Contents: Read and write" permission.`;
      if (err.status === 404) return `GitHub could not find this in ${CONFIG.dataRepository}. Check that your token has access to that repository.`;
      if (err.status === 409) return 'Someone else changed the same file at the same moment. Please try again.';
      return `GitHub answered: ${err.message}`;
    }
    if (err instanceof TypeError) return 'Could not reach GitHub. Check your internet connection and try again.';
    return err && err.message ? err.message : String(err);
  }

  /* ---------- GitHub API ---------- */
  const encodePath = (path) => path.split('/').map(encodeURIComponent).join('/');
  const repoUrl = () => '/repos/' + encodePath(CONFIG.dataRepository);

  async function api(method, path, body) {
    const headers = { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + state.token };
    if (body) headers['Content-Type'] = 'application/json';
    const response = await fetch(CONFIG.apiBase.replace(/\/+$/, '') + path, {
      method, headers, cache: 'no-store', body: body ? JSON.stringify(body) : undefined
    });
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
  function readToken() {
    try {
      const saved = localStorage.getItem(TOKEN_KEY);
      if (saved) return { token: saved, remember: true };
      const session = sessionStorage.getItem(TOKEN_KEY);
      if (session) return { token: session, remember: false };
    } catch (err) { /* storage unavailable */ }
    return { token: '', remember: false };
  }
  function storeToken(token, remember) {
    try {
      localStorage.removeItem(TOKEN_KEY);
      sessionStorage.removeItem(TOKEN_KEY);
      (remember ? localStorage : sessionStorage).setItem(TOKEN_KEY, token);
    } catch (err) { /* storage unavailable: the token lasts until the page is closed */ }
  }
  function clearToken() {
    try { localStorage.removeItem(TOKEN_KEY); sessionStorage.removeItem(TOKEN_KEY); } catch (err) { /* ignore */ }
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
    const site = await readJson(SITE_PATH);
    const ids = (() => { state.site = site; return siteProjectIds(false); })();
    const results = await Promise.allSettled(ids.map((id) => readJson(projectPath(id))));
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
    state.files = files;
    state.loadProblems = loadProblems;
    rebuild();
  }

  function rebuild() {
    state.problems = state.loadProblems.slice();
    state.projects = []; state.items = []; state.updates = [];
    state.projectsById = new Map(); state.itemsByAnchor = new Map(); state.updatesByUid = new Map();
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
  }

  function normalizeProject(fileId, raw, order) {
    const file = projectPath(fileId);
    if (!isObject(raw)) { problem(file, 'the file must contain one project object { ... }.'); return null; }
    if (raw.id !== fileId) problem(file, `"id" is ${JSON.stringify(raw.id)} but must be "${fileId}" (the file name).`);
    const project = {
      id: fileId, file, order, name: text(raw.name) || fileId, objective: text(raw.objective),
      lead: text(raw.lead), team: text(raw.team), subprojects: [], items: [], updates: [], itemsById: new Map(), subsById: new Map()
    };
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
      const date = text(rawUpdate.date);
      if (!isValidDate(date)) { problem(file, `${where}: "date" ${JSON.stringify(rawUpdate.date)} must look like "2026-11-27". The update was skipped.`); return; }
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
        uid: `${fileId}/${ui}`, index: ui, raw: rawUpdate, date, item, project, status, progress, by: text(rawUpdate.by),
        summary: text(rawUpdate.summary), nextAction: text(rawUpdate.nextAction), notes: text(rawUpdate.notes)
      };
      if (!update.summary) problem(file, `${where} (${date}): "summary" is empty.`);
      item.history.push(update);
      project.updates.push(update);
      state.updatesByUid.set(update.uid, update);
    });
    project.items.forEach(deriveItem);
    project.status = projectStatus(project.items);
    project.lastDate = project.updates.reduce((max, u) => (u.date > max ? u.date : max), '');
    project.items.forEach((item) => state.itemsByAnchor.set(itemAnchor(item), item));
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
    const completed = ordered.filter((u) => u.status === 'Completed');
    item.end = DONE.includes(item.status) && completed.length ? completed[completed.length - 1].date : '';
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

  /* ---------- checks before saving (same rules as tools/validate_data.py) ---------- */
  function validateProjectData(fileId, d) {
    const errs = [];
    if (!isObject(d)) return ['the file must contain one project object'];
    if (d.id !== fileId) errs.push(`"id" must be "${fileId}"`);
    if (!text(d.name)) errs.push('the project needs a name');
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
      const where = `the update of ${text(u.date)} "${text(u.summary).slice(0, 40)}"`;
      if (!isValidDate(text(u.date))) errs.push(`${where} has an invalid date`);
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
    const out = { id: d.id, name: d.name, objective: d.objective === undefined ? '' : d.objective, lead: d.lead === undefined ? '' : d.lead, team: d.team === undefined ? '' : d.team };
    Object.keys(d).forEach((k) => { if (!['id', 'name', 'objective', 'lead', 'team', 'subprojects', 'updates'].includes(k)) out[k] = d[k]; });
    out.subprojects = d.subprojects === undefined ? [] : d.subprojects;
    out.updates = d.updates === undefined ? [] : d.updates;
    return out;
  }

  /* ---------- saving ---------- */
  // Re-reads the latest version of the file right before saving, so a teammate's change is never overwritten.
  async function saveJson(path, validate, canon, mutate, message) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const fresh = await readJson(path);
      const before = validate(fresh.data);
      const next = canon(mutate(clone(fresh.data)));
      const added = newErrors(before, validate(next));
      if (added.length) throw new UserError(`Not saved: this change would make ${path} invalid (${added[0]}).`);
      try {
        await writeJson(path, next, fresh.sha, message);
        return;
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) continue; // the file changed meanwhile: retry on the new version
        throw err;
      }
    }
    throw new UserError('Someone else is saving changes to the same project right now. Please try again in a moment.');
  }
  const saveProject = (id, mutate, message) => saveJson(projectPath(id), (d) => validateProjectData(id, d), canonProject, mutate, message);
  const saveSite = (mutate, message) => saveJson(SITE_PATH, validateSiteData, (d) => d, mutate, message);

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
    async addProject(f) {
      const site = await readJson(SITE_PATH);
      const taken = new Set(list(site.data && site.data.projects));
      let id = uniqueId(f.name, taken);
      for (let n = 0; n < 50; n += 1) { // never overwrite an existing (unlisted) file
        try { await readFile(projectPath(id)); taken.add(id); id = uniqueId(f.name, taken); }
        catch (err) { if (err instanceof ApiError && err.status === 404) break; throw err; }
      }
      const data = canonProject({ id, name: f.name, objective: f.objective, lead: f.lead, team: f.team, subprojects: [], updates: [] });
      await writeJson(projectPath(id), data, '', `Add project "${f.name}" (dashboard)`);
      await saveSite((s) => { s.projects = list(s.projects).filter((x) => x !== id).concat(id); return s; }, `Show project "${f.name}" on the dashboard`);
    },
    editProject: (p, f) => saveProject(p.id, (d) => Object.assign(d, { name: f.name, lead: f.lead, objective: f.objective, team: f.team }), `Edit project "${f.name}" (dashboard)`),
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
      d.updates.push(u);
      return d;
    }, `Update on "${i.title}": ${u.summary.slice(0, 60)} (dashboard)`),
    editUpdate: (old, u) => saveProject(old.project.id, (d) => {
      d.updates[findUpdateIndex(d, old.raw)] = u;
      return d;
    }, `Edit update of ${u.date} on "${old.item.title}" (dashboard)`),
    deleteUpdate: (old) => saveProject(old.project.id, (d) => {
      d.updates.splice(findUpdateIndex(d, old.raw), 1);
      return d;
    }, `Delete update of ${old.date} on "${old.item.title}" (dashboard)`)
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

  let toastTimer = 0;
  function toast(message, kind) {
    const box = $('toast');
    box.textContent = message;
    box.className = `toast ${kind}`;
    box.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { box.hidden = true; }, kind === 'error' ? 9000 : 3500);
  }

  /* ---------- rendering ---------- */
  function captureUi() {
    return {
      open: new Set([...document.querySelectorAll('details[data-key][open]')].map((d) => d.dataset.key)),
      chips: new Map([...document.querySelectorAll('.subproject')].map((s) => [s.id, new Set([...s.querySelectorAll('[data-chip][aria-pressed="true"]')].map((b) => b.dataset.chip))])),
      filter: $('projectFilter').value
    };
  }
  function restoreUi(ui) {
    document.querySelectorAll('details[data-key]').forEach((d) => { d.open = ui.open.has(d.dataset.key); });
    document.querySelectorAll('.subproject').forEach((section) => {
      const selected = ui.chips.get(section.id);
      if (!selected || !selected.size) return;
      section.querySelectorAll('[data-chip]').forEach((b) => b.setAttribute('aria-pressed', String(selected.has(b.dataset.chip))));
      applyChips(section);
    });
    const select = $('projectFilter');
    if ([...select.options].some((o) => o.value === ui.filter)) select.value = ui.filter;
    applyProjectFilter();
  }

  function render() {
    const ui = captureUi();
    renderProblems();
    renderHeaderMeta();
    renderOverview();
    renderFeed();
    renderProjectFilter();
    renderAddProject();
    renderProjects();
    renderAccount();
    restoreUi(ui);
  }

  function renderProblems() {
    if (!state.problems.length) { $('alerts').innerHTML = ''; return; }
    const items = state.problems.map((p) => `<li><code>${esc(p.file)}</code>: ${esc(p.message)}</li>`).join('');
    $('alerts').innerHTML = `<div class="alert warning" role="status"><h2>Some project data needs fixing</h2>
      <p>The rest of the page is shown normally. Fix the files in the data repository on GitHub
      (<a href="${esc(githubUrl('GUIDE.md'))}" target="_blank" rel="noopener">guide</a>). The repository's <strong>Actions</strong> tab lists every problem.</p><ul>${items}</ul></div>`;
  }

  function renderHeaderMeta() {
    const last = state.updates.reduce((max, u) => (u.date > max ? u.date : max), '');
    const parts = [];
    if (last) parts.push(`Last update: <time datetime="${esc(last)}">${esc(formatDate(last))}</time>`);
    parts.push(plural(state.projects.length, 'project'), plural(state.items.length, 'work item'), plural(state.updates.length, 'update'));
    $('headerMeta').innerHTML = parts.join(' · ');
  }

  function renderOverview() {
    const counts = Object.fromEntries(ITEM_STATUSES.map((s) => [s, 0]));
    state.items.forEach((i) => { counts[statusKey(i.status)] += 1; });
    const total = state.items.length;
    $('statTotal').textContent = total;
    $('statDone').textContent = counts.Completed + counts.Extended;
    $('statBlocked').textContent = counts.Blocked;
    $('statActive').textContent = counts['To do'] + counts['In progress'] + counts['On hold'];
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
      const context = `Project: ${item.project.name} · Subproject: ${item.sub.name}`;
      return `<div class="active-progress-row">
        <div class="active-work-label"><a href="${anchorHref(itemAnchor(item))}" title="${esc(item.title)}">${esc(item.title)}</a><span title="${esc(context)}">${esc(context)}</span></div>
        <div class="thermometer-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" aria-label="${esc(item.title)} progress${has ? '' : ' not set'}"><div class="thermometer-fill" style="width:${pct}%"></div></div>
        ${badge(item.status)}<span class="progress-value">${has ? pct + '%' : '—'}</span></div>`;
    }).join('') : '<div class="empty-note">No active work items.</div>';
  }

  function renderFeed() {
    const all = state.updates.slice().sort(byDateDesc);
    const shown = state.feedAll ? all : all.slice(0, FEED_SIZE);
    $('feed').innerHTML = shown.length ? shown.map((u) => {
      const meta = [u.by ? 'by ' + esc(u.by) : '', u.progress !== null ? esc(u.progress) + '%' : ''].filter(Boolean).join(' · ');
      return `<li class="feed-item"><div class="feed-date"><time datetime="${esc(u.date)}">${esc(formatDate(u.date))}</time></div>
        <div class="feed-body"><div class="feed-line">${badge(u.status)}<span class="feed-where"><a href="${anchorHref(itemAnchor(u.item))}">${esc(u.item.title)}</a> · ${esc(u.project.name)} › ${esc(u.item.sub.name)}</span></div>
        <p class="feed-summary">${rich(u.summary)}</p>${meta ? `<div class="feed-meta">${meta}</div>` : ''}</div></li>`;
    }).join('') : '<li class="empty-note">No updates yet.</li>';
    const more = $('feedMore');
    more.hidden = all.length <= FEED_SIZE;
    more.textContent = state.feedAll ? 'Show fewer' : `Show all ${all.length} updates`;
    more.setAttribute('aria-expanded', String(state.feedAll));
  }

  function renderProjectFilter() {
    const select = $('projectFilter');
    const sorted = state.projects.slice().sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
    select.innerHTML = '<option value="">All projects</option>' + sorted.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
  }

  /* form fields (each label is linked to its field through a unique id) */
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
    + area('objective', 'Objective / scope', p.objective, { max: 1500, placeholder: 'CFD study objective, component, or scenario to analyse' })
    + field('team', 'Team members', p.team, { max: 250, placeholder: 'Names separated by commas', full: true });
  const subFields = (s = {}) => field('name', 'Subproject name', s.name, { required: true, max: 140, placeholder: 'e.g. Diffuser optimisation' })
    + field('lead', 'Lead', s.lead, { max: 120, placeholder: 'Name' })
    + area('objective', 'Objective / scope', s.objective, { max: 1500, placeholder: 'What will this workstream focus on?' });
  const itemFields = (i = {}) => field('title', 'Title', i.title, { required: true, max: 180, placeholder: 'e.g. Compare k-ω SST vs. realizable k-ε' })
    + field('assignedTo', 'Assigned to', i.assignedTo, { max: 120, placeholder: 'Name(s)' })
    + area('description', 'Description', i.description, { max: 2000, placeholder: 'Question to answer, case to simulate, or expected result' });

  function actionButtons(kind, ref, label) {
    if (!state.canEdit) return '';
    return `<span class="entity-actions"><button type="button" class="icon-button edit" data-edit="${kind}" data-ref="${esc(ref)}" title="Edit ${esc(label)}" aria-label="Edit ${esc(label)}">${ICON_EDIT}</button><button type="button" class="icon-button delete" data-delete="${kind}" data-ref="${esc(ref)}" title="Delete ${esc(label)}" aria-label="Delete ${esc(label)}">${ICON_DELETE}</button></span>`;
  }

  function renderAddProject() {
    $('addProject').innerHTML = state.canEdit ? `<details class="panel add-panel" data-key="add-project"><summary>+ Add a project</summary>
      <form class="grid form-box" data-form="project">${projectFields()}<div class="form-actions full"><button type="submit">Create project</button></div></form></details>` : '';
  }

  function renderProjects() {
    $('projects').innerHTML = state.projects.length
      ? state.projects.map(projectCard).join('')
      : `<div class="panel empty">No projects yet.${state.canEdit ? ' Create the first one with "+ Add a project" above.' : ''}</div>`;
  }

  function projectCard(p) {
    const people = [p.lead ? 'Lead: ' + esc(p.lead) : '', p.team ? 'Team: ' + esc(p.team) : ''].filter(Boolean).join(' · ');
    const counts = [plural(p.subprojects.length, 'subproject'), plural(p.items.length, 'work item')];
    if (p.lastDate) counts.push('last update ' + formatDate(p.lastDate));
    const addSub = state.canEdit ? `<details class="form-details" data-key="add-sub-${esc(p.id)}"><summary>+ Add a subproject</summary>
      <form class="grid form-box" data-form="subproject" data-project="${esc(p.id)}">${subFields()}<div class="form-actions full"><button type="submit">Create subproject</button></div></form></details>` : '';
    return `<article class="project" id="${esc(projectAnchor(p))}" data-project="${esc(p.id)}">
      <div class="project-head"><div><h3>${esc(p.name)}</h3>${people ? `<div class="project-people">${people}</div>` : ''}${p.objective ? `<p class="project-objective">${rich(p.objective)}</p>` : ''}</div>
      <div class="head-actions">${badge(p.status)}${actionButtons('project', p.id, 'project ' + p.name)}</div></div>
      <div class="project-body"><div class="muted">${esc(counts.join(' · '))}</div>
      ${p.subprojects.length ? p.subprojects.map(subprojectCard).join('') : '<div class="empty">No subprojects yet.</div>'}${addSub}</div></article>`;
  }

  function subprojectCard(s) {
    const anchor = subAnchor(s);
    const addItem = state.canEdit ? `<details class="form-details" data-key="add-item-${esc(anchor)}"><summary>+ Add a work item</summary>
      <form class="grid form-box" data-form="workItem" data-project="${esc(s.project.id)}" data-sub="${esc(s.id)}">${itemFields()}<div class="form-actions full"><button type="submit">Create work item</button></div></form></details>` : '';
    const chips = `<div class="work-filter" role="group" aria-label="Filter work items of ${esc(s.name)}">
        <button type="button" class="work-chip" aria-pressed="true" data-chip-all>All</button>
        ${s.items.map((i) => `<button type="button" class="work-chip" aria-pressed="false" data-chip="${esc(itemAnchor(i))}">${esc(i.title)}</button>`).join('')}</div>`;
    const body = s.items.length
      ? `${chips}<details class="work-list" data-key="work-${esc(anchor)}"><summary data-total="${s.items.length}">Show all work items · ${s.items.length}</summary>${s.items.map(workItemCard).join('')}${addItem}</details>`
      : `<div class="empty">No work items yet.</div>${addItem}`;
    return `<section class="subproject" id="${esc(anchor)}"><div class="sub-head"><div><h4 class="sub-title">${esc(s.name)}</h4>
      ${s.lead ? `<div class="muted">Lead: ${esc(s.lead)}</div>` : ''}${s.objective ? `<div class="sub-description">${rich(s.objective)}</div>` : ''}</div>
      <div class="head-actions"><span class="badge">${esc(plural(s.items.length, 'work item'))}</span>${actionButtons('subproject', `${s.project.id}/${s.id}`, 'subproject ' + s.name)}</div></div>
      <div class="sub-content">${body}</div></section>`;
  }

  function workItemCard(item) {
    const has = Number.isFinite(item.progress);
    const pct = has ? Math.max(0, Math.min(100, item.progress)) : null;
    const dates = `${item.start ? formatDate(item.start) : '---'} / ${item.end ? formatDate(item.end) : '---'}`;
    const log = state.canEdit ? `<div class="work-actions"><button type="button" class="secondary small" data-log="${esc(itemAnchor(item))}">${ICON_PLUS}Log an update</button></div>` : '';
    return `<article class="work-item" id="${esc(itemAnchor(item))}">
      <div class="work-head"><div><h5 class="work-title">${esc(item.title)}</h5>${item.people ? `<div class="muted">Assigned to: ${esc(item.people)}</div>` : ''}</div>
      <div class="work-meta"><span class="work-dates" title="First update / completed on">${esc(dates)}</span>${badge(item.status)}${actionButtons('workItem', `${item.project.id}/${item.id}`, 'work item ' + item.title)}</div></div>
      ${item.description ? `<p class="work-desc">${rich(item.description)}</p>` : ''}
      ${has ? `<div class="progress-label"><span>Estimated progress</span><span>${esc(pct)}%</span></div><div class="progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${esc(pct)}" aria-label="${esc(item.title)} progress"><span style="width:${esc(pct)}%"></span></div>` : ''}
      ${item.nextAction ? `<div class="next"><strong>Next action:</strong> ${rich(item.nextAction)}</div>` : ''}
      <div class="timeline">${item.timeline.length ? item.timeline.map(updateEntry).join('') : '<div class="muted">No updates have been logged yet.</div>'}</div>
      ${log}</article>`;
  }

  function updateEntry(u) {
    return `<div class="entry${state.canEdit ? ' editable' : ''}">${actionButtons('update', u.uid, `update of ${formatDate(u.date)}`)}<div class="entry-head"><strong><time datetime="${esc(u.date)}">${esc(formatDate(u.date))}</time></strong>${badge(u.status)}
      ${u.by ? `<span class="muted">· ${esc(u.by)}</span>` : ''}${u.progress !== null ? `<span class="muted">· ${esc(u.progress)}%</span>` : ''}</div>
      ${u.summary ? `<p>${rich(u.summary)}</p>` : ''}${u.notes ? `<p class="notes"><strong>Notes:</strong> ${rich(u.notes)}</p>` : ''}
      ${u.nextAction ? `<p class="next"><strong>Next action:</strong> ${rich(u.nextAction)}</p>` : ''}</div>`;
  }

  function renderAccount() {
    const who = state.login ? `<strong>${esc(state.login)}</strong>` : 'GitHub';
    $('account').innerHTML = `Connected as ${who}${state.canEdit ? '' : ' (read-only)'} · <a href="${esc(githubUrl('GUIDE.md'))}" target="_blank" rel="noopener">Guide</a> · <button type="button" class="linklike" id="signOut">Sign out</button>`;
  }

  /* ---------- chips, filter, links ---------- */
  function applyProjectFilter() {
    const value = $('projectFilter').value;
    document.querySelectorAll('.project[data-project]').forEach((card) => { card.hidden = Boolean(value) && card.dataset.project !== value; });
  }
  function applyChips(section) {
    const all = section.querySelector('[data-chip-all]');
    const summary = section.querySelector('.work-list > summary');
    if (!all || !summary) return;
    const selected = new Set([...section.querySelectorAll('[data-chip][aria-pressed="true"]')].map((b) => b.dataset.chip));
    all.setAttribute('aria-pressed', String(!selected.size));
    section.querySelectorAll('.work-item').forEach((card) => { card.hidden = selected.size > 0 && !selected.has(card.id); });
    const total = Number(summary.dataset.total);
    summary.textContent = selected.size ? `Show selected work items · ${selected.size} of ${total}` : `Show all work items · ${total}`;
  }
  function onChipClick(button) {
    const section = button.closest('.subproject');
    if (button.hasAttribute('data-chip-all')) section.querySelectorAll('[data-chip]').forEach((b) => b.setAttribute('aria-pressed', 'false'));
    else button.setAttribute('aria-pressed', button.getAttribute('aria-pressed') === 'true' ? 'false' : 'true');
    applyChips(section);
    section.querySelector('.work-list').open = true;
  }
  function reveal(hash, smooth) {
    let id;
    try { id = decodeURIComponent(String(hash).replace(/^#/, '')); } catch (err) { return; }
    const target = id && document.getElementById(id);
    if (!target || !target.closest('#projects')) return;
    const card = target.closest('.project');
    if (card && card.hidden) { $('projectFilter').value = ''; applyProjectFilter(); }
    if (target.classList.contains('work-item') && target.hidden) {
      const section = target.closest('.subproject');
      section.querySelectorAll('[data-chip]').forEach((b) => b.setAttribute('aria-pressed', 'false'));
      applyChips(section);
    }
    for (let d = target.closest('details'); d; d = d.parentElement && d.parentElement.closest('details')) d.open = true;
    target.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
    if (target.classList.contains('work-item')) {
      target.classList.remove('highlight');
      void target.offsetWidth; // restart the animation
      target.classList.add('highlight');
    }
  }

  /* ---------- forms and dialogs ---------- */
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

  async function onFormSubmit(event) {
    const form = event.target.closest('form[data-form]');
    if (!form) return;
    event.preventDefault();
    if (!form.reportValidity()) return;
    const kind = form.dataset.form;
    const nameField = kind === 'workItem' ? 'title' : 'name';
    if (!requireText(form, nameField, 'Please fill in this field.')) return;
    const f = formValues(form);
    const button = form.querySelector('button[type="submit"]');
    const p = state.projectsById.get(form.dataset.project);
    if (kind === 'project') await runSave(button, () => act.addProject(f), `Project "${f.name}" created.`);
    else if (kind === 'subproject' && p) await runSave(button, () => act.addSubproject(p, f), `Subproject "${f.name}" created.`);
    else if (kind === 'workItem' && p) {
      const s = p.subsById.get(form.dataset.sub);
      if (s) await runSave(button, () => act.addWorkItem(s, f), `Work item "${f.title}" created.`);
    }
  }

  function lookup(kind, ref) {
    if (kind === 'project') return state.projectsById.get(ref);
    if (kind === 'update') return state.updatesByUid.get(ref);
    const [pid, id] = ref.split('/');
    const p = state.projectsById.get(pid);
    if (!p) return null;
    return kind === 'subproject' ? p.subsById.get(id) : p.itemsById.get(id);
  }

  let editing = null; // { kind, target }
  function openEditDialog(kind, target) {
    editing = { kind, target };
    const titles = { project: 'Edit project', subproject: 'Edit subproject', workItem: 'Edit work item' };
    $('editTitle').textContent = titles[kind];
    $('editFields').innerHTML = kind === 'project' ? projectFields(target) : kind === 'subproject' ? subFields(target) : itemFields(target);
    $('editDialog').showModal();
    const first = $('editFields').querySelector('input');
    if (first) first.focus();
  }
  async function onEditSubmit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!editing || !form.reportValidity()) return;
    const { kind, target } = editing;
    if (!requireText(form, kind === 'workItem' ? 'title' : 'name', 'Please fill in this field.')) return;
    const f = formValues(form);
    const button = form.querySelector('button[type="submit"]');
    const work = kind === 'project' ? () => act.editProject(target, f) : kind === 'subproject' ? () => act.editSubproject(target, f) : () => act.editWorkItem(target, f);
    if (await runSave(button, work, 'Changes saved.')) $('editDialog').close();
  }

  let dialogItem = null;
  let dialogUpdate = null;
  function openUpdateDialog(item, update) {
    dialogItem = item;
    dialogUpdate = update || null;
    const form = $('updateForm');
    form.reset();
    $('updateDialogTitle').textContent = update ? 'Edit update' : 'Log an update';
    $('updateContext').textContent = `${item.project.name} › ${item.sub.name} › ${item.title}`;
    $('updateSubmit').textContent = update ? 'Save changes' : 'Save update';
    const f = form.elements;
    if (update) {
      f.date.value = update.date;
      f.status.value = ITEM_STATUSES.includes(update.status) ? update.status : 'In progress';
      f.summary.value = update.summary;
      f.progress.value = update.progress === null ? '' : update.progress;
      f.by.value = update.by;
      f.nextAction.value = update.nextAction;
      f.notes.value = update.notes;
      f.progress.placeholder = 'Optional';
    } else {
      f.date.value = todayIso();
      f.status.value = item.status === 'To do' || !ITEM_STATUSES.includes(item.status) ? 'In progress' : item.status;
      f.progress.placeholder = Number.isFinite(item.progress) ? `Currently ${item.progress}` : 'Optional';
      try { f.by.value = localStorage.getItem(BY_KEY) || ''; } catch (err) { /* storage unavailable */ }
    }
    $('updateDialog').showModal();
    f.summary.focus();
  }
  async function onUpdateSubmit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!dialogItem || !form.reportValidity()) return;
    const f = form.elements;
    const u = {
      date: f.date.value, workItem: dialogItem.id, by: f.by.value.trim(), status: f.status.value,
      progress: f.progress.value.trim() === '' ? null : Number(f.progress.value),
      summary: f.summary.value.trim(), nextAction: f.nextAction.value.trim(), notes: f.notes.value.trim()
    };
    if (!isValidDate(u.date)) { f.date.setCustomValidity('Choose a valid date.'); f.date.reportValidity(); f.date.setCustomValidity(''); return; }
    if (!requireText(form, 'summary', 'Describe the update.')) return;
    if (u.progress !== null && !(Number.isFinite(u.progress) && u.progress >= 0 && u.progress <= 100)) {
      f.progress.setCustomValidity('Use a number from 0 to 100.'); f.progress.reportValidity(); f.progress.setCustomValidity(''); return;
    }
    try { if (u.by) localStorage.setItem(BY_KEY, u.by); } catch (err) { /* storage unavailable */ }
    const item = dialogItem;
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
      update: `Delete the update of ${formatDate(target.date)}${target.summary ? ` ("${target.summary.slice(0, 60)}")` : ''}?`
    };
    if (!window.confirm(`${questions[kind]}\n\n(It can still be recovered later from the history of the data repository on GitHub.)`)) return;
    const work = { project: () => act.deleteProject(target), subproject: () => act.deleteSubproject(target), workItem: () => act.deleteWorkItem(target), update: () => act.deleteUpdate(target) }[kind];
    await runSave(button, work, 'Deleted.');
  }

  /* ---------- connect / sign out ---------- */
  function showConnect(message) {
    $('loading').hidden = true;
    $('dashboard').hidden = true;
    $('connectPanel').hidden = false;
    $('connectError').textContent = message || '';
  }
  function clearData() {
    state.site = null; state.files = new Map(); state.loadProblems = [];
    rebuild();
    state.problems = [];
    ['alerts', 'feed', 'activeList', 'projects', 'addProject', 'statusLegend', 'account', 'headerMeta'].forEach((id) => { $(id).innerHTML = ''; });
    ['statTotal', 'statDone', 'statBlocked', 'statActive'].forEach((id) => { $(id).textContent = '0'; });
    $('statusRing').style.background = '';
    $('projectFilter').innerHTML = '<option value="">All projects</option>';
  }
  async function connectWith(token, remember) {
    state.token = token;
    $('connectPanel').hidden = true;
    $('loading').hidden = false;
    let repo;
    try {
      repo = await api('GET', repoUrl());
    } catch (err) {
      state.token = '';
      if (err instanceof ApiError && [401, 403, 404].includes(err.status)) clearToken();
      if (err instanceof ApiError && err.status === 401) return showConnect('GitHub did not accept this token: check that you copied all of it and that it has not expired.');
      if (err instanceof ApiError && (err.status === 403 || err.status === 404)) return showConnect(`This token cannot see the repository ${CONFIG.dataRepository}. Create it with access to that repository, and make sure you are a collaborator.`);
      return showConnect(errorText(err));
    }
    storeToken(token, remember);
    state.canEdit = Boolean(repo && repo.permissions && repo.permissions.push);
    try { const me = await api('GET', '/user'); state.login = (me && me.login) || ''; } catch (err) { state.login = ''; }
    $('loading').hidden = true;
    $('connectPanel').hidden = true;
    $('dashboard').hidden = false;
    try {
      await loadAll();
      render();
      if (location.hash) reveal(location.hash, false);
    } catch (err) {
      renderAccount();
      $('alerts').innerHTML = `<div class="alert error" role="alert"><h2>The project data could not be loaded</h2><p>${esc(errorText(err))}</p>
        <p>The data must be in <code>${esc(SITE_PATH)}</code> and <code>data/projects/</code> of ${esc(CONFIG.dataRepository)} (branch ${esc(CONFIG.branch)}).</p></div>`;
    }
  }
  function signOut() {
    clearToken();
    state.token = ''; state.login = ''; state.canEdit = false;
    clearData();
    showConnect('You are signed out. Your token has been removed from this browser.');
  }

  function onDocumentClick(event) {
    const t = event.target;
    const chip = t.closest('.work-chip');
    if (chip) { onChipClick(chip); return; }
    const log = t.closest('[data-log]');
    if (log) { const item = state.itemsByAnchor.get(log.dataset.log); if (item && !state.busy) openUpdateDialog(item); return; }
    const edit = t.closest('[data-edit]');
    if (edit) {
      if (state.busy) return;
      const target = lookup(edit.dataset.edit, edit.dataset.ref);
      if (!target) return;
      if (edit.dataset.edit === 'update') openUpdateDialog(target.item, target);
      else openEditDialog(edit.dataset.edit, target);
      return;
    }
    const del = t.closest('[data-delete]');
    if (del) { if (!state.busy) onDelete(del); return; }
    if (t.closest('#signOut')) { signOut(); return; }
    const link = t.closest('a[href^="#"]');
    if (link && link.getAttribute('href') === location.hash) { event.preventDefault(); reveal(location.hash, true); }
  }

  function bindStaticEvents() {
    $('connectForm').addEventListener('submit', (event) => {
      event.preventDefault();
      const token = $('tokenInput').value.trim();
      if (!token) return;
      $('tokenInput').value = '';
      connectWith(token, $('rememberToken').checked);
    });
    $('projectFilter').addEventListener('change', applyProjectFilter);
    $('feedMore').addEventListener('click', () => { state.feedAll = !state.feedAll; renderFeed(); });
    $('updateForm').addEventListener('submit', onUpdateSubmit);
    $('editForm').addEventListener('submit', onEditSubmit);
    ['updateDialog', 'editDialog'].forEach((id) => {
      const dialog = $(id);
      dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
      dialog.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => dialog.close()));
    });
    document.addEventListener('submit', onFormSubmit);
    document.addEventListener('click', onDocumentClick);
    window.addEventListener('hashchange', () => reveal(location.hash, true));
  }

  function init() {
    bindStaticEvents();
    $('repoName').textContent = CONFIG.dataRepository || '(not set)';
    if (!/^[\w.-]+\/[\w.-]+$/.test(CONFIG.dataRepository)) {
      showConnect('config.js: "dataRepository" must look like "owner/repository-name".');
      $('connectForm').querySelector('button').disabled = true;
      return;
    }
    const saved = readToken();
    if (saved.token) connectWith(saved.token, saved.remember);
    else showConnect('');
  }

  // Handy for debugging from the browser console (e.g. CFD.state.items).
  window.CFD = { state, deriveItem, projectStatus, formatDate, rich, esc, slugify, validateProjectData };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
