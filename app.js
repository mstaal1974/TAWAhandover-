// TAWA Handover Checklist: Supabase-backed front end.
// The page holds no checklist content; everything is read from the database after sign-in.
// All writes go through database functions that stamp the signed-in user and server time.
(() => {
const cfg = window.TAWA_CONFIG || {};
const BUCKET = 'handover-files';
const KIND = { A: 'Action', I: 'Inform', C: 'Critical' };
const STAGE1 = 'James / Matt', STAGE2 = 'ABC';   // column headings: completed by, checked by
const FREQ = { once: 'One-off follow-up', weekly: 'Weekly', fortnightly: 'Fortnightly', monthly: 'Monthly', quarterly: 'Quarterly', halfyearly: 'Every 6 months', yearly: 'Yearly' };
const PRIORITY = { high: 'High', medium: 'Medium', low: 'Low' };
const ACTION = { set_priority: 'Changed priority', followup_set: 'Set follow-up / recurring', followup_done: 'Follow-up done', followup_clear: 'Follow-up removed', update: 'Updated', sign_off: 'ABC checked', attach: 'Attached', reopen: 'ABC check reopened', complete: 'Completed', uncomplete: 'Completion undone', migrate: 'Migrated', set_name: 'Changed name', assign: 'Assigned', add_item: 'Added task', seed: 'Loaded' };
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
const follow = new Map();          // item id -> follow-up / recurring settings
const priority = new Map();        // item id -> 'high' | 'medium' | 'low'
const completed = new Map();       // item id -> completion (stage 1)
let filter = 'all', built = false, hasAssign = false, hasStages = false, hasFollow = false, hasPriority = false, view = 'list';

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
  const [a, i, e, s, p, g, c, fu, pr] = await Promise.all([
    sb.from('areas').select('*').order('sort'),
    sb.from('items').select('*').order('sort'),
    sb.from('evidence').select('*').order('created_at', { ascending: true, nullsFirst: true }),
    sb.from('signoffs').select('*'),
    sb.from('profiles').select('id,email,full_name'),
    sb.from('assignments').select('*'),
    sb.from('completions').select('*'),
    sb.from('followups').select('*'),
    sb.from('priorities').select('*'),
  ]);
  const err = a.error || i.error || e.error || s.error || p.error;
  if (err) { notice('Could not load the checklist: ' + err.message); return; }
  // Assignments arrive with a later schema version; the rest still works without them.
  priority.clear(); hasPriority = !pr.error; if (hasPriority) for (const x of pr.data) priority.set(x.item_id, x.priority);
  follow.clear(); hasFollow = !fu.error; if (hasFollow) for (const x of fu.data) follow.set(x.item_id, x);
  completed.clear(); hasStages = !c.error; if (hasStages) for (const x of c.data) completed.set(x.item_id, x);
  assigned.clear(); hasAssign = !g.error; if (hasAssign) for (const x of g.data) assigned.set(x.item_id, x);
  people.clear(); for (const x of p.data) people.set(x.id, x);
  signoffs.clear(); for (const x of s.data) signoffs.set(x.item_id, x);
  evidence.clear(); for (const x of e.data) { if (!evidence.has(x.item_id)) evidence.set(x.item_id, []); evidence.get(x.item_id).push(x); }
  if (!built || i.data.length !== items.length || a.data.length !== areas.length) { areas = a.data; items = i.data; build(); }
  notice("");
  if (!items.length) notice('Signed in, but the checklist is empty. Run the seed SQL file in Supabase to load the items.');
  renderWho(); renderAll();
  renderFollow(); renderBoard();
  if (view === 'audit') loadAudit();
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
      ref.length ? h('div', { class: 'ref' }, ref.map(r => typeof r === 'string' ? h('div', { text: r }) : h('div', { class: 'flag', text: r.flag }))) : null,
      h('div', { class: 'colhead', 'aria-hidden': 'true' }, h('span', { text: 'Item' }), h('span', null, h('b', { text: STAGE1 }), ' completed'), h('span', null, h('b', { text: STAGE2 }), ' checked')));
    const byName = new Map();
    for (const it of items.filter(x => x.area === a.n)) {
      let g = byName.get(it.grp);
      if (!g) {
        g = { t: it.grp, ids: [], el: h('div', { class: 'group' }, h('h3', { text: it.grp }), it.grp_note ? h('div', { class: 'gnote', text: it.grp_note }) : null) };
        byName.set(it.grp, g); a.groups.push(g); a.el.append(g.el);
      }
      const r = { kind: it.kind, c1: h('div', { class: 'stage' }), c2: h('div', { class: 'stage' }), tags: h('div', { class: 'tags' }), fol: h('div', { class: 'asg' }), asg: h('div', { class: 'asg' }), sig: h('div', { class: 'sig' }), ev: h('ul', { class: 'ev' }), acts: h('div', { class: 'acts' }), slot: h('div') };
      r.el = h('div', { class: 'item' },
        h('div', { class: 'main' },
          h('div', { class: 'txt' }, h('div', { class: 't', text: it.body }), detailNode(it.detail),
            it.created_by ? h('div', { class: 'hint', text: 'Added by ' + nameOf(it.created_by) + ' · ' + fmt(it.created_at) }) : null, r.tags),
          h('div', { class: 'below' }, r.asg, r.fol, r.ev, r.acts)),
        r.c1, r.c2, r.slot);
      rows.set(it.id, r); a.ids.push(it.id); g.ids.push(it.id); g.el.append(r.el);
    }
    a.addSlot = h('div');
    a.el.append(h('div', { class: 'addrow' }, h('button', { class: 'btn', type: 'button', text: 'Add a task to this area…', onclick: () => openAdd(a) }), a.addSlot));
    root.append(a.el);
  }
  $('nAll').textContent = rows.size;
  const defs = [['all', 'All'], ['todo', 'To complete'], ['tocheck', 'Awaiting ABC check'], ['done', 'ABC checked'], ['A', 'Actions'], ['C', 'Critical'], ['I', 'Inform'], ['high', 'High priority'], ['medium', 'Medium priority'], ['low', 'Low priority'], ['mine', 'Assigned to me'], ['overdue', 'Overdue']];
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
  if (e.kind === 'reopen') li.append(h('div', null, h('strong', { text: 'ABC check reopened: ' }), e.note || ''));
  else if (e.kind === 'uncomplete') li.append(h('div', null, h('strong', { text: 'Completion undone: ' }), e.note || ''));
  else if (e.note) li.append(h('div', { text: e.note }));
  if (e.location) li.append(h('div', null, isHttps(e.location) ? h('a', { href: e.location.trim(), target: '_blank', rel: 'noopener', text: e.location.trim() }) : h('span', { text: 'Location: ' + e.location })));
  if (e.file_path) li.append(h('div', null, h('button', { class: 'linkbtn', type: 'button', text: 'File: ' + (e.file_name || 'attachment'), onclick: () => openFile(e.file_path) })));
  const what = { sign: 'ABC check · ', complete: 'Completion · ' }[e.kind] || '';
  li.append(h('div', { class: 'meta', text: what + (e.created_by ? nameOf(e.created_by) + ' · ' + fmt(e.created_at) : 'From the original handover document') }));
  return li;
}

