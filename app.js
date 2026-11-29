// TAWA Handover Checklist: Supabase-backed front end.
// The page holds no checklist content; everything is read from the database after sign-in.
// All writes go through database functions that stamp the signed-in user and server time.
(() => {
const cfg = window.TAWA_CONFIG || {};
const BUCKET = 'handover-files';
const KIND = { A: 'Action', I: 'Inform', C: 'Critical' };
const ACTION = { sign_off: 'Signed off', attach: 'Attached', reopen: 'Reopened', set_name: 'Changed name', assign: 'Assigned', add_item: 'Added task', seed: 'Loaded' };
const $ = id => document.getElementById(id);

function h(tag, props, ...kids) {
  const e = document.createElement(tag);
  if (props) for (const k in props) {
    const v = props[k];
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) e.append(k);
  return e;
}
const fmtDay = d => { if (!d) return ''; const [y, m, dd] = String(d).split('-').map(Number); const x = new Date(y, m - 1, dd); return isNaN(x) ? '' : x.toLocaleDateString('en-AU', { day: '2-digit', month: 'short', year: 'numeric' }); };
const today = () => { const n = new Date(); return n.getFullYear() + '-' + String(n.getMonth() + 1).padStart(2, '0') + '-' + String(n.getDate()).padStart(2, '0'); };
const fmt = at => { if (!at) return ''; const d = new Date(at); return isNaN(d) ? '' : d.toLocaleString('en-AU', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }); };
const isHttps = s => typeof s === 'string' && /^https:\/\/\S+$/i.test(s.trim());
const show = (el, on) => { el.hidden = !on; };
const notice = msg => { $('notice').textContent = msg || ''; show($('notice'), !!msg); };

const configured = /^https:\/\/.+/.test(cfg.SUPABASE_URL || '') && !/YOUR-/.test((cfg.SUPABASE_URL || '') + (cfg.SUPABASE_ANON_KEY || '')) && !!cfg.SUPABASE_ANON_KEY;
if (!configured || !window.supabase) { show($('setup'), true); return; }
const sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);

let me = null;                     // auth user
let areas = [], items = [];
const rows = new Map();            // item id -> row parts
const signoffs = new Map();        // item id -> signoff
const evidence = new Map();        // item id -> [evidence]
const people = new Map();          // user id -> profile
const assigned = new Map();        // item id -> assignment
let filter = 'all', built = false, hasAssign = false;

const nameOf = id => { if (!id) return 'the original handover document'; const p = people.get(id); return p ? (p.full_name ? p.full_name + ' (' + p.email + ')' : p.email) : 'Unknown user'; };

// ---- sign in ----------------------------------------------------------
const loginMsg = (err, ok) => { $('loginErr').textContent = err || ''; show($('loginErr'), !!err); $('loginOk').textContent = ok || ''; show($('loginOk'), !!ok); };
$('login').addEventListener('submit', async ev => {
  ev.preventDefault();
  const email = $('email').value.trim(), password = $('password').value;
  if (!email || !password) return loginMsg('Enter your email address and password.');
  $('pwBtn').disabled = true; loginMsg();
  const { error } = await sb.auth.signInWithPassword({ email, password });
  $('pwBtn').disabled = false;
  if (error) loginMsg('That email and password did not match. Check them, or ask the checklist owner to reset your password.');
});
$('sendBtn').addEventListener('click', async () => {
  const email = $('email').value.trim();
  if (!email) return loginMsg('Enter your email address first.');
  $('sendBtn').disabled = true; loginMsg();
  const { error } = await sb.auth.signInWithOtp({ email, options: { shouldCreateUser: false, emailRedirectTo: location.origin + location.pathname } });
  $('sendBtn').disabled = false;
  if (error) return loginMsg(/rate limit/i.test(error.message) ? 'Too many sign-in emails have been sent in the last hour. Sign in with your password, or try again later.'
    : /signups? not allowed|not found/i.test(error.message) ? 'That email has not been added. Ask the checklist owner to add you.' : 'Could not send the email: ' + error.message);
  show($('codeStep'), true); loginMsg('', 'Email sent to ' + email + '. Enter the code below.'); $('code').focus();
});
$('verifyBtn').addEventListener('click', async () => {
  const token = $('code').value.replace(/\s/g, '');
  if (!token) return loginMsg('Enter the code from the email.');
  $('verifyBtn').disabled = true;
  const { error } = await sb.auth.verifyOtp({ email: $('email').value.trim(), token, type: 'email' });
  $('verifyBtn').disabled = false;
  if (error) loginMsg('That code did not work. Check it, or request a new one.');
});

