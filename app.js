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
const SIDE = { handover: 'Handover team (James / Matt)', abc: 'ABC' };
const ACTION = { temp_password: 'Set a temporary password', password_changed: 'Changed password', require_password_change: 'Required a password change', direct_change: 'Direct database change', new_login: 'Login created', set_user_name: 'Changed a person’s name', claim_admin: 'Became administrator', set_role: 'Changed role', accept: 'Accepted assignment', not_applicable: 'Marked not applicable', restore: 'Restored item', final_signoff: 'Final sign-off', reopen_handover: 'Handover reopened', set_priority: 'Changed priority', followup_set: 'Set follow-up / recurring', followup_done: 'Follow-up done', followup_clear: 'Follow-up removed', update: 'Updated', sign_off: 'ABC checked', attach: 'Attached', reopen: 'ABC check reopened', complete: 'Completed', uncomplete: 'Completion undone', migrate: 'Migrated', set_name: 'Changed name', assign: 'Assigned', add_item: 'Added task', seed: 'Loaded' };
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
const closures = new Map();        // item id -> not-applicable closure
let closeout = null, hasRoles = false;
const my = () => (me && people.get(me.id)) || {};
// The handover team works only on its own column: complete, undo, add notes, accept.
const restricted = () => hasRoles && my().side === 'handover' && !my().is_admin;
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
  otpType = 'email'; $('verifyBtn').textContent = 'Sign in';
  show($('codeStep'), true); loginMsg('', 'Email sent to ' + email + '. Open the link in it on this device. If the email shows a code, you can enter that below instead.'); $('code').focus();
});
// Forgot password: email a reset link and code. Either one signs the person in to a
// screen where they must choose a new password.
let otpType = 'email';
const getRecovering = () => { try { return sessionStorage.getItem('tawa-recovering') === '1'; } catch (e) { return recoveringMem; } };
let recoveringMem = false;
const setRecovering = on => { recoveringMem = on; try { on ? sessionStorage.setItem('tawa-recovering', '1') : sessionStorage.removeItem('tawa-recovering'); } catch (e) { /* storage unavailable */ } };
$('forgotBtn').addEventListener('click', async () => {
  const email = $('email').value.trim();
  if (!email) return loginMsg('Enter your email address first, then choose “Forgot your password?”.');
  $('forgotBtn').disabled = true; loginMsg();
  const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname });
  $('forgotBtn').disabled = false;
  if (error) return loginMsg(/rate limit/i.test(error.message) ? 'Too many emails have been sent in the last hour. Try again later, or ask an administrator to reset your password.' : 'Could not send the email: ' + error.message);
  otpType = 'recovery'; show($('codeStep'), true); $('verifyBtn').textContent = 'Continue';
  loginMsg('', 'If ' + email + ' has a login, a password reset email is on its way. Open the link in it on this device. If the email shows a code, you can enter that below instead.'); $('code').focus();
});
$('verifyBtn').addEventListener('click', async () => {
  const token = $('code').value.replace(/\s/g, '');
  if (!token) return loginMsg('Enter the code from the email.');
  $('verifyBtn').disabled = true;
  if (otpType === 'recovery') setRecovering(true);
  const { error } = await sb.auth.verifyOtp({ email: $('email').value.trim(), token, type: otpType });
  $('verifyBtn').disabled = false;
  if (error) { setRecovering(false); loginMsg('That code did not work. Check it, or request a new one.'); }
});