const isLate = id => { const g = assigned.get(id); return !!(g && g.due_date && !signoffs.has(id) && !completed.has(id) && g.due_date < today()); };

// One sign-off column cell: who and when, or the button to do it.
function stageCell(el, label, rec, by, at, doText, onDo, undoText, onUndo) {
  el.classList.toggle('on', !!rec);
  el.replaceChildren(...[
    h('div', { class: 'stagelabel', text: label }),
    rec ? h('div', { class: 'stagewho' }, h('span', { class: 'tick', 'aria-hidden': 'true', text: '✓' }), by ? nameOf(by) : 'Handover document') : null,
    rec && at ? h('div', { class: 'stagewhen', text: fmt(at) }) : null,
    !rec && onDo ? h('button', { class: 'btn primary', type: 'button', text: doText, onclick: onDo }) : null,
    rec && onUndo ? h('button', { class: 'linkbtn', type: 'button', text: undoText, onclick: onUndo }) : null,
  ].filter(Boolean));
}

// Priority picker shown on each item. Saves as soon as a value is chosen.
function prioritySelect(id) {
  const cur = priority.get(id) || '';
  const sel = h('select', { class: 'prio ' + (cur || 'none'), 'aria-label': 'Priority' },
    h('option', { value: '', selected: !cur, text: 'Priority: none' }),
    Object.entries(PRIORITY).map(([k, l]) => h('option', { value: k, selected: k === cur, text: 'Priority: ' + l })));
  sel.addEventListener('change', async () => {
    sel.disabled = true;
    const { error } = await sb.rpc('set_priority', { p_item: id, p_priority: sel.value || null });
    if (error) { notice('The priority could not be saved: ' + error.message); sel.value = cur; sel.disabled = false; return; }
    notice(''); await load();
  });
  return sel;
}