function renderWho() {
  const w = $('who'); w.replaceChildren();
  if (!me) return;
  const p = people.get(me.id);
  const edit = () => {
    const input = h('input', { type: 'text', id: 'myName', value: (p && p.full_name) || '', placeholder: 'Your full name' });
    const save = h('button', { class: 'btn primary', type: 'button', text: 'Save', onclick: async () => {
      save.disabled = true;
      const { error } = await sb.rpc('set_my_name', { p_name: input.value });
      if (error) { save.disabled = false; return notice(error.message); }
      notice(''); await load();
    } });
    w.replaceChildren(h('span', { class: 'inline' }, input, save));
    input.focus();
  };
  if (p && !p.full_name) { w.append('Signed in as ', h('b', { text: me.email }), ' · ', h('button', { class: 'linkbtn', type: 'button', text: 'Add your name', onclick: edit })); }
  else w.append('Signed in as ', h('b', { text: p ? p.full_name : me.email }), ' · ', h('button', { class: 'linkbtn', type: 'button', text: 'Change name', onclick: edit }));
  w.append(' · ', h('button', { class: 'linkbtn', type: 'button', text: 'Set password', onclick: () => {
    const input = h('input', { type: 'password', id: 'newPw', autocomplete: 'new-password', placeholder: 'New password (8+ characters)' });
    const save = h('button', { class: 'btn primary', type: 'button', text: 'Save', onclick: async () => {
      if (input.value.length < 8) return notice('Use at least 8 characters for the password.');
      save.disabled = true;
      const { error } = await sb.auth.updateUser({ password: input.value });
      if (error) { save.disabled = false; return notice(error.message); }
      notice('Password saved. Use it with your email next time you sign in.'); renderWho();
    } });
    w.replaceChildren(h('span', { class: 'inline' }, input, save, h('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: renderWho })));
    input.focus();
  } }));
  w.append(' · ', h('button', { class: 'linkbtn', type: 'button', text: 'Sign out', onclick: () => sb.auth.signOut() }));
}

// ---- data -------------------------------------------------------------
async function load() {
  const [a, i, e, s, p, g] = await Promise.all([
    sb.from('areas').select('*').order('sort'),
    sb.from('items').select('*').order('sort'),
    sb.from('evidence').select('*').order('created_at', { ascending: true, nullsFirst: true }),
    sb.from('signoffs').select('*'),
    sb.from('profiles').select('id,email,full_name'),
    sb.from('assignments').select('*'),
  ]);
  const err = a.error || i.error || e.error || s.error || p.error;
  if (err) { notice('Could not load the checklist: ' + err.message); return; }
  // Assignments arrive with a later schema version; the rest still works without them.
  assigned.clear(); hasAssign = !g.error; if (hasAssign) for (const x of g.data) assigned.set(x.item_id, x);
  people.clear(); for (const x of p.data) people.set(x.id, x);
  signoffs.clear(); for (const x of s.data) signoffs.set(x.item_id, x);
  evidence.clear(); for (const x of e.data) { if (!evidence.has(x.item_id)) evidence.set(x.item_id, []); evidence.get(x.item_id).push(x); }
  if (!built || i.data.length !== items.length || a.data.length !== areas.length) { areas = a.data; items = i.data; build(); }
  notice("");
  if (!items.length) notice('Signed in, but the checklist is empty. Run the seed SQL file in Supabase to load the items.');
  renderWho(); renderAll();
  if (!$('audit').hidden) loadAudit();
}

function detailNode(d) {
  if (!Array.isArray(d) || !d.length) return null;
  return h('ul', { class: 'detail' }, d.map(x => typeof x === 'string' ? h('li', { text: x })
    : /^https?:\/\//i.test(x.link || '') ? h('li', null, h('a', { href: x.link, target: '_blank', rel: 'noopener', text: x.label || x.link }), ' ', h('span', { class: 'hint', text: '(' + x.link + ')' })) : null));
}

function build() {
  built = true;
  const root = $('areas'); root.replaceChildren(); rows.clear();
  for (const a of areas) {
    a.tally = h('span', { class: 'tally' }); a.ids = []; a.groups = [];
    const ref = Array.isArray(a.ref) ? a.ref : [];
    a.el = h('section', { class: 'area' },
      h('div', { class: 'areahead' }, h('h2', null, h('span', { text: a.n }), a.title), a.tally),
      ref.length ? h('div', { class: 'ref' }, ref.map(r => typeof r === 'string' ? h('div', { text: r }) : h('div', { class: 'flag', text: r.flag }))) : null);
    const byName = new Map();
    for (const it of items.filter(x => x.area === a.n)) {
      let g = byName.get(it.grp);
      if (!g) {
        g = { t: it.grp, ids: [], el: h('div', { class: 'group' }, h('h3', { text: it.grp }), it.grp_note ? h('div', { class: 'gnote', text: it.grp_note }) : null) };
        byName.set(it.grp, g); a.groups.push(g); a.el.append(g.el);
      }
      const r = { kind: it.kind, mark: h('span', { class: 'mark', 'aria-hidden': 'true' }), tags: h('div', { class: 'tags' }), asg: h('div', { class: 'asg' }), sig: h('div', { class: 'sig' }), ev: h('ul', { class: 'ev' }), acts: h('div', { class: 'acts' }), slot: h('div') };
      r.el = h('div', { class: 'item' },
        h('div', { class: 'top' }, r.mark, h('div', { class: 'txt' }, h('div', { class: 't', text: it.body }), detailNode(it.detail),
          it.created_by ? h('div', { class: 'hint', text: 'Added by ' + nameOf(it.created_by) + ' · ' + fmt(it.created_at) }) : null, r.tags)),
        h('div', { class: 'below' }, r.asg, r.sig, r.ev, r.acts, r.slot));
      rows.set(it.id, r); a.ids.push(it.id); g.ids.push(it.id); g.el.append(r.el);
    }
    a.addSlot = h('div');
    a.el.append(h('div', { class: 'addrow' }, h('button', { class: 'btn', type: 'button', text: 'Add a task to this area…', onclick: () => openAdd(a) }), a.addSlot));
    root.append(a.el);
  }
  $('nAll').textContent = rows.size;
  const defs = [['all', 'All'], ['open', 'Open'], ['done', 'Signed off'], ['A', 'Actions'], ['C', 'Critical'], ['I', 'Inform'], ['mine', 'Assigned to me'], ['overdue', 'Overdue']];
  $('filters').replaceChildren(...defs.map(([k, l]) => h('button', { class: 'chipbtn', type: 'button', 'aria-pressed': k === filter ? 'true' : 'false', 'data-f': k, text: l, onclick: () => {
    filter = k; for (const b of $('filters').children) b.setAttribute('aria-pressed', b.dataset.f === k ? 'true' : 'false'); applyFilter();
  } })));
}

async function openFile(path) {
  const { data, error } = await sb.storage.from(BUCKET).createSignedUrl(path, 120);
  if (error || !data) return notice('That file could not be opened: ' + (error ? error.message : 'not found'));
  window.open(data.signedUrl, '_blank', 'noopener');
}

function evLine(e) {
  const li = h('li');
  if (e.kind === 'reopen') li.append(h('div', null, h('strong', { text: 'Reopened: ' }), e.note || ''));
  else if (e.note) li.append(h('div', { text: e.note }));
  if (e.location) li.append(h('div', null, isHttps(e.location) ? h('a', { href: e.location.trim(), target: '_blank', rel: 'noopener', text: e.location.trim() }) : h('span', { text: 'Location: ' + e.location })));
  if (e.file_path) li.append(h('div', null, h('button', { class: 'linkbtn', type: 'button', text: 'File: ' + (e.file_name || 'attachment'), onclick: () => openFile(e.file_path) })));
  li.append(h('div', { class: 'meta', text: e.created_by ? nameOf(e.created_by) + ' · ' + fmt(e.created_at) : 'From the original handover document' }));
  return li;
}

const isLate = id => { const g = assigned.get(id); return !!(g && g.due_date && !signoffs.has(id) && g.due_date < today()); };

function renderItem(id) {
  const r = rows.get(id), s = signoffs.get(id), ev = evidence.get(id) || [];
  r.el.classList.toggle('done', !!s);
  r.mark.textContent = s ? '✓' : '';
  r.tags.replaceChildren(...[h('span', { class: 'tag ' + r.kind, text: KIND[r.kind] }),
    s ? h('span', { class: 'tag done', text: 'Signed off' }) : ev.length ? h('span', { class: 'tag prog', text: 'In progress' }) : null].filter(Boolean));
  const g = assigned.get(id), late = isLate(id);
  r.asg.replaceChildren(...(g ? [
    g.assigned_to ? h('span', null, 'Assigned to ', h('b', { text: nameOf(g.assigned_to) })) : h('span', { text: 'Unassigned' }),
    g.due_date ? h('span', { class: late ? 'late' : '' , text: ' · Complete by ' + fmtDay(g.due_date) + (late ? ' (overdue)' : '') }) : null,
  ].filter(Boolean) : []));
  show(r.asg, !!g);
  show(r.sig, !!s);
  if (s) r.sig.textContent = s.signed_by ? 'Signed off by ' + nameOf(s.signed_by) + ' · ' + fmt(s.signed_at) : 'Recorded as actioned in the original handover document (no named sign-off)';
  r.ev.replaceChildren(...ev.map(evLine)); show(r.ev, ev.length > 0);
  r.acts.replaceChildren(...[
    !s && h('button', { class: 'btn primary', type: 'button', text: 'Sign off…', onclick: () => openForm(id, 'sign') }),
    h('button', { class: 'btn', type: 'button', text: 'Attach note, link or file…', onclick: () => openForm(id, 'attach') }),
    hasAssign && h('button', { class: 'btn', type: 'button', text: assigned.has(id) ? 'Change assignment…' : 'Assign…', onclick: () => openAssign(id) }),
    s && h('button', { class: 'btn', type: 'button', text: 'Reopen…', onclick: () => openForm(id, 'reopen') }),
  ].filter(Boolean));
}

function renderAll() {
  let done = 0;
  for (const id of rows.keys()) renderItem(id);
  for (const a of areas) { const d = a.ids.filter(i => signoffs.has(i)).length; done += d; a.tally.textContent = d + ' of ' + a.ids.length + ' signed off'; }
  $('nDone').textContent = done;
  $('barFill').style.width = (rows.size ? done / rows.size * 100 : 0) + '%';
  applyFilter();
}

function applyFilter() {
  const vis = id => { const d = signoffs.has(id); return filter === 'all' || (filter === 'open' && !d) || (filter === 'done' && d) || filter === rows.get(id).kind
    || (filter === 'mine' && (assigned.get(id) || {}).assigned_to === me.id) || (filter === 'overdue' && isLate(id)); };
  for (const a of areas) {
    let any = false;
    for (const g of a.groups) { let ga = false; for (const id of g.ids) { const v = vis(id); rows.get(id).el.hidden = !v; ga = ga || v; } g.el.hidden = !ga; any = any || ga; }
    a.el.hidden = !any && (filter !== 'all' || a.ids.length > 0);
  }
}

// ---- sign off / attach / reopen ----------------------------------------
function openForm(id, mode) {
  const r = rows.get(id);
  const note = h('textarea', { rows: '3', placeholder: mode === 'reopen' ? 'Why is this being reopened?' : 'What was done, or what the next person needs to know' });
  const loc = h('input', { type: 'text', placeholder: 'https://… or SharePoint > Library > Folder > File' });
  const file = h('input', { type: 'file' });
  const err = h('div', { class: 'err', role: 'alert' }); err.hidden = true;
  const p = people.get(me.id);
  const label = mode === 'sign' ? 'Sign off as ' + ((p && p.full_name) || me.email) : mode === 'reopen' ? 'Reopen item' : 'Save attachment';
  const submit = h('button', { class: 'btn primary', type: 'submit', text: label, disabled: true });
  const check = () => { submit.disabled = !(note.value.trim() || (mode !== 'reopen' && (loc.value.trim() || file.files.length))); };
  const f = h('form', { class: 'f', novalidate: true },
    h('label', null, mode === 'reopen' ? 'Reason (required)' : 'Note', note),
    mode === 'reopen' ? null : h('label', null, 'Link or file location', loc),
    mode === 'reopen' ? null : h('label', null, 'Upload a file', file),
    mode === 'sign' ? h('div', { class: 'hint', text: 'A sign-off needs at least one of the above. Your name and the time are recorded with it.' }) : null,
    err,
    h('div', { class: 'acts' }, submit, h('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: () => r.slot.replaceChildren() })));
  f.addEventListener('input', check); f.addEventListener('change', check);
  f.addEventListener('submit', async ev => {
    ev.preventDefault(); check(); if (submit.disabled) return;
    const fail = m => { err.textContent = m; err.hidden = false; submit.disabled = false; submit.textContent = label; };
    submit.disabled = true; submit.textContent = 'Saving…'; err.hidden = true;
    let res;
    if (mode === 'reopen') res = await sb.rpc('reopen_item', { p_item: id, p_reason: note.value });
    else {
      const args = { p_item: id, p_note: note.value.trim() || null, p_location: loc.value.trim() || null, p_file_path: null, p_file_name: null };
      const fl = file.files[0];
      if (fl) {
        const safe = fl.name.replace(/[^A-Za-z0-9._-]+/g, '_').slice(-120);
        const path = id + '/' + (crypto.randomUUID ? crypto.randomUUID() : Date.now() + '-' + Math.random().toString(36).slice(2)) + '-' + safe;
        const up = await sb.storage.from(BUCKET).upload(path, fl, { upsert: false });
        if (up.error) return fail('The file could not be uploaded (' + up.error.message + '). Nothing was saved.');
        args.p_file_path = path; args.p_file_name = fl.name.slice(0, 200);
      }
      res = await sb.rpc(mode === 'sign' ? 'sign_off' : 'attach_evidence', args);
    }
    if (res.error) return fail(res.error.message);
    r.slot.replaceChildren();
    await load();
  });
  r.slot.replaceChildren(f); note.focus();
}

// ---- add a task ---------------------------------------------------------
function openAdd(a) {
  const NEW = '\u0000new';
  const grp = h('select', null, a.groups.map(g => h('option', { value: g.t, text: g.t })), h('option', { value: NEW, text: 'New group…' }));
  const grpName = h('input', { type: 'text', placeholder: 'Name of the new group' });
  const grpLabel = h('label', null, 'New group name', grpName);
  const kind = h('select', null, Object.entries(KIND).map(([k, l]) => h('option', { value: k, text: l })));
  const body = h('textarea', { rows: '2', placeholder: 'What needs to be done' });
  const detail = h('input', { type: 'text', placeholder: 'Optional: contact, location or extra detail' });
  const err = h('div', { class: 'err', role: 'alert' }); err.hidden = true;
  const submit = h('button', { class: 'btn primary', type: 'submit', text: 'Add task' });
  const sync = () => { grpLabel.hidden = grp.value !== NEW; };
  grp.addEventListener('change', sync);
  const f = h('form', { class: 'f', novalidate: true },
    h('label', null, 'Task', body), h('label', null, 'Detail', detail),
    h('label', null, 'Group', grp), grpLabel, h('label', null, 'Type', kind),
    h('div', { class: 'hint', text: 'The task is recorded as added by you. It cannot be edited or removed afterwards, so check the wording.' }),
    err,
    h('div', { class: 'acts' }, submit, h('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: () => a.addSlot.replaceChildren() })));
  f.addEventListener('submit', async ev => {
    ev.preventDefault(); submit.disabled = true; err.hidden = true;
    const { error } = await sb.rpc('add_item', { p_area: a.n, p_grp: grp.value === NEW ? grpName.value : grp.value, p_kind: kind.value, p_body: body.value, p_detail: detail.value || null });
    if (error) { err.textContent = error.message; err.hidden = false; submit.disabled = false; return; }
    await load();
  });
  if (!a.groups.length) grp.value = NEW;
  sync(); a.addSlot.replaceChildren(f); body.focus();
}

// ---- assign ------------------------------------------------------------
function openAssign(id) {
  const r = rows.get(id), g = assigned.get(id) || {};
  const list = [...people.values()].sort((a, b) => (a.full_name || a.email).localeCompare(b.full_name || b.email));
  const who = h('select', null, h('option', { value: '', text: 'Nobody' }), list.map(p => h('option', { value: p.id, selected: p.id === g.assigned_to, text: p.full_name ? p.full_name + ' (' + p.email + ')' : p.email })));
  const due = h('input', { type: 'date', value: g.due_date || '' });
  const err = h('div', { class: 'err', role: 'alert' }); err.hidden = true;
  const submit = h('button', { class: 'btn primary', type: 'submit', text: 'Save assignment' });
  const f = h('form', { class: 'f', novalidate: true },
    h('label', null, 'Assigned to', who),
    h('label', null, 'To be completed by', due),
    h('div', { class: 'hint', text: 'Only people with a login can be assigned. Changes are recorded in the audit log.' }),
    err,
    h('div', { class: 'acts' }, submit, h('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: () => r.slot.replaceChildren() })));
  f.addEventListener('submit', async ev => {
    ev.preventDefault(); submit.disabled = true; err.hidden = true;
    const { error } = await sb.rpc('assign_item', { p_item: id, p_assignee: who.value || null, p_due: due.value || null });
    if (error) { err.textContent = error.message; err.hidden = false; submit.disabled = false; return; }
    r.slot.replaceChildren(); await load();
  });
  r.slot.replaceChildren(f); who.focus();
}

// ---- audit log ---------------------------------------------------------
async function loadAudit() {
  const { data, error } = await sb.from('audit_log').select('*').order('id', { ascending: false }).limit(500);
  if (error) return notice('Could not load the audit log: ' + error.message);
  const body = items.reduce((m, i) => m.set(i.id, i.body), new Map());
  $('auditBody').replaceChildren(...data.map(a => {
    const d = a.details || {};
    const detail = [d.note || d.reason, d.location && 'Location: ' + d.location, d.file_name && 'File: ' + d.file_name,
      a.action === 'add_item' && [d.body, d.detail].filter(Boolean).join(' · '),
      a.action === 'assign' && (d.assigned_to ? 'To ' + nameOf(d.assigned_to) : 'Unassigned') + (d.due_date ? ' · Complete by ' + fmtDay(d.due_date) : ' · No date'),
      a.action === 'assign' && (d.previous_assigned_to || d.previous_due_date) && 'Was ' + (d.previous_assigned_to ? nameOf(d.previous_assigned_to) : 'unassigned') + (d.previous_due_date ? ', ' + fmtDay(d.previous_due_date) : ''),
      a.action === 'set_name' && (d.from || '(none)') + ' → ' + d.to,
      a.action === 'reopen' && d.previous_signed_at && 'Was signed off by ' + nameOf(d.previous_signed_by) + ' on ' + fmt(d.previous_signed_at)].filter(Boolean).join(' · ');
    return h('tr', null,
      h('td', { class: 'when', text: fmt(a.at) }),
      h('td', { text: a.actor ? nameOf(a.actor) : (a.actor_email || 'System') }),
      h('td', { text: ACTION[a.action] || a.action }),
      h('td', { text: a.item_id ? a.item_id + ' ' + (body.get(a.item_id) || '') : '' }),
      h('td', { text: detail }));
  }));
}
function tab(audit) {
  show($('areas'), !audit); show($('audit'), audit); show($('filters'), !audit);
  $('tabList').setAttribute('aria-pressed', audit ? 'false' : 'true'); $('tabAudit').setAttribute('aria-pressed', audit ? 'true' : 'false');
  if (audit) loadAudit();
}
$('tabList').addEventListener('click', () => tab(false));
$('tabAudit').addEventListener('click', () => tab(true));
$('refresh').addEventListener('click', () => load());

// ---- session -----------------------------------------------------------
let currentId = null;
sb.auth.onAuthStateChange((_event, session) => {
  const u = session && session.user;
  if ((u && u.id) === currentId) return;
  currentId = u ? u.id : null; me = u || null;
  show($('login'), !u); show($('app'), !!u); notice('');
  if (u) setTimeout(load, 0); else { built = false; $('areas').replaceChildren(); $('who').replaceChildren(); show($('codeStep'), false); }
});
sb.auth.getSession().then(({ data }) => { if (!data.session) show($('login'), true); });
})();