$('pwGate').addEventListener('submit', async ev => {
  ev.preventDefault();
  const a = $('pw1').value, b = $('pw2').value, err = $('pwErr'), btn = $('pwSave');
  const fail = m => { err.textContent = m; err.hidden = false; btn.disabled = false; };
  if (a.length < 10) return fail('Use at least 10 characters.');
  if (a !== b) return fail('The two passwords do not match.');
  btn.disabled = true; err.hidden = true;
  const up = await sb.auth.updateUser({ password: a });
  if (up.error) return fail(/different from the old/i.test(up.error.message) ? 'Choose a password different from the one you were given.' : up.error.message);
  const done = await sb.rpc('password_changed');
  if (done.error) return fail(done.error.message);
  $('pw1').value = $('pw2').value = ''; btn.disabled = false; setRecovering(false);
  await load();
});
$('pwOut').addEventListener('click', () => { setRecovering(false); sb.auth.signOut(); });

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
  if (hasRoles) w.append(' · ', h('span', { text: 'Role: ' + (SIDE[my().side] || 'none yet') + (my().is_admin ? ', administrator' : '') }));
  w.append(' · ', h('button', { class: 'linkbtn', type: 'button', text: 'Set password', onclick: () => {
    const input = h('input', { type: 'password', id: 'newPw', autocomplete: 'new-password', placeholder: 'New password (8+ characters)' });
    const save = h('button', { class: 'btn primary', type: 'button', text: 'Save', onclick: async () => {
      if (input.value.length < 8) return notice('Use at least 8 characters for the password.');
      save.disabled = true;
      const { error } = await sb.auth.updateUser({ password: input.value });
      if (error) { save.disabled = false; return notice(error.message); }
      await sb.rpc('password_changed');   // records the change in the audit log
      notice('Password saved. Use it with your email next time you sign in.'); renderWho();
    } });
    w.replaceChildren(h('span', { class: 'inline' }, input, save, h('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: renderWho })));
    input.focus();
  } }));
  w.append(' · ', h('button', { class: 'linkbtn', type: 'button', text: 'Sign out', onclick: () => sb.auth.signOut() }));
}

// ---- data -------------------------------------------------------------
async function load() {
  const [a, i, e, s, p, g, c, fu, pr, cl, co] = await Promise.all([
    sb.from('areas').select('*').order('sort'),
    sb.from('items').select('*').order('sort'),
    sb.from('evidence').select('*').order('created_at', { ascending: true, nullsFirst: true }),
    sb.from('signoffs').select('*'),
    sb.from('profiles').select('*'),
    sb.from('assignments').select('*'),
    sb.from('completions').select('*'),
    sb.from('followups').select('*'),
    sb.from('priorities').select('*'),
    sb.from('closures').select('*'),
    sb.from('closeout').select('*'),
  ]);
  const err = a.error || i.error || e.error || s.error || p.error;
  if (err) { notice('Could not load the checklist: ' + err.message); return; }
  // Assignments arrive with a later schema version; the rest still works without them.
  hasRoles = !cl.error && !co.error && p.data.some(x => 'side' in x);
  closures.clear(); if (!cl.error) for (const x of cl.data) closures.set(x.item_id, x);
  closeout = (!co.error && co.data[0]) || null;
  priority.clear(); hasPriority = !pr.error; if (hasPriority) for (const x of pr.data) priority.set(x.item_id, x.priority);
  follow.clear(); hasFollow = !fu.error; if (hasFollow) for (const x of fu.data) follow.set(x.item_id, x);
  completed.clear(); hasStages = !c.error; if (hasStages) for (const x of c.data) completed.set(x.item_id, x);
  assigned.clear(); hasAssign = !g.error; if (hasAssign) for (const x of g.data) assigned.set(x.item_id, x);
  people.clear(); for (const x of p.data) people.set(x.id, x);
  signoffs.clear(); for (const x of s.data) signoffs.set(x.item_id, x);
  evidence.clear(); for (const x of e.data) { if (!evidence.has(x.item_id)) evidence.set(x.item_id, []); evidence.get(x.item_id).push(x); }
  if (!built || i.data.length !== items.length || a.data.length !== areas.length) { areas = a.data; items = i.data; build(); }
  notice("");
  // A new login must set its own password before it can see or do anything else.
  const forced = !!my().must_change_password, gate = forced || getRecovering();
  $('pwTitle').textContent = forced ? 'Set your own password' : 'Choose a new password';
  $('pwLede').textContent = forced ? 'You signed in with a password someone else gave you. Choose your own before you continue, so that everything recorded under your name is yours alone.'
    : 'You asked to reset your password. Choose a new one to continue.';
  show($('pwGate'), gate); show($('appBody'), !gate);
  if (gate) { renderWho(); $('pw1').focus(); return; }
  if (!items.length) notice('Signed in, but the checklist is empty. Run the seed SQL file in Supabase to load the items.');
  renderWho(); renderAll();
  renderFollow(); renderBoard(); renderPeople(); renderClose(); renderCalendar();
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
      const r = { kind: it.kind, c1: h('div', { class: 'stage' }), c2: h('div', { class: 'stage' }), tags: h('div', { class: 'tags' }), fol: h('div', { class: 'asg' }), na: h('div', { class: 'asg' }), asg: h('div', { class: 'asg' }), sig: h('div', { class: 'sig' }), ev: h('ul', { class: 'ev' }), acts: h('div', { class: 'acts' }), slot: h('div') };
      r.el = h('div', { class: 'item' },
        h('div', { class: 'main' },
          h('div', { class: 'txt' }, h('div', { class: 't', text: it.body }), detailNode(it.detail),
            it.created_by ? h('div', { class: 'hint', text: 'Added by ' + nameOf(it.created_by) + ' · ' + fmt(it.created_at) }) : null, r.tags),
          h('div', { class: 'below' }, r.na, r.asg, r.fol, r.ev, r.acts)),
        r.c1, r.c2, r.slot);
      rows.set(it.id, r); a.ids.push(it.id); g.ids.push(it.id); g.el.append(r.el);
    }
    a.addSlot = h('div');
    a.addRow = h('div', { class: 'addrow' }, h('button', { class: 'btn', type: 'button', text: 'Add a task to this area…', onclick: () => openAdd(a) }), a.addSlot);
    a.el.append(a.addRow);
    root.append(a.el);
  }
  $('nAll').textContent = rows.size;
  const defs = [['all', 'All'], ['todo', 'To complete'], ['tocheck', 'Awaiting ABC check'], ['done', 'ABC checked'], ['A', 'Actions'], ['C', 'Critical'], ['I', 'Inform'], ['high', 'High priority'], ['medium', 'Medium priority'], ['low', 'Low priority'], ['mine', 'Assigned to me'], ['accept', 'Awaiting my acceptance'], ['na', 'Not applicable'], ['overdue', 'Overdue']];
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

const isLate = id => { const g = assigned.get(id); return !!(g && g.due_date && !signoffs.has(id) && !completed.has(id) && !closures.has(id) && g.due_date < today()); };

// One sign-off column cell: who and when, or the button to do it.
function stageCell(el, label, rec, by, at, doText, onDo, undoText, onUndo, hint) {
  el.classList.toggle('on', !!rec);
  el.replaceChildren(...[
    h('div', { class: 'stagelabel', text: label }),
    rec ? h('div', { class: 'stagewho' }, h('span', { class: 'tick', 'aria-hidden': 'true', text: '✓' }), by ? nameOf(by) : 'Handover document') : null,
    rec && at ? h('div', { class: 'stagewhen', text: fmt(at) }) : null,
    !rec && onDo ? h('button', { class: 'btn primary', type: 'button', text: doText, onclick: onDo }) : null,
    !rec && !onDo && hint ? h('div', { class: 'hint', text: hint }) : null,
    rec && onUndo ? h('button', { class: 'linkbtn', type: 'button', text: undoText, onclick: onUndo }) : null,
  ].filter(Boolean));
}

// A one-field form for actions that need a reason or statement.
function textForm(slot, o) {
  const text = h('textarea', { rows: '2', placeholder: o.placeholder || '' });
  const err = h('div', { class: 'err', role: 'alert' }); err.hidden = true;
  const submit = h('button', { class: 'btn primary', type: 'submit', text: o.button, disabled: true });
  const form = h('form', { class: 'f', novalidate: true },
    h('label', null, o.label, text), o.hint ? h('div', { class: 'hint', text: o.hint }) : null, err,
    h('div', { class: 'acts' }, submit, h('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: () => slot.replaceChildren() })));
  form.addEventListener('input', () => { submit.disabled = !text.value.trim(); });
  form.addEventListener('submit', async ev => {
    ev.preventDefault(); if (!text.value.trim()) return;
    submit.disabled = true; err.hidden = true;
    const { error } = await o.run(text.value);
    if (error) { err.textContent = error.message; err.hidden = false; submit.disabled = false; return; }
    slot.replaceChildren(); await load();
  });
  slot.replaceChildren(form); text.focus();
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
  const na = closures.get(id), mine = my(), locked = !!closeout;
  r.el.classList.toggle('done', !!s || !!na); r.el.classList.toggle('na', !!na);
  r.tags.replaceChildren(...[h('span', { class: 'tag ' + r.kind, text: KIND[r.kind] }),
    na ? h('span', { class: 'tag', text: 'Not applicable' }) : s ? h('span', { class: 'tag done', text: 'ABC checked' }) : c ? h('span', { class: 'tag prog', text: 'Awaiting ABC check' }) : ev.length ? h('span', { class: 'tag prog', text: 'In progress' }) : null,
    hasPriority ? (restricted() ? (priority.has(id) ? h('span', { class: 'tag', text: PRIORITY[priority.get(id)] + ' priority' }) : null) : prioritySelect(id)) : null].filter(Boolean));
  r.na.replaceChildren(...(na ? [h('b', { text: 'Not applicable: ' }), na.reason, h('span', { class: 'hint', text: ' · ' + nameOf(na.closed_by) + ' · ' + fmt(na.closed_at) })] : []));
  show(r.na, !!na);
  const g = assigned.get(id), late = isLate(id);
  r.asg.replaceChildren(...(g ? [
    g.assigned_to ? h('span', null, 'Assigned to ', h('b', { text: nameOf(g.assigned_to) })) : h('span', { text: 'Unassigned' }),
    g.assigned_to && hasRoles ? h('span', { class: g.accepted_at ? '' : 'late', text: g.accepted_at ? ' · Accepted ' + fmt(g.accepted_at) : ' · Not yet accepted' }) : null,
    g.due_date ? h('span', { class: late ? 'late' : '' , text: ' · Complete by ' + fmtDay(g.due_date) + (late ? ' (overdue)' : '') }) : null,
    hasRoles && g.assigned_to === me.id && !g.accepted_at ? h('button', { class: 'btn primary acceptbtn', type: 'button', text: 'Accept this item', onclick: async ev => {
      ev.target.disabled = true;
      const { error } = await sb.rpc('accept_assignment', { p_item: id });
      if (error) notice(error.message); else notice('');
      await load();
    } }) : null,
  ].filter(Boolean) : []));
  show(r.asg, !!g);
  const fo = follow.get(id), st = fo && followState(fo);
  r.fol.replaceChildren(...(fo ? [h('b', { text: FREQ[fo.frequency] || fo.frequency }),
    h('span', { class: st === 'overdue' ? 'late' : '', text: ' · Due ' + fmtDay(fo.due_date) + (st === 'overdue' ? ' (overdue)' : '') }),
    h('span', { class: st === 'remind' ? 'late' : '', text: ' · Reminder ' + fmtDay(fo.remind_on) + (st === 'remind' ? ' (now)' : '') })] : []));
  show(r.fol, !!fo);
  // Who may act: the handover team completes, the ABC side checks. Before roles exist, anyone may.
  const canComplete = !locked && !na && (!hasRoles || mine.side === 'handover');
  const canCheck = !locked && !na && (!hasRoles || mine.side === 'abc');
  const ready = r.kind === 'I' || !!c || !hasRoles;
  show(r.c1, hasStages);
  if (hasStages) stageCell(r.c1, STAGE1 + ' completed', c, c && c.completed_by, c && c.completed_at,
    'Mark completed…', canComplete ? () => openForm(id, 'complete') : null, 'Undo…', canComplete && !s ? () => openForm(id, 'undo') : null,
    na ? 'Not applicable' : locked ? 'Handover closed' : 'Handover team only');
  stageCell(r.c2, STAGE2 + ' checked', s, s && s.signed_by, s && s.signed_at,
    'ABC check…', canCheck && ready ? () => openForm(id, 'sign') : null, 'Reopen…', canCheck ? () => openForm(id, 'reopen') : null,
    na ? 'Not applicable' : locked ? 'Handover closed' : !ready ? 'After completion' : 'ABC side only');
  r.ev.replaceChildren(...ev.map(evLine)); show(r.ev, ev.length > 0);
  const canClose = hasRoles && !locked && (mine.side === 'abc' || mine.is_admin);
  r.acts.replaceChildren(...[
    h('button', { class: 'btn', type: 'button', text: 'Attach note, link or file…', onclick: () => openForm(id, 'attach') }),
    hasAssign && !restricted() && h('button', { class: 'btn', type: 'button', text: assigned.has(id) ? 'Change assignment…' : 'Assign…', onclick: () => openAssign(id) }),
    hasFollow && !restricted() && h('button', { class: 'btn', type: 'button', text: follow.has(id) ? 'Change recurring / follow-up…' : 'Recurring / follow-up…', onclick: () => openFollow(id, rows.get(id).slot) }),
    canClose && !na && !s && h('button', { class: 'btn', type: 'button', text: 'Not applicable…', onclick: () => textForm(r.slot, { label: 'Why is this item not applicable? (required)', placeholder: 'For example: 2027 delivery is not proceeding', button: 'Mark not applicable', run: t => sb.rpc('mark_not_applicable', { p_item: id, p_reason: t }) }) }),
    canClose && na && h('button', { class: 'btn', type: 'button', text: 'Restore…', onclick: () => textForm(r.slot, { label: 'Why is this item being restored? (required)', button: 'Restore item', run: t => sb.rpc('restore_item', { p_item: id, p_reason: t }) }) }),
  ].filter(Boolean));
}

function renderAll() {
  let done = 0, comp = 0, na = 0;
  for (const id of rows.keys()) { renderItem(id); if (closures.has(id)) na++; else { if (completed.has(id)) comp++; if (signoffs.has(id)) done++; } }
  const total = rows.size - na;
  $('nComp').textContent = comp; $('nDone').textContent = done; $('nAll').textContent = total;
  $('nNa').textContent = na ? ' · ' + na + ' not applicable' : '';
  for (const a of areas) { const live = a.ids.filter(i => !closures.has(i)); a.tally.textContent = live.filter(i => completed.has(i)).length + ' completed · ' + live.filter(i => signoffs.has(i)).length + ' ABC checked · of ' + live.length; }
  $('barFill').style.width = (total ? done / total * 100 : 0) + '%';
  for (const a of areas) if (a.addRow) show(a.addRow, !restricted() && !closeout);
  $('closedBanner').textContent = closeout ? 'This handover was closed by ' + nameOf(closeout.signed_by) + ' on ' + fmt(closeout.signed_at) + '. Sign-off changes are locked; notes, attachments and follow-ups still work.' : '';
  show($('closedBanner'), !!closeout);
  applyFilter();
}

function applyFilter() {
  const vis = id => {
    const d = signoffs.has(id), c = completed.has(id), na = closures.has(id), g = assigned.get(id) || {};
    return filter === 'all' || (filter === 'na' && na) || filter === rows.get(id).kind
      || (PRIORITY[filter] && priority.get(id) === filter) || (filter === 'mine' && g.assigned_to === me.id)
      || (!na && ((filter === 'todo' && !c && !d) || (filter === 'tocheck' && c && !d) || (filter === 'done' && d)
        || (filter === 'overdue' && isLate(id)) || (filter === 'accept' && g.assigned_to === me.id && !g.accepted_at)));
  };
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
      restricted() ? h('div') : h('div', { class: 'acts' },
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
      a.action === 'set_role' && (d.user_email || '') + ': ' + (SIDE[d.side] || 'no role') + (d.admin ? ', administrator' : '') + ' (was ' + (SIDE[d.previous_side] || 'no role') + (d.previous_admin ? ', administrator' : '') + ')',
      a.action === 'restore' && d.previous_reason && 'Was not applicable: ' + d.previous_reason,
      a.action === 'direct_change' && 'Table: ' + d.table + ' · ' + d.operation + (d.rows ? ' of ' + d.rows + ' row(s)' : '') + ' · made outside the app as ' + d.database_user,
      a.action === 'new_login' && (d.user_email || ''),
      (a.action === 'require_password_change' || a.action === 'temp_password') && (d.user_email || ''),
      a.action === 'password_changed' && (d.required ? 'Required change at first sign-in' : 'Changed by choice'),
      a.action === 'set_user_name' && (d.user_email || '') + ': ' + (d.from || '(none)') + ' → ' + d.to,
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
  const lock = restricted();
  const card = h('div', { class: 'card2' + (s ? ' done' : '') + (lock ? ' fixed' : ''), draggable: lock ? 'false' : 'true' },
    h('div', { class: 'ct', text: it.body }),
    h('div', { class: 'hint', text: [it.area, g && g.assigned_to ? nameOf(g.assigned_to) : '', g && g.due_date ? 'by ' + fmtDay(g.due_date) + (isLate(id) ? ' (overdue)' : '') : ''].filter(Boolean).join(' · ') }),
    h('div', { class: 'tags' }, h('span', { class: 'tag ' + it.kind, text: KIND[it.kind] }),
      s ? h('span', { class: 'tag done', text: 'ABC checked' }) : c ? h('span', { class: 'tag prog', text: 'Awaiting ABC check' }) : null, lock ? null : move));
  if (lock) return card;
  card.addEventListener('dragstart', ev => { dragId = id; ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/plain', id); card.classList.add('dragging'); });
  card.addEventListener('dragend', () => { dragId = null; card.classList.remove('dragging'); for (const c2 of document.querySelectorAll('.col.over')) c2.classList.remove('over'); });
  return card;
}

function renderBoard() {
  show($('tabBoard'), hasPriority);
  const pool = items.filter(i => !closures.has(i.id) && (showChecked || !signoffs.has(i.id)));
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

// ---- people and roles ----------------------------------------------------
function renderPeople() {
  show($('tabPeople'), hasRoles); show($('tabClose'), hasRoles);
  if (!hasRoles) return;
  const admin = !!my().is_admin, list = [...people.values()].sort((a, b) => (a.full_name || a.email).localeCompare(b.full_name || b.email));
  show($('claimBox'), !list.some(p => p.is_admin));
  $('peopleBody').replaceChildren(...list.map(p => {
    const side = h('select', { 'aria-label': 'Role for ' + p.email }, h('option', { value: '', selected: !p.side, text: 'No role' }),
      Object.entries(SIDE).map(([k, l]) => h('option', { value: k, selected: k === p.side, text: l })));
    const adm = h('input', { type: 'checkbox', 'aria-label': 'Administrator: ' + p.email }); adm.checked = !!p.is_admin;
    const save = async () => {
      side.disabled = adm.disabled = true;
      const { error } = await sb.rpc('set_user_role', { p_user: p.id, p_side: side.value || null, p_admin: adm.checked });
      if (error) notice(error.message); else notice('');
      await load();
    };
    side.addEventListener('change', save); adm.addEventListener('change', save);
    const nameCell = h('td');
    const showName = () => nameCell.replaceChildren((p.full_name || '(no name yet)') + (p.id === me.id ? ' (you)' : ''),
      admin ? h('button', { class: 'linkbtn editname', type: 'button', text: p.full_name ? 'Change' : 'Add name', onclick: editName }) : '');
    const editName = () => {
      const input = h('input', { type: 'text', value: p.full_name || '', placeholder: 'Full name', 'aria-label': 'Name for ' + p.email });
      const ok = h('button', { class: 'btn primary', type: 'button', text: 'Save', onclick: async () => {
        if (!input.value.trim()) return notice('Enter a name.');
        ok.disabled = true;
        const { error } = await sb.rpc('set_user_name', { p_user: p.id, p_name: input.value });
        if (error) { ok.disabled = false; return notice(error.message); }
        notice(''); await load();
      } });
      nameCell.replaceChildren(h('span', { class: 'inline' }, input, ok, h('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: showName })));
      input.focus();
    };
    showName();
    // Password column: status, and for administrators a way to reset someone else's.
    const pwCell = h('td');
    const showPw = () => {
      if (!('must_change_password' in p)) return pwCell.replaceChildren();
      const status = p.must_change_password ? 'Must set a new password at next sign-in' : 'Set';
      if (!admin || p.id === me.id) return pwCell.replaceChildren(status);
      pwCell.replaceChildren(h('div', { text: status }),
        h('button', { class: 'linkbtn', type: 'button', text: 'Set temporary password', onclick: editPw }),
        p.must_change_password ? '' : ' · ',
        p.must_change_password ? '' : h('button', { class: 'linkbtn', type: 'button', text: 'Require a new password', onclick: async ev => {
          ev.target.disabled = true;
          const { error } = await sb.rpc('require_password_change', { p_user: p.id });
          if (error) notice(error.message); else notice('');
          await load();
        } }));
    };
    const editPw = () => {
      const input = h('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: 'At least 10 characters', 'aria-label': 'Temporary password for ' + p.email });
      const gen = h('button', { class: 'btn', type: 'button', text: 'Generate', onclick: () => {
        const set = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789', buf = new Uint32Array(14);
        crypto.getRandomValues(buf); input.value = [...buf].map(n => set[n % set.length]).join('');
      } });
      const ok = h('button', { class: 'btn primary', type: 'button', text: 'Save', onclick: async () => {
        const pw = input.value;
        if (pw.length < 10) return notice('Use at least 10 characters for the temporary password.');
        ok.disabled = true;
        const { error } = await sb.rpc('admin_set_temp_password', { p_user: p.id, p_password: pw });
        if (error) { ok.disabled = false; return notice('The temporary password could not be set: ' + error.message); }
        await load();
        notice('Temporary password for ' + p.email + ' is: ' + pw + '   Give it to them privately. It is not stored anywhere you can read it again, and they must replace it when they sign in.');
      } });
      pwCell.replaceChildren(h('span', { class: 'inline' }, input, gen, ok, h('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: showPw })));
      input.focus();
    };
    showPw();
    return h('tr', null, nameCell, h('td', { text: p.email }),
      h('td', null, admin ? side : (SIDE[p.side] || 'No role')), h('td', null, admin ? adm : (p.is_admin ? 'Yes' : '')),
      pwCell);
  }));
}
$('claimBtn').addEventListener('click', async () => {
  const { error } = await sb.rpc('claim_admin');
  if (error) notice(error.message); else notice('');
  await load();
});

// ---- close-out: register export and final sign-off ------------------------
function download(name, rowsOut) {
  const esc = v => { const t = v == null ? '' : String(v); return /[",\n\r]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
  const blob = new Blob(['\ufeff' + rowsOut.map(r => r.map(esc).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = h('a', { href: URL.createObjectURL(blob), download: name }); document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
const who = id => { const p = id && people.get(id); return p ? (p.full_name ? p.full_name + ' <' + p.email + '>' : p.email) : ''; };
function exportRegister() {
  const areaOf = new Map(areas.map(a => [a.n, a.title]));
  const out = [['Item', 'Area', 'Group', 'Type', 'Task', 'Status', 'Priority', 'Assigned to', 'Accepted', 'Complete by', 'Completed by', 'Completed at', 'ABC checked by', 'ABC checked at', 'Not applicable reason', 'Not applicable by', 'Recurring', 'Next due', 'Evidence and notes']];
  for (const it of items) {
    const id = it.id, s = signoffs.get(id), c = completed.get(id), n = closures.get(id), g = assigned.get(id) || {}, f = follow.get(id);
    const ev = (evidence.get(id) || []).map(e => [e.created_at ? fmt(e.created_at) : 'Handover document', who(e.created_by), e.kind, e.note, e.location && 'Location: ' + e.location, e.file_name && 'File: ' + e.file_name].filter(Boolean).join(' | ')).join('\n');
    out.push([id, it.area + ' ' + (areaOf.get(it.area) || ''), it.grp, KIND[it.kind], it.body,
      n ? 'Not applicable' : s ? 'ABC checked' : c ? 'Completed, awaiting ABC check' : 'Outstanding', PRIORITY[priority.get(id)] || '',
      who(g.assigned_to), g.accepted_at ? fmt(g.accepted_at) : '', g.due_date || '',
      c ? (who(c.completed_by) || 'Handover document') : '', c ? fmt(c.completed_at) : '', s ? who(s.signed_by) : '', s ? fmt(s.signed_at) : '',
      n ? n.reason : '', n ? who(n.closed_by) : '', f ? FREQ[f.frequency] : '', f ? f.due_date : '', ev]);
  }
  download('tawa-handover-register-' + today() + '.csv', out);
}
async function exportAudit() {
  const { data, error } = await sb.from('audit_log').select('*').order('id', { ascending: true }).limit(10000);
  if (error) return notice('Could not load the audit log: ' + error.message);
  const out = [['When', 'Who', 'Action', 'Item', 'Details']];
  for (const a of data) out.push([a.at, a.actor ? who(a.actor) : (a.actor_email || 'System'), ACTION[a.action] || a.action, a.item_id || '', JSON.stringify(a.details || {})]);
  download('tawa-handover-audit-' + today() + '.csv', out);
}
$('expRegister').addEventListener('click', exportRegister);
$('expAudit').addEventListener('click', exportAudit);

function renderClose() {
  if (!hasRoles) return;
  const total = rows.size, na = closures.size, done = [...rows.keys()].filter(id => !closures.has(id) && signoffs.has(id)).length, out = total - na - done;
  $('closeStats').textContent = done + ' ABC checked · ' + na + ' not applicable · ' + out + ' outstanding · ' + total + ' items in total';
  const box = $('closeBox'), slot = h('div'), admin = !!my().is_admin;
  if (closeout) box.replaceChildren(
    h('p', null, h('b', { text: 'Closed by ' + nameOf(closeout.signed_by) + ' on ' + fmt(closeout.signed_at) + '.' })),
    h('p', { text: closeout.note }),
    admin ? h('button', { class: 'btn', type: 'button', text: 'Reopen the handover…', onclick: () => textForm(slot, { label: 'Why is the handover being reopened? (required)', button: 'Reopen handover', run: t => sb.rpc('reopen_handover', { p_reason: t }) }) }) : null, slot);
  else box.replaceChildren(
    h('p', { text: out ? out + ' item(s) are still outstanding. Each must be ABC checked or marked not applicable before the final sign-off.' : 'Nothing is outstanding. The handover can be given its final sign-off.' }),
    admin ? h('button', { class: 'btn primary', type: 'button', text: 'Give the final sign-off…', disabled: out > 0 || !total, onclick: () => textForm(slot, { label: 'Closing statement (required)', placeholder: 'For example: All items checked and accepted. Handover complete.', button: 'Sign off the handover as ' + (my().full_name || me.email), hint: 'This locks completions, checks and not-applicable changes until an administrator reopens the handover.', run: t => sb.rpc('final_signoff', { p_note: t }) }) })
      : h('p', { class: 'hint', text: 'Only an administrator can give the final sign-off.' }), slot);
}

// ---- calendar ------------------------------------------------------------
// A month view of everything with a date: complete-by dates, follow-ups, recurring
// items (projected forward) and reminders. Each person has their own colour.
const PALETTE = ['#0072B2', '#D55E00', '#009E73', '#CC79A7', '#B8860B', '#56B4E9', '#7A5CCB', '#B0413E'];
const personColor = id => { if (!id) return null; const ids = [...people.keys()].sort(); return PALETTE[ids.indexOf(id) % PALETTE.length]; };
const shortName = id => { const p = id && people.get(id); return p ? (p.full_name || p.email.split('@')[0]) : 'Unassigned'; };
const ymd = (y, m, d) => { const x = new Date(y, m, d); return x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0'); };
const STEP = { weekly: [0, 7], fortnightly: [0, 14], monthly: [1, 0], quarterly: [3, 0], halfyearly: [6, 0], yearly: [12, 0] };
let calY = new Date().getFullYear(), calM = new Date().getMonth();
const calHidden = new Set();       // people switched off in the legend ('' = unassigned)

// Every dated entry between two dates (inclusive).
function calendarEvents(from, to) {
  const out = [], add = (date, id, type, extra) => { if (date >= from && date <= to && !closures.has(id)) out.push(Object.assign({ date, id, type, person: (assigned.get(id) || {}).assigned_to || null }, extra)); };
  for (const g of assigned.values()) if (g.due_date) add(g.due_date, g.item_id, 'due');
  for (const f of follow.values()) {
    add(f.remind_on, f.item_id, 'remind');
    add(f.due_date, f.item_id, 'follow', { freq: f.frequency });
    const st = STEP[f.frequency]; if (!st) continue;
    const [y, m, d] = f.due_date.split('-').map(Number);
    for (let k = 1; k < 400; k++) {              // later occurrences of a recurring item
      const date = ymd(y, m - 1 + st[0] * k, d + st[1] * k);
      if (date > to) break;
      add(date, f.item_id, 'follow', { freq: f.frequency, projected: true });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.type.localeCompare(b.type));
}

function goToItem(id) {
  const r = rows.get(id); if (!r) return;
  filter = 'all'; for (const b of $('filters').children) b.setAttribute('aria-pressed', b.dataset.f === 'all' ? 'true' : 'false');
  applyFilter(); tab('list');
  r.el.scrollIntoView({ block: 'center' }); r.el.classList.add('flash'); setTimeout(() => r.el.classList.remove('flash'), 2500);
}

function calChip(e, withDate) {
  const it = items.find(i => i.id === e.id) || {}, col = personColor(e.person);
  const doneNow = !e.projected && (e.type === 'due' ? (signoffs.has(e.id) || completed.has(e.id)) : false);
  const late = !e.projected && !doneNow && e.type !== 'remind' && e.date < today();
  const kind = e.type === 'remind' ? 'Reminder' : e.type === 'due' ? 'Complete by' : e.freq === 'once' ? 'Follow-up' : (FREQ[e.freq] || 'Recurring');
  const chip = h('button', { class: 'cchip ' + e.type + (doneNow ? ' done' : '') + (late ? ' late' : '') + (e.projected ? ' projected' : '') + (col ? '' : ' nobody'), type: 'button',
    title: kind + ' · ' + shortName(e.person) + ' · ' + (it.body || e.id) + (late ? ' · overdue' : '') + (e.projected ? ' · projected from the recurring schedule' : ''),
    onclick: () => goToItem(e.id) },
    withDate ? h('span', { class: 'cdate', text: fmtDay(e.date) }) : null,
    h('span', { class: 'ckind', text: (e.type === 'remind' ? 'Reminder' : e.type === 'follow' ? (e.freq === 'once' ? 'Follow-up' : 'Recurring') : 'Due') + ' · ' + shortName(e.person) }),
    h('span', { class: 'ctext', text: it.body || e.id }));
  if (col) chip.style.setProperty('--pc', col);
  // Dated entries can be dragged to another day; later occurrences of a recurring item
  // follow its schedule, and the handover team cannot change dates.
  if (!withDate && !e.projected && !restricted()) {
    chip.draggable = true; chip.classList.add('movable');
    chip.addEventListener('dragstart', ev => { calDrag = e; ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/plain', e.id); chip.classList.add('dragging'); });
    chip.addEventListener('dragend', () => { calDrag = null; chip.classList.remove('dragging'); for (const c of document.querySelectorAll('.cday.over')) c.classList.remove('over'); });
  }
  return chip;
}

// Move a dated entry to another day, through the same audited functions as the forms.
let calDrag = null;
async function moveDate(e, date) {
  if (!e || e.date === date) return;
  let res;
  if (e.type === 'due') {
    const g = assigned.get(e.id) || {};
    res = await sb.rpc('assign_item', { p_item: e.id, p_assignee: g.assigned_to || null, p_due: date });
  } else {
    const f = follow.get(e.id); if (!f) return;
    let due = f.due_date, rem = f.remind_on;
    if (e.type === 'follow') {                    // keep the same number of days between reminder and due date
      const gap = Math.round((new Date(f.due_date + 'T00:00') - new Date(f.remind_on + 'T00:00')) / 86400000);
      due = date; rem = addDays(date, -gap);
    } else rem = date;
    res = await sb.rpc('set_followup', { p_item: e.id, p_frequency: f.frequency, p_due: due, p_remind: rem, p_note: f.note || null });
  }
  notice(res.error ? 'The date could not be changed: ' + res.error.message : '');
  await load();
}

function renderCalendar() {
  show($('tabCal'), hasAssign || hasFollow);
  const first = new Date(calY, calM, 1), lead = (first.getDay() + 6) % 7;            // weeks start on Monday
  const days = new Date(calY, calM + 1, 0).getDate(), cells = Math.ceil((lead + days) / 7) * 7;
  const from = ymd(calY, calM, 1 - lead), to = ymd(calY, calM, cells - lead), t = today();
  const all = calendarEvents(from, to), evs = all.filter(e => !calHidden.has(e.person || ''));
  $('calTitle').textContent = first.toLocaleDateString('en-AU', { month: 'long', year: 'numeric' });
  // legend: everyone who has a dated entry anywhere, plus unassigned
  const everyone = new Set(); for (const g of assigned.values()) if (g.assigned_to) everyone.add(g.assigned_to);
  const legend = [...everyone].sort((a, b) => shortName(a).localeCompare(shortName(b))).concat(['']);
  $('calLegend').replaceChildren(...legend.map(id => {
    const b = h('button', { class: 'chipbtn lchip' + (id ? '' : ' nobody'), type: 'button', 'aria-pressed': calHidden.has(id) ? 'false' : 'true', title: 'Show or hide ' + shortName(id || null) + ' on the calendar',
      onclick: () => { calHidden.has(id) ? calHidden.delete(id) : calHidden.add(id); renderCalendar(); } }, h('span', { class: 'dot' }), shortName(id || null));
    if (id) b.style.setProperty('--pc', personColor(id));
    return b;
  }));
  const byDay = new Map(); for (const e of evs) { if (!byDay.has(e.date)) byDay.set(e.date, []); byDay.get(e.date).push(e); }
  const head = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(d => h('div', { class: 'chead', text: d }));
  const grid = [];
  for (let i = 0; i < cells; i++) {
    const date = ymd(calY, calM, 1 - lead + i), d = Number(date.slice(8)), inMonth = date.slice(0, 7) === ymd(calY, calM, 1).slice(0, 7);
    const cell = h('div', { class: 'cday' + (inMonth ? '' : ' out') + (date === t ? ' today' : '') + (i % 7 > 4 ? ' wkend' : '') },
      h('div', { class: 'cnum', text: String(d) }), (byDay.get(date) || []).map(e => calChip(e, false)));
    cell.addEventListener('dragover', ev => { if (calDrag) { ev.preventDefault(); ev.dataTransfer.dropEffect = 'move'; cell.classList.add('over'); } });
    cell.addEventListener('dragleave', ev => { if (!cell.contains(ev.relatedTarget)) cell.classList.remove('over'); });
    cell.addEventListener('drop', ev => { ev.preventDefault(); cell.classList.remove('over'); const e = calDrag; calDrag = null; moveDate(e, date); });
    grid.push(cell);
  }
  $('calGrid').replaceChildren(...head, ...grid);
  const inMonthEvs = evs.filter(e => e.date.slice(0, 7) === ymd(calY, calM, 1).slice(0, 7));
  $('calAgenda').replaceChildren(...(inMonthEvs.length ? inMonthEvs.map(e => calChip(e, true)) : [h('p', { class: 'hint', text: 'Nothing is dated in this month.' })]));
  $('calCount').textContent = inMonthEvs.length + ' dated entr' + (inMonthEvs.length === 1 ? 'y' : 'ies') + ' this month';
}
$('calPrev').addEventListener('click', () => { calM--; if (calM < 0) { calM = 11; calY--; } renderCalendar(); });
$('calNext').addEventListener('click', () => { calM++; if (calM > 11) { calM = 0; calY++; } renderCalendar(); });
$('calToday').addEventListener('click', () => { const n = new Date(); calY = n.getFullYear(); calM = n.getMonth(); renderCalendar(); });

function tab(v) {
  view = v;
  show($('areas'), v === 'list'); show($('filters'), v === 'list'); show($('follow'), v === 'follow'); show($('board'), v === 'board'); show($('cal'), v === 'cal'); show($('people'), v === 'people'); show($('close'), v === 'close'); show($('audit'), v === 'audit');
  for (const [id, k] of [['tabList', 'list'], ['tabFollow', 'follow'], ['tabCal', 'cal'], ['tabBoard', 'board'], ['tabPeople', 'people'], ['tabClose', 'close'], ['tabAudit', 'audit']]) $(id).setAttribute('aria-pressed', v === k ? 'true' : 'false');
  if (v === 'audit') loadAudit();
}
$('tabList').addEventListener('click', () => tab('list'));
$('tabCal').addEventListener('click', () => tab('cal'));
$('tabFollow').addEventListener('click', () => tab('follow'));
$('tabBoard').addEventListener('click', () => tab('board'));
$('tabPeople').addEventListener('click', () => tab('people'));
$('tabClose').addEventListener('click', () => tab('close'));
$('tabAudit').addEventListener('click', () => tab('audit'));
$('refresh').addEventListener('click', () => load());

// ---- session -----------------------------------------------------------
let currentId = null;
sb.auth.onAuthStateChange((event, session) => {
  const u = session && session.user;
  if (event === 'PASSWORD_RECOVERY') { setRecovering(true); if (u && u.id === currentId) setTimeout(load, 0); }
  if (event === 'SIGNED_OUT') setRecovering(false);
  if ((u && u.id) === currentId) return;
  currentId = u ? u.id : null; me = u || null;
  show($('login'), !u); show($('app'), !!u); notice('');
  if (u) setTimeout(load, 0); else { built = false; $('areas').replaceChildren(); $('who').replaceChildren(); show($('codeStep'), false); }
});
sb.auth.getSession().then(({ data }) => { if (!data.session) show($('login'), true); });
})();