function renderItem(id) {
  const r = rows.get(id), s = signoffs.get(id), c = completed.get(id), ev = evidence.get(id) || [];
  r.el.classList.toggle('done', !!s);
  r.tags.replaceChildren(...[h('span', { class: 'tag ' + r.kind, text: KIND[r.kind] }),
    s ? h('span', { class: 'tag done', text: 'ABC checked' }) : c ? h('span', { class: 'tag prog', text: 'Awaiting ABC check' }) : ev.length ? h('span', { class: 'tag prog', text: 'In progress' }) : null,
    hasPriority ? prioritySelect(id) : null].filter(Boolean));
  const g = assigned.get(id), late = isLate(id);
  r.asg.replaceChildren(...(g ? [
    g.assigned_to ? h('span', null, 'Assigned to ', h('b', { text: nameOf(g.assigned_to) })) : h('span', { text: 'Unassigned' }),
    g.due_date ? h('span', { class: late ? 'late' : '' , text: ' · Complete by ' + fmtDay(g.due_date) + (late ? ' (overdue)' : '') }) : null,
  ].filter(Boolean) : []));
  show(r.asg, !!g);
  const fo = follow.get(id), st = fo && followState(fo);
  r.fol.replaceChildren(...(fo ? [h('b', { text: FREQ[fo.frequency] || fo.frequency }),
    h('span', { class: st === 'overdue' ? 'late' : '', text: ' · Due ' + fmtDay(fo.due_date) + (st === 'overdue' ? ' (overdue)' : '') }),
    h('span', { class: st === 'remind' ? 'late' : '', text: ' · Reminder ' + fmtDay(fo.remind_on) + (st === 'remind' ? ' (now)' : '') })] : []));
  show(r.fol, !!fo);
  show(r.c1, hasStages);
  if (hasStages) stageCell(r.c1, STAGE1 + ' completed', c, c && c.completed_by, c && c.completed_at,
    'Mark completed…', () => openForm(id, 'complete'), 'Undo…', s ? null : () => openForm(id, 'undo'));
  stageCell(r.c2, STAGE2 + ' checked', s, s && s.signed_by, s && s.signed_at,
    'ABC check…', () => openForm(id, 'sign'), 'Reopen…', () => openForm(id, 'reopen'));
  r.ev.replaceChildren(...ev.map(evLine)); show(r.ev, ev.length > 0);
  r.acts.replaceChildren(...[
    h('button', { class: 'btn', type: 'button', text: 'Attach note, link or file…', onclick: () => openForm(id, 'attach') }),
    hasAssign && h('button', { class: 'btn', type: 'button', text: assigned.has(id) ? 'Change assignment…' : 'Assign…', onclick: () => openAssign(id) }),
    hasFollow && h('button', { class: 'btn', type: 'button', text: follow.has(id) ? 'Change recurring / follow-up…' : 'Recurring / follow-up…', onclick: () => openFollow(id, rows.get(id).slot) }),
  ].filter(Boolean));
}

function renderAll() {
  let done = 0, comp = 0;
  for (const id of rows.keys()) { renderItem(id); if (completed.has(id)) comp++; }
  $('nComp').textContent = comp;
  for (const a of areas) { const d = a.ids.filter(i => signoffs.has(i)).length; done += d; a.tally.textContent = a.ids.filter(i => completed.has(i)).length + ' completed · ' + d + ' ABC checked · of ' + a.ids.length; }
  $('nDone').textContent = done;
  $('barFill').style.width = (rows.size ? done / rows.size * 100 : 0) + '%';
  applyFilter();
}

function applyFilter() {
  const vis = id => { const d = signoffs.has(id), c = completed.has(id); return filter === 'all' || (filter === 'todo' && !c && !d) || (filter === 'tocheck' && c && !d) || (filter === 'done' && d) || filter === rows.get(id).kind
    || (PRIORITY[filter] && priority.get(id) === filter)
    || (filter === 'mine' && (assigned.get(id) || {}).assigned_to === me.id) || (filter === 'overdue' && isLate(id)); };
  for (const a of areas) {
    let any = false;
    for (const g of a.groups) { let ga = false; for (const id of g.ids) { const v = vis(id); rows.get(id).el.hidden = !v; ga = ga || v; } g.el.hidden = !ga; any = any || ga; }
    a.el.hidden = !any && (filter !== 'all' || a.ids.length > 0);
  }
}

// ---- sign off / attach / reopen ----------------------------------------
function openForm(id, mode) {
  const r = rows.get(id), reason = mode === 'reopen' || mode === 'undo';
  const note = h('textarea', { rows: '3', placeholder: reason ? 'Why is this being ' + (mode === 'undo' ? 'undone?' : 'reopened?') : 'What was done, or what the next person needs to know' });
  const loc = h('input', { type: 'text', placeholder: 'https://… or SharePoint > Library > Folder > File' });
  const file = h('input', { type: 'file' });
  const err = h('div', { class: 'err', role: 'alert' }); err.hidden = true;
  const p = people.get(me.id);
  const as = ' as ' + ((p && p.full_name) || me.email);
  const label = mode === 'sign' ? 'ABC check' + as : mode === 'complete' ? 'Mark completed' + as : mode === 'reopen' ? 'Reopen ABC check' : mode === 'undo' ? 'Undo completion' : 'Save attachment';
  const submit = h('button', { class: 'btn primary', type: 'submit', text: label, disabled: true });
  const check = () => { submit.disabled = !(note.value.trim() || (!reason && (loc.value.trim() || file.files.length))); };
  const f = h('form', { class: 'f', novalidate: true },
    h('label', null, reason ? 'Reason (required)' : 'Note', note),
    reason ? null : h('label', null, 'Link or file location', loc),
    reason ? null : h('label', null, 'Upload a file', file),
    mode === 'sign' || mode === 'complete' ? h('div', { class: 'hint', text: 'This needs at least one of the above. Your name and the time are recorded with it.' }) : null,
    err,
    h('div', { class: 'acts' }, submit, h('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: () => r.slot.replaceChildren() })));
  f.addEventListener('input', check); f.addEventListener('change', check);
  f.addEventListener('submit', async ev => {
    ev.preventDefault(); check(); if (submit.disabled) return;
    const fail = m => { err.textContent = m; err.hidden = false; submit.disabled = false; submit.textContent = label; };
    submit.disabled = true; submit.textContent = 'Saving…'; err.hidden = true;
    let res;
    if (reason) res = await sb.rpc(mode === 'undo' ? 'uncomplete_item' : 'reopen_item', { p_item: id, p_reason: note.value });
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
      res = await sb.rpc(mode === 'sign' ? 'sign_off' : mode === 'complete' ? 'complete_item' : 'attach_evidence', args);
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

// ---- follow-ups and recurring items --------------------------------------
const followState = f => { const t = today(); return f.due_date < t ? 'overdue' : f.remind_on <= t ? 'remind' : 'upcoming'; };
const addDays = (d, n) => { const [y, m, dd] = d.split('-').map(Number); const x = new Date(y, m - 1, dd + n); return x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0'); };

// Set or change the due date and reminder. Both are required.
function openFollow(id, slot) {
  const f = follow.get(id) || {};
  const freq = h('select', null, Object.entries(FREQ).map(([k, l]) => h('option', { value: k, selected: k === (f.frequency || 'monthly'), text: l })));
  const due = h('input', { type: 'date', value: f.due_date || '', required: true });
  const rem = h('input', { type: 'date', value: f.remind_on || '', required: true });
  const note = h('input', { type: 'text', value: f.note || '', placeholder: 'Optional: what needs doing each time' });
  const err = h('div', { class: 'err', role: 'alert' }); err.hidden = true;
  const submit = h('button', { class: 'btn primary', type: 'submit', text: f.item_id ? 'Save changes' : 'Set as recurring / follow-up' });
  const check = () => { submit.disabled = !(due.value && rem.value); };
  due.addEventListener('change', () => { if (due.value && !rem.value) { const d = addDays(due.value, -7); rem.value = d < today() ? (due.value < today() ? due.value : today()) : d; } check(); });
  const form = h('form', { class: 'f', novalidate: true },
    h('label', null, 'How often', freq),
    h('label', null, 'Due date (required)', due),
    h('label', null, 'Remind on (required)', rem, h('span', { class: 'hint', text: 'From this date the item is highlighted on the Follow-ups & recurring tab. No email is sent.' })),
    h('label', null, 'Note', note),
    err,
    h('div', { class: 'acts' }, submit, h('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: () => slot.replaceChildren() })));
  form.addEventListener('input', check);
  form.addEventListener('submit', async ev => {
    ev.preventDefault(); check(); if (submit.disabled) return;
    submit.disabled = true; err.hidden = true;
    const { error } = await sb.rpc('set_followup', { p_item: id, p_frequency: freq.value, p_due: due.value, p_remind: rem.value, p_note: note.value || null });
    if (error) { err.textContent = error.message; err.hidden = false; submit.disabled = false; return; }
    slot.replaceChildren(); await load();
  });
  check(); slot.replaceChildren(form); freq.focus();
}

// "Done" (needs a note) or "Remove" (needs a reason).
function openFollowText(id, slot, mode) {
  const text = h('textarea', { rows: '2', placeholder: mode === 'done' ? 'What was done this time' : 'Why is this no longer a follow-up or recurring item?' });
  const err = h('div', { class: 'err', role: 'alert' }); err.hidden = true;
  const submit = h('button', { class: 'btn primary', type: 'submit', text: mode === 'done' ? 'Record as done' : 'Remove', disabled: true });
  const form = h('form', { class: 'f', novalidate: true },
    h('label', null, mode === 'done' ? 'Note (required)' : 'Reason (required)', text),
    mode === 'done' ? h('div', { class: 'hint', text: 'A recurring item then moves to its next due date. A one-off follow-up is cleared.' }) : null,
    err,
    h('div', { class: 'acts' }, submit, h('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: () => slot.replaceChildren() })));
  form.addEventListener('input', () => { submit.disabled = !text.value.trim(); });
  form.addEventListener('submit', async ev => {
    ev.preventDefault(); if (!text.value.trim()) return;
    submit.disabled = true; err.hidden = true;
    const { error } = await sb.rpc(mode === 'done' ? 'followup_done' : 'clear_followup', mode === 'done' ? { p_item: id, p_note: text.value } : { p_item: id, p_reason: text.value });
    if (error) { err.textContent = error.message; err.hidden = false; submit.disabled = false; return; }
    slot.replaceChildren(); await load();
  });
  slot.replaceChildren(form); text.focus();
}

function renderFollow() {
  const list = [...follow.values()].sort((a, b) => a.due_date.localeCompare(b.due_date));
  const due = list.filter(f => followState(f) !== 'upcoming').length;
  $('tabFollow').textContent = 'Follow-ups & recurring' + (due ? ' (' + due + ' due)' : '');
  show($('tabFollow'), hasFollow);
  const byId = new Map(items.map(i => [i.id, i])), areaOf = new Map(areas.map(a => [a.n, a.title]));
  const LABEL = { overdue: 'Overdue', remind: 'Reminder due', upcoming: 'Upcoming' };
  $('followBody').replaceChildren(...list.map(f => {
    const it = byId.get(f.item_id) || {}, st = followState(f), g = assigned.get(f.item_id), slot = h('div');
    return h('div', { class: 'frow ' + st },
      h('div', { class: 'fmain' },
        h('div', { class: 't', text: it.body || f.item_id }),
        h('div', { class: 'hint', text: [it.area ? it.area + ' ' + (areaOf.get(it.area) || '') : '', priority.has(f.item_id) ? PRIORITY[priority.get(f.item_id)] + ' priority' : '', g && g.assigned_to ? 'Assigned to ' + nameOf(g.assigned_to) : 'Unassigned', f.note].filter(Boolean).join(' · ') })),
      h('div', { class: 'fcell' }, h('span', { class: 'tag ' + (st === 'upcoming' ? '' : st === 'overdue' ? 'C' : 'prog'), text: LABEL[st] }), h('div', { text: FREQ[f.frequency] || f.frequency })),
      h('div', { class: 'fcell' }, h('div', null, 'Due ', h('b', { text: fmtDay(f.due_date) })), h('div', { class: 'hint', text: 'Reminder ' + fmtDay(f.remind_on) })),
      h('div', { class: 'acts' },
        h('button', { class: 'btn primary', type: 'button', text: 'Done…', onclick: () => openFollowText(f.item_id, slot, 'done') }),
        h('button', { class: 'btn', type: 'button', text: 'Change…', onclick: () => openFollow(f.item_id, slot) }),
        h('button', { class: 'btn', type: 'button', text: 'Remove…', onclick: () => openFollowText(f.item_id, slot, 'clear') })),
      slot);
  }));
  show($('followEmpty'), !list.length);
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
      /^followup_(set|clear)$/.test(a.action) && (FREQ[d.frequency] || '') + ' · Due ' + fmtDay(d.due_date) + ' · Reminder ' + fmtDay(d.remind_on),
      a.action === 'followup_done' && 'Was due ' + fmtDay(d.was_due) + (d.next_due ? ' · Next due ' + fmtDay(d.next_due) : ' · Cleared'),
      a.action === 'set_priority' && (PRIORITY[d.priority] || 'None') + ' (was ' + (PRIORITY[d.previous_priority] || 'none') + ')',
      a.action === 'add_item' && [d.body, d.detail].filter(Boolean).join(' · '),
      a.action === 'assign' && (d.assigned_to ? 'To ' + nameOf(d.assigned_to) : 'Unassigned') + (d.due_date ? ' · Complete by ' + fmtDay(d.due_date) : ' · No date'),
      a.action === 'assign' && (d.previous_assigned_to || d.previous_due_date) && 'Was ' + (d.previous_assigned_to ? nameOf(d.previous_assigned_to) : 'unassigned') + (d.previous_due_date ? ', ' + fmtDay(d.previous_due_date) : ''),
      a.action === 'set_name' && (d.from || '(none)') + ' → ' + d.to,
      a.action === 'uncomplete' && d.previous_completed_at && 'Was completed by ' + nameOf(d.previous_completed_by) + ' on ' + fmt(d.previous_completed_at),
      a.action === 'reopen' && d.previous_signed_at && 'Was ABC checked by ' + nameOf(d.previous_signed_by) + ' on ' + fmt(d.previous_signed_at)].filter(Boolean).join(' · ');
    return h('tr', null,
      h('td', { class: 'when', text: fmt(a.at) }),
      h('td', { text: a.actor ? nameOf(a.actor) : (a.actor_email || 'System') }),
      h('td', { text: ACTION[a.action] || a.action }),
      h('td', { text: a.item_id ? a.item_id + ' ' + (body.get(a.item_id) || '') : '' }),
      h('td', { text: detail }));
  }));
}
// ---- priority board ------------------------------------------------------
// Four columns; dragging a card to another column sets its priority through the
// same audited function as the picker on the checklist.
const COLS = [['high', 'High'], ['medium', 'Medium'], ['low', 'Low'], ['', 'No priority']];
let showChecked = false, dragId = null;

async function movePriority(id, to) {
  if ((priority.get(id) || '') === to) return;
  const { error } = await sb.rpc('set_priority', { p_item: id, p_priority: to || null });
  if (error) notice('The priority could not be changed: ' + error.message); else notice('');
  await load();
}

function boardCard(it) {
  const id = it.id, s = signoffs.has(id), c = completed.has(id), g = assigned.get(id), cur = priority.get(id) || '';
  const move = h('select', { class: 'prio none', 'aria-label': 'Move to another priority' },
    COLS.map(([k, l]) => h('option', { value: k, selected: k === cur, text: k === cur ? 'In: ' + l : 'Move to: ' + l })));
  move.addEventListener('change', () => { move.disabled = true; movePriority(id, move.value); });
  const card = h('div', { class: 'card2' + (s ? ' done' : ''), draggable: 'true' },
    h('div', { class: 'ct', text: it.body }),
    h('div', { class: 'hint', text: [it.area, g && g.assigned_to ? nameOf(g.assigned_to) : '', g && g.due_date ? 'by ' + fmtDay(g.due_date) + (isLate(id) ? ' (overdue)' : '') : ''].filter(Boolean).join(' · ') }),
    h('div', { class: 'tags' }, h('span', { class: 'tag ' + it.kind, text: KIND[it.kind] }),
      s ? h('span', { class: 'tag done', text: 'ABC checked' }) : c ? h('span', { class: 'tag prog', text: 'Awaiting ABC check' }) : null, move));
  card.addEventListener('dragstart', ev => { dragId = id; ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/plain', id); card.classList.add('dragging'); });
  card.addEventListener('dragend', () => { dragId = null; card.classList.remove('dragging'); for (const c2 of document.querySelectorAll('.col.over')) c2.classList.remove('over'); });
  return card;
}

function renderBoard() {
  show($('tabBoard'), hasPriority);
  const pool = items.filter(i => showChecked || !signoffs.has(i.id));
  $('boardCols').replaceChildren(...COLS.map(([k, l]) => {
    const mine = pool.filter(i => (priority.get(i.id) || '') === k);
    const col = h('div', { class: 'col ' + (k || 'none') },
      h('div', { class: 'colt' }, h('b', { text: l }), h('span', { class: 'tally', text: String(mine.length) })),
      h('div', { class: 'colbody' }, mine.length ? mine.map(boardCard) : h('div', { class: 'hint colempty', text: 'Drop items here' })));
    col.addEventListener('dragover', ev => { if (dragId) { ev.preventDefault(); ev.dataTransfer.dropEffect = 'move'; col.classList.add('over'); } });
    col.addEventListener('dragleave', ev => { if (!col.contains(ev.relatedTarget)) col.classList.remove('over'); });
    col.addEventListener('drop', ev => { ev.preventDefault(); col.classList.remove('over'); const id = dragId || ev.dataTransfer.getData('text/plain'); dragId = null; if (rows.has(id)) movePriority(id, k); });
    return col;
  }));
  $('boardToggle').textContent = showChecked ? 'Hide ABC checked items' : 'Show ABC checked items';
}
$('boardToggle').addEventListener('click', () => { showChecked = !showChecked; renderBoard(); });

function tab(v) {
  view = v;
  show($('areas'), v === 'list'); show($('filters'), v === 'list'); show($('follow'), v === 'follow'); show($('board'), v === 'board'); show($('audit'), v === 'audit');
  for (const [id, k] of [['tabList', 'list'], ['tabFollow', 'follow'], ['tabBoard', 'board'], ['tabAudit', 'audit']]) $(id).setAttribute('aria-pressed', v === k ? 'true' : 'false');
  if (v === 'audit') loadAudit();
}
$('tabList').addEventListener('click', () => tab('list'));
$('tabFollow').addEventListener('click', () => tab('follow'));
$('tabBoard').addEventListener('click', () => tab('board'));
$('tabAudit').addEventListener('click', () => tab('audit'));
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
