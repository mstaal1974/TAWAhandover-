-- TAWA Handover Checklist: database schema for Supabase.
-- Run this whole file once in the Supabase SQL editor. It is safe to run again.
--
-- Design: signed-in people can READ everything and write NOTHING directly.
-- Every change goes through one of the functions at the bottom, which stamp
-- the signed-in user and the server time and write an audit_log row. Nothing
-- in the audit trail can be edited or deleted from the app.

create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete restrict,
  email text not null,
  full_name text
);

create table if not exists public.areas (
  n text primary key,
  title text not null,
  ref jsonb not null default '[]',
  sort int not null
);

create table if not exists public.items (
  id text primary key,
  area text not null references public.areas (n),
  grp text not null,
  grp_note text,
  kind text not null check (kind in ('A', 'I', 'C')),
  body text not null,
  detail jsonb not null default '[]',
  sort int not null
);

-- Tasks added in the app (not from the handover document) record who added them.
alter table public.items add column if not exists created_by uuid references public.profiles (id);
alter table public.items add column if not exists created_at timestamptz;
create sequence if not exists public.item_seq;

create table if not exists public.evidence (
  id uuid primary key default gen_random_uuid(),
  item_id text not null references public.items (id),
  kind text not null check (kind in ('attach', 'sign', 'reopen', 'doc')),
  note text,
  location text,
  file_path text,
  file_name text,
  created_by uuid references public.profiles (id),
  created_at timestamptz,
  -- No evidence row without a note, a link/location or a file.
  constraint evidence_not_empty check (
    coalesce(nullif(btrim(note), ''), nullif(btrim(location), ''), nullif(btrim(file_path), '')) is not null
  )
);

create table if not exists public.signoffs (
  item_id text primary key references public.items (id),
  -- A sign-off cannot exist without the evidence it was made with.
  evidence_id uuid not null references public.evidence (id),
  signed_by uuid references public.profiles (id),
  signed_at timestamptz,
  source text not null default 'user'
);

-- Stage 1, "James / Matt completed": the outgoing team marks the item done.
-- Stage 2, "ABC checked", is the signoffs table above.
create table if not exists public.completions (
  item_id text primary key references public.items (id),
  evidence_id uuid not null references public.evidence (id),
  completed_by uuid references public.profiles (id),
  completed_at timestamptz,
  source text not null default 'user'
);
alter table public.evidence drop constraint if exists evidence_kind_check;
alter table public.evidence add constraint evidence_kind_check
  check (kind in ('attach', 'sign', 'reopen', 'doc', 'complete', 'uncomplete', 'followup'));

-- Follow-ups and recurring items. Flagging an item needs a due date and a reminder date.
create table if not exists public.followups (
  item_id text primary key references public.items (id),
  frequency text not null check (frequency in ('once', 'weekly', 'fortnightly', 'monthly', 'quarterly', 'halfyearly', 'yearly')),
  due_date date not null,
  remind_on date not null,
  note text,
  set_by uuid references public.profiles (id),
  set_at timestamptz,
  constraint followup_reminder_before_due check (remind_on <= due_date)
);

-- Each login belongs to one side of the handover: 'handover' (the outgoing team, who mark
-- items completed) or 'abc' (who check them). Administrators manage these roles.
alter table public.profiles add column if not exists side text check (side in ('handover', 'abc'));
alter table public.profiles add column if not exists is_admin boolean not null default false;

-- Items closed as not applicable, with the reason.
create table if not exists public.closures (
  item_id text primary key references public.items (id),
  reason text not null,
  closed_by uuid references public.profiles (id),
  closed_at timestamptz
);

-- The final sign-off of the whole handover. At most one row.
create table if not exists public.closeout (
  id int primary key default 1 check (id = 1),
  note text not null,
  signed_by uuid references public.profiles (id),
  signed_at timestamptz
);

-- New logins must set their own password before they can do anything. The starting
-- password's hash is remembered privately so the change can be verified, not just claimed.
alter table public.profiles add column if not exists must_change_password boolean not null default false;
create table if not exists public.password_baseline (
  user_id uuid primary key references public.profiles (id),
  baseline text,
  set_at timestamptz not null default now()
);
alter table public.password_baseline enable row level security;
revoke all on public.password_baseline from anon, authenticated;

-- Priority of an item: high, medium or low. No row means no priority set.
create table if not exists public.priorities (
  item_id text primary key references public.items (id),
  priority text not null check (priority in ('high', 'medium', 'low')),
  set_by uuid references public.profiles (id),
  set_at timestamptz
);

-- Who an item is assigned to and the date it is to be completed by.
create table if not exists public.assignments (
  item_id text primary key references public.items (id),
  assigned_to uuid references public.profiles (id),
  due_date date,
  assigned_by uuid references public.profiles (id),
  assigned_at timestamptz
);
-- The person an item is assigned to confirms they have accepted it.
alter table public.assignments add column if not exists accepted_at timestamptz;

create table if not exists public.audit_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  actor uuid,
  actor_email text,
  action text not null,
  item_id text,
  details jsonb not null default '{}'
);

-- Row level security: read-only for signed-in users, nothing for anyone else.
alter table public.profiles enable row level security;
alter table public.areas enable row level security;
alter table public.items enable row level security;
alter table public.evidence enable row level security;
alter table public.signoffs enable row level security;
alter table public.audit_log enable row level security;
alter table public.assignments enable row level security;
alter table public.completions enable row level security;
alter table public.followups enable row level security;
alter table public.priorities enable row level security;
alter table public.closures enable row level security;
alter table public.closeout enable row level security;

do $$
declare t text;
begin
  foreach t in array array['profiles', 'areas', 'items', 'evidence', 'signoffs', 'audit_log', 'assignments', 'completions', 'followups', 'priorities', 'closures', 'closeout'] loop
    execute format('drop policy if exists "signed-in read" on public.%I', t);
    execute format('create policy "signed-in read" on public.%I for select to authenticated using (true)', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select on public.%I to authenticated', t);
  end loop;
end $$;

-- Items the handover document marks as actioned were first loaded as sign-offs.
-- They are the outgoing team's completions, not ABC checks: move them across.
do $$
declare n int;
begin
  perform set_config('tawa.bulk', '1', true);
  insert into public.completions (item_id, evidence_id, completed_by, completed_at, source)
  select item_id, evidence_id, null, null, 'handover-doc' from public.signoffs where source = 'handover-doc'
  on conflict (item_id) do nothing;
  delete from public.signoffs where source = 'handover-doc';
  get diagnostics n = row_count;
  if n > 0 then
    insert into public.audit_log (action, details) values ('migrate', jsonb_build_object(
      'note', 'Items marked actioned in the handover document moved from ABC checked to James / Matt completed', 'items', n));
  end if;
end $$;

-- A profile row for every login, so sign-offs always resolve to a person.
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform set_config('tawa.bulk', '1', true);
  insert into public.profiles (id, email, full_name, must_change_password)
  values (new.id, new.email, nullif(btrim(new.raw_user_meta_data ->> 'full_name'), ''), true)
  on conflict (id) do nothing;
  insert into public.password_baseline (user_id, baseline) values (new.id, new.encrypted_password)
  on conflict (user_id) do nothing;
  insert into public.audit_log (action, details) values ('new_login', jsonb_build_object('user', new.id, 'user_email', new.email));
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

insert into public.profiles (id, email, full_name)
select id, email, nullif(btrim(raw_user_meta_data ->> 'full_name'), '') from auth.users
on conflict (id) do nothing;

-- ---- the only ways to change anything -------------------------------------

create or replace function public._require_user() returns public.profiles
language plpgsql security definer set search_path = public as $$
declare p public.profiles;
begin
  select * into p from public.profiles where id = auth.uid();
  if p.id is null then raise exception 'You must be signed in.'; end if;
  if p.must_change_password then
    raise exception 'Set your own password before making changes. Sign in again if you do not see the prompt.';
  end if;
  return p;
end $$;

create or replace function public._add_evidence(
  p_kind text, p_item text, p_note text, p_location text, p_file_path text, p_file_name text
) returns uuid
language plpgsql security definer set search_path = public as $$
declare p public.profiles := public._require_user(); v_id uuid;
begin
  if not exists (select 1 from public.items where id = p_item) then
    raise exception 'Unknown checklist item.';
  end if;
  if coalesce(nullif(btrim(p_note), ''), nullif(btrim(p_location), ''), nullif(btrim(p_file_path), '')) is null then
    raise exception 'Add a note, a link or file location, or a file first.';
  end if;
  if nullif(btrim(p_file_path), '') is not null and not exists (
    select 1 from storage.objects where bucket_id = 'handover-files' and name = p_file_path
  ) then
    raise exception 'The uploaded file could not be found. Upload it again.';
  end if;
  insert into public.evidence (item_id, kind, note, location, file_path, file_name, created_by, created_at)
  values (p_item, p_kind, nullif(btrim(p_note), ''), nullif(btrim(p_location), ''),
          nullif(btrim(p_file_path), ''), nullif(btrim(p_file_name), ''), p.id, now())
  returning id into v_id;
  return v_id;
end $$;

create or replace function public.attach_evidence(
  p_item text, p_note text default null, p_location text default null,
  p_file_path text default null, p_file_name text default null
) returns uuid
language plpgsql security definer set search_path = public as $$
declare p public.profiles := public._require_user(); v_id uuid;
begin
  v_id := public._add_evidence('attach', p_item, p_note, p_location, p_file_path, p_file_name);
  insert into public.audit_log (actor, actor_email, action, item_id, details)
  values (p.id, p.email, 'attach', p_item, jsonb_build_object(
    'evidence_id', v_id, 'note', p_note, 'location', p_location, 'file_name', p_file_name));
  return v_id;
end $$;

create or replace function public.sign_off(
  p_item text, p_note text default null, p_location text default null,
  p_file_path text default null, p_file_name text default null
) returns uuid
language plpgsql security definer set search_path = public as $$
declare p public.profiles := public._require_user(); v_id uuid;
begin
  perform public._guard(p_item, 'abc');
  if exists (select 1 from public.signoffs where item_id = p_item) then
    raise exception 'This item has already been ABC checked.';
  end if;
  -- Actions and critical items must be completed by the handover team first.
  if exists (select 1 from public.items where id = p_item and kind in ('A', 'C'))
     and not exists (select 1 from public.completions where item_id = p_item) then
    raise exception 'This item has not been marked completed yet. It must be completed before it can be ABC checked.';
  end if;
  -- The checker can never be the person who completed it.
  if exists (select 1 from public.completions where item_id = p_item and completed_by = p.id) then
    raise exception 'You completed this item, so someone else must check it.';
  end if;
  v_id := public._add_evidence('sign', p_item, p_note, p_location, p_file_path, p_file_name);
  insert into public.signoffs (item_id, evidence_id, signed_by, signed_at, source)
  values (p_item, v_id, p.id, now(), 'user');
  insert into public.audit_log (actor, actor_email, action, item_id, details)
  values (p.id, p.email, 'sign_off', p_item, jsonb_build_object(
    'evidence_id', v_id, 'note', p_note, 'location', p_location, 'file_name', p_file_name));
  return v_id;
end $$;

create or replace function public.complete_item(
  p_item text, p_note text default null, p_location text default null,
  p_file_path text default null, p_file_name text default null
) returns uuid
language plpgsql security definer set search_path = public as $$
declare p public.profiles := public._require_user(); v_id uuid;
begin
  perform public._guard(p_item, 'handover');
  if exists (select 1 from public.completions where item_id = p_item) then
    raise exception 'This item has already been marked completed.';
  end if;
  v_id := public._add_evidence('complete', p_item, p_note, p_location, p_file_path, p_file_name);
  insert into public.completions (item_id, evidence_id, completed_by, completed_at, source)
  values (p_item, v_id, p.id, now(), 'user');
  insert into public.audit_log (actor, actor_email, action, item_id, details)
  values (p.id, p.email, 'complete', p_item, jsonb_build_object(
    'evidence_id', v_id, 'note', p_note, 'location', p_location, 'file_name', p_file_name));
  return v_id;
end $$;

create or replace function public.uncomplete_item(p_item text, p_reason text) returns uuid
language plpgsql security definer set search_path = public as $$
declare p public.profiles := public._require_user(); c public.completions; v_id uuid;
begin
  perform public._guard(p_item, 'handover');
  if nullif(btrim(p_reason), '') is null then raise exception 'Give a reason for undoing the completion.'; end if;
  select * into c from public.completions where item_id = p_item;
  if c.item_id is null then raise exception 'This item is not marked completed.'; end if;
  if exists (select 1 from public.signoffs where item_id = p_item) then
    raise exception 'This item has been ABC checked. Reopen the ABC check first.';
  end if;
  v_id := public._add_evidence('uncomplete', p_item, p_reason, null, null, null);
  delete from public.completions where item_id = p_item;
  insert into public.audit_log (actor, actor_email, action, item_id, details)
  values (p.id, p.email, 'uncomplete', p_item, jsonb_build_object(
    'evidence_id', v_id, 'reason', p_reason, 'previous_completed_by', c.completed_by,
    'previous_completed_at', c.completed_at, 'previous_source', c.source));
  return v_id;
end $$;

create or replace function public.reopen_item(p_item text, p_reason text) returns uuid
language plpgsql security definer set search_path = public as $$
declare p public.profiles := public._require_user(); s public.signoffs; v_id uuid;
begin
  perform public._guard(p_item, 'abc');
  if nullif(btrim(p_reason), '') is null then raise exception 'Give a reason for reopening.'; end if;
  select * into s from public.signoffs where item_id = p_item;
  if s.item_id is null then raise exception 'This item is already open.'; end if;
  v_id := public._add_evidence('reopen', p_item, p_reason, null, null, null);
  delete from public.signoffs where item_id = p_item;
  insert into public.audit_log (actor, actor_email, action, item_id, details)
  values (p.id, p.email, 'reopen', p_item, jsonb_build_object(
    'evidence_id', v_id, 'reason', p_reason, 'previous_signed_by', s.signed_by,
    'previous_signed_at', s.signed_at, 'previous_source', s.source));
  return v_id;
end $$;

-- Add a new task to an existing area. It gets an id like N0001 and goes last in its group.
create or replace function public.add_item(
  p_area text, p_grp text, p_kind text, p_body text, p_detail text default null
) returns text
language plpgsql security definer set search_path = public as $$
declare p public.profiles := public._require_user(); v_id text; v_note text;
begin
  perform public._guard(null, null);
  perform public._not_handover();
  if not exists (select 1 from public.areas where n = p_area) then raise exception 'Unknown area.'; end if;
  if p_kind is null or p_kind not in ('A', 'I', 'C') then raise exception 'Choose a type for the task.'; end if;
  if nullif(btrim(p_body), '') is null then raise exception 'Describe the task.'; end if;
  if nullif(btrim(p_grp), '') is null then raise exception 'Choose or name a group for the task.'; end if;
  v_id := 'N' || lpad(nextval('public.item_seq')::text, 4, '0');
  select grp_note into v_note from public.items where area = p_area and grp = btrim(p_grp) limit 1;
  insert into public.items (id, area, grp, grp_note, kind, body, detail, sort, created_by, created_at)
  values (v_id, p_area, btrim(p_grp), v_note, p_kind, btrim(p_body),
          case when nullif(btrim(p_detail), '') is null then '[]'::jsonb else jsonb_build_array(btrim(p_detail)) end,
          (select coalesce(max(sort), 0) + 1 from public.items), p.id, now());
  insert into public.audit_log (actor, actor_email, action, item_id, details)
  values (p.id, p.email, 'add_item', v_id, jsonb_build_object(
    'area', p_area, 'group', btrim(p_grp), 'kind', p_kind, 'body', btrim(p_body), 'detail', nullif(btrim(p_detail), '')));
  return v_id;
end $$;

-- Assign an item to a person and/or set the date it is to be completed by.
-- Passing neither clears the assignment.
create or replace function public.assign_item(
  p_item text, p_assignee uuid default null, p_due date default null
) returns void
language plpgsql security definer set search_path = public as $$
declare p public.profiles := public._require_user(); old public.assignments;
begin
  perform public._not_handover();
  if not exists (select 1 from public.items where id = p_item) then
    raise exception 'Unknown checklist item.';
  end if;
  if p_assignee is not null and not exists (select 1 from public.profiles where id = p_assignee) then
    raise exception 'That person does not have a login for this checklist.';
  end if;
  select * into old from public.assignments where item_id = p_item;
  if old.assigned_to is not distinct from p_assignee and old.due_date is not distinct from p_due then
    return;
  end if;
  if p_assignee is null and p_due is null then
    delete from public.assignments where item_id = p_item;
  else
    insert into public.assignments (item_id, assigned_to, due_date, assigned_by, assigned_at)
    values (p_item, p_assignee, p_due, p.id, now())
    on conflict (item_id) do update set assigned_to = excluded.assigned_to, due_date = excluded.due_date,
      assigned_by = excluded.assigned_by, assigned_at = excluded.assigned_at,
      accepted_at = case when public.assignments.assigned_to is distinct from excluded.assigned_to
                         then null else public.assignments.accepted_at end;
  end if;
  insert into public.audit_log (actor, actor_email, action, item_id, details)
  values (p.id, p.email, 'assign', p_item, jsonb_build_object(
    'assigned_to', p_assignee, 'due_date', p_due,
    'previous_assigned_to', old.assigned_to, 'previous_due_date', old.due_date));
end $$;

-- Flag an item as a follow-up or recurring item (or change its dates).
create or replace function public.set_followup(
  p_item text, p_frequency text, p_due date, p_remind date, p_note text default null
) returns void
language plpgsql security definer set search_path = public as $$
declare p public.profiles := public._require_user(); old public.followups;
begin
  perform public._not_handover();
  if not exists (select 1 from public.items where id = p_item) then raise exception 'Unknown checklist item.'; end if;
  if p_frequency is null or p_frequency not in ('once', 'weekly', 'fortnightly', 'monthly', 'quarterly', 'halfyearly', 'yearly') then
    raise exception 'Choose how often this recurs.';
  end if;
  if p_due is null then raise exception 'A due date is required.'; end if;
  if p_remind is null then raise exception 'A reminder date is required.'; end if;
  if p_remind > p_due then raise exception 'The reminder must be on or before the due date.'; end if;
  select * into old from public.followups where item_id = p_item;
  insert into public.followups (item_id, frequency, due_date, remind_on, note, set_by, set_at)
  values (p_item, p_frequency, p_due, p_remind, nullif(btrim(p_note), ''), p.id, now())
  on conflict (item_id) do update set frequency = excluded.frequency, due_date = excluded.due_date,
    remind_on = excluded.remind_on, note = excluded.note, set_by = excluded.set_by, set_at = excluded.set_at;
  insert into public.audit_log (actor, actor_email, action, item_id, details)
  values (p.id, p.email, 'followup_set', p_item, jsonb_build_object(
    'frequency', p_frequency, 'due_date', p_due, 'remind_on', p_remind, 'note', nullif(btrim(p_note), ''),
    'previous_frequency', old.frequency, 'previous_due_date', old.due_date, 'previous_remind_on', old.remind_on));
end $$;

-- Record that a follow-up was done. A one-off follow-up is then cleared; a recurring
-- one moves to its next due date, keeping the same gap between reminder and due date.
create or replace function public.followup_done(p_item text, p_note text) returns date
language plpgsql security definer set search_path = public as $$
declare p public.profiles := public._require_user(); f public.followups; v_id uuid; step interval; nxt date; gap int;
begin
  perform public._not_handover();
  select * into f from public.followups where item_id = p_item;
  if f.item_id is null then raise exception 'This item is not a follow-up or recurring item.'; end if;
  if nullif(btrim(p_note), '') is null then raise exception 'Add a note saying what was done.'; end if;
  v_id := public._add_evidence('followup', p_item, p_note, null, null, null);
  if f.frequency = 'once' then
    delete from public.followups where item_id = p_item;
  else
    step := case f.frequency when 'weekly' then interval '7 days' when 'fortnightly' then interval '14 days'
      when 'monthly' then interval '1 month' when 'quarterly' then interval '3 months'
      when 'halfyearly' then interval '6 months' else interval '1 year' end;
    gap := f.due_date - f.remind_on;
    nxt := (f.due_date + step)::date;
    while nxt <= current_date loop nxt := (nxt + step)::date; end loop;
    update public.followups set due_date = nxt, remind_on = nxt - gap where item_id = p_item;
  end if;
  insert into public.audit_log (actor, actor_email, action, item_id, details)
  values (p.id, p.email, 'followup_done', p_item, jsonb_build_object(
    'evidence_id', v_id, 'note', p_note, 'frequency', f.frequency, 'was_due', f.due_date, 'next_due', nxt));
  return nxt;
end $$;

create or replace function public.clear_followup(p_item text, p_reason text) returns void
language plpgsql security definer set search_path = public as $$
declare p public.profiles := public._require_user(); f public.followups;
begin
  perform public._not_handover();
  if nullif(btrim(p_reason), '') is null then raise exception 'Give a reason for removing this.'; end if;
  select * into f from public.followups where item_id = p_item;
  if f.item_id is null then raise exception 'This item is not a follow-up or recurring item.'; end if;
  delete from public.followups where item_id = p_item;
  insert into public.audit_log (actor, actor_email, action, item_id, details)
  values (p.id, p.email, 'followup_clear', p_item, jsonb_build_object(
    'reason', p_reason, 'frequency', f.frequency, 'due_date', f.due_date, 'remind_on', f.remind_on));
end $$;

-- Set an item's priority (high, medium or low). Passing null clears it.
create or replace function public.set_priority(p_item text, p_priority text default null) returns void
language plpgsql security definer set search_path = public as $$
declare p public.profiles := public._require_user(); old text;
begin
  perform public._not_handover();
  if not exists (select 1 from public.items where id = p_item) then raise exception 'Unknown checklist item.'; end if;
  if p_priority is not null and p_priority not in ('high', 'medium', 'low') then
    raise exception 'Priority must be high, medium or low.';
  end if;
  select priority into old from public.priorities where item_id = p_item;
  if old is not distinct from p_priority then return; end if;
  if p_priority is null then
    delete from public.priorities where item_id = p_item;
  else
    insert into public.priorities (item_id, priority, set_by, set_at) values (p_item, p_priority, p.id, now())
    on conflict (item_id) do update set priority = excluded.priority, set_by = excluded.set_by, set_at = excluded.set_at;
  end if;
  insert into public.audit_log (actor, actor_email, action, item_id, details)
  values (p.id, p.email, 'set_priority', p_item, jsonb_build_object('priority', p_priority, 'previous_priority', old));
end $$;

-- Shared checks for sign-off actions: signed in, handover not closed, the right side
-- for the action, and the item not closed as not applicable.
create or replace function public._guard(p_item text, p_side text) returns void
language plpgsql security definer set search_path = public as $$
declare p public.profiles := public._require_user();
begin
  if exists (select 1 from public.closeout) then
    raise exception 'The handover has been closed. An administrator must reopen it before changes can be made.';
  end if;
  if p_side = 'handover' and p.side is distinct from 'handover' then
    raise exception 'Only people on the handover team can do this. An administrator sets roles on the People tab.';
  end if;
  if p_side = 'abc' and p.side is distinct from 'abc' then
    raise exception 'Only people on the ABC side can do this. An administrator sets roles on the People tab.';
  end if;
  if p_item is not null and exists (select 1 from public.closures where item_id = p_item) then
    raise exception 'This item is marked not applicable. Restore it first.';
  end if;
end $$;

-- The handover team (James / Matt) can only work on their own column: mark items
-- completed, undo that, add notes and evidence, and accept items assigned to them.
create or replace function public._not_handover() returns void
language plpgsql security definer set search_path = public as $$
declare p public.profiles := public._require_user();
begin
  if p.side = 'handover' and not p.is_admin then
    raise exception 'The handover team can only mark items completed and add notes. Ask the ABC side or an administrator to make this change.';
  end if;
end $$;

-- The first administrator claims the role; after that, administrators appoint others.
create or replace function public.claim_admin() returns void
language plpgsql security definer set search_path = public as $$
declare p public.profiles := public._require_user();
begin
  if exists (select 1 from public.profiles where is_admin) then
    raise exception 'There is already an administrator. Ask them to make you one.';
  end if;
  update public.profiles set is_admin = true where id = p.id;
  insert into public.audit_log (actor, actor_email, action, details)
  values (p.id, p.email, 'claim_admin', '{}'::jsonb);
end $$;

create or replace function public.set_user_role(p_user uuid, p_side text, p_admin boolean) returns void
language plpgsql security definer set search_path = public as $$
declare p public.profiles := public._require_user(); t public.profiles;
begin
  if not p.is_admin then raise exception 'Only an administrator can change roles.'; end if;
  select * into t from public.profiles where id = p_user;
  if t.id is null then raise exception 'Unknown person.'; end if;
  if p_side is not null and p_side not in ('handover', 'abc') then raise exception 'Unknown role.'; end if;
  if t.is_admin and not coalesce(p_admin, false)
     and not exists (select 1 from public.profiles where is_admin and id <> t.id) then
    raise exception 'There must be at least one administrator.';
  end if;
  if t.side is not distinct from p_side and t.is_admin = coalesce(p_admin, false) then return; end if;
  update public.profiles set side = p_side, is_admin = coalesce(p_admin, false) where id = p_user;
  insert into public.audit_log (actor, actor_email, action, details)
  values (p.id, p.email, 'set_role', jsonb_build_object('user', p_user, 'user_email', t.email,
    'side', p_side, 'admin', coalesce(p_admin, false), 'previous_side', t.side, 'previous_admin', t.is_admin));
end $$;

-- Called by the app after a password change. When a change is required, it checks that
-- the stored password really is different from the starting one before lifting the block.
create or replace function public.password_changed() returns void
language plpgsql security definer set search_path = public as $$
declare p public.profiles; cur text; base text;
begin
  select * into p from public.profiles where id = auth.uid();
  if p.id is null then raise exception 'You must be signed in.'; end if;
  if p.must_change_password then
    select encrypted_password into cur from auth.users where id = p.id;
    select baseline into base from public.password_baseline where user_id = p.id;
    if coalesce(cur, '') = '' or cur is not distinct from base then
      raise exception 'Your password has not been changed yet.';
    end if;
    update public.profiles set must_change_password = false where id = p.id;
    delete from public.password_baseline where user_id = p.id;
  end if;
  insert into public.audit_log (actor, actor_email, action, details)
  values (p.id, p.email, 'password_changed', jsonb_build_object('required', p.must_change_password));
end $$;

-- An administrator makes a person set a new password at their next sign-in, for example
-- after resetting it for them in Supabase.
create or replace function public.require_password_change(p_user uuid) returns void
language plpgsql security definer set search_path = public as $$
declare p public.profiles := public._require_user(); t public.profiles; cur text;
begin
  if not p.is_admin then raise exception 'Only an administrator can require a password change.'; end if;
  select * into t from public.profiles where id = p_user;
  if t.id is null then raise exception 'Unknown person.'; end if;
  if t.must_change_password then return; end if;
  select encrypted_password into cur from auth.users where id = p_user;
  insert into public.password_baseline (user_id, baseline, set_at) values (p_user, cur, now())
  on conflict (user_id) do update set baseline = excluded.baseline, set_at = excluded.set_at;
  update public.profiles set must_change_password = true where id = p_user;
  insert into public.audit_log (actor, actor_email, action, details)
  values (p.id, p.email, 'require_password_change', jsonb_build_object('user', p_user, 'user_email', t.email));
end $$;

-- An administrator gives a person a temporary password, for when they cannot sign in and
-- email is not available. The person must replace it at their next sign-in, and their
-- existing sessions are ended. The password itself is never written to the audit log.
create extension if not exists pgcrypto with schema extensions;
create or replace function public.admin_set_temp_password(p_user uuid, p_password text) returns void
language plpgsql security definer set search_path = public, extensions as $$
declare p public.profiles := public._require_user(); t public.profiles; v_hash text;
begin
  if not p.is_admin then raise exception 'Only an administrator can set a temporary password.'; end if;
  select * into t from public.profiles where id = p_user;
  if t.id is null then raise exception 'Unknown person.'; end if;
  if t.id = p.id then raise exception 'Use “Set password” at the top of the page to change your own password.'; end if;
  if p_password is null or length(p_password) < 10 then raise exception 'Use at least 10 characters for the temporary password.'; end if;
  v_hash := crypt(p_password, gen_salt('bf', 10));
  update auth.users set encrypted_password = v_hash, updated_at = now() where id = p_user;
  if not found then raise exception 'That login no longer exists.'; end if;
  begin
    delete from auth.sessions where user_id = p_user;      -- sign them out everywhere
  exception when undefined_table or insufficient_privilege then null;
  end;
  insert into public.password_baseline (user_id, baseline, set_at) values (p_user, v_hash, now())
  on conflict (user_id) do update set baseline = excluded.baseline, set_at = excluded.set_at;
  update public.profiles set must_change_password = true where id = p_user;
  insert into public.audit_log (actor, actor_email, action, details)
  values (p.id, p.email, 'temp_password', jsonb_build_object('user', p_user, 'user_email', t.email));
end $$;

-- An administrator sets or corrects another person's display name.
create or replace function public.set_user_name(p_user uuid, p_name text) returns void
language plpgsql security definer set search_path = public as $$
declare p public.profiles := public._require_user(); t public.profiles;
begin
  if not p.is_admin then raise exception 'Only an administrator can change another person''s name.'; end if;
  select * into t from public.profiles where id = p_user;
  if t.id is null then raise exception 'Unknown person.'; end if;
  if nullif(btrim(p_name), '') is null then raise exception 'Enter a name.'; end if;
  if t.full_name is not distinct from btrim(p_name) then return; end if;
  update public.profiles set full_name = btrim(p_name) where id = p_user;
  insert into public.audit_log (actor, actor_email, action, details)
  values (p.id, p.email, 'set_user_name', jsonb_build_object(
    'user', p_user, 'user_email', t.email, 'from', t.full_name, 'to', btrim(p_name)));
end $$;

-- The assignee confirms they have accepted an item. Only they can do it.
create or replace function public.accept_assignment(p_item text) returns void
language plpgsql security definer set search_path = public as $$
declare p public.profiles := public._require_user(); g public.assignments;
begin
  select * into g from public.assignments where item_id = p_item;
  if g.item_id is null or g.assigned_to is distinct from p.id then
    raise exception 'Only the person this item is assigned to can accept it.';
  end if;
  if g.accepted_at is not null then return; end if;
  update public.assignments set accepted_at = now() where item_id = p_item;
  insert into public.audit_log (actor, actor_email, action, item_id, details)
  values (p.id, p.email, 'accept', p_item, jsonb_build_object('assigned_by', g.assigned_by, 'due_date', g.due_date));
end $$;

-- Close an item as not applicable (ABC side or an administrator), with a reason.
create or replace function public.mark_not_applicable(p_item text, p_reason text) returns void
language plpgsql security definer set search_path = public as $$
declare p public.profiles := public._require_user();
begin
  perform public._guard(p_item, null);
  if p.side is distinct from 'abc' and not p.is_admin then
    raise exception 'Only the ABC side or an administrator can mark an item not applicable.';
  end if;
  if not exists (select 1 from public.items where id = p_item) then raise exception 'Unknown checklist item.'; end if;
  if nullif(btrim(p_reason), '') is null then raise exception 'Give a reason this item is not applicable.'; end if;
  if exists (select 1 from public.signoffs where item_id = p_item) then
    raise exception 'This item has been ABC checked. Reopen the check first.';
  end if;
  insert into public.closures (item_id, reason, closed_by, closed_at) values (p_item, btrim(p_reason), p.id, now());
  insert into public.audit_log (actor, actor_email, action, item_id, details)
  values (p.id, p.email, 'not_applicable', p_item, jsonb_build_object('reason', btrim(p_reason)));
end $$;

create or replace function public.restore_item(p_item text, p_reason text) returns void
language plpgsql security definer set search_path = public as $$
declare p public.profiles := public._require_user(); c public.closures;
begin
  perform public._guard(null, null);
  if p.side is distinct from 'abc' and not p.is_admin then
    raise exception 'Only the ABC side or an administrator can restore an item.';
  end if;
  if nullif(btrim(p_reason), '') is null then raise exception 'Give a reason for restoring this item.'; end if;
  select * into c from public.closures where item_id = p_item;
  if c.item_id is null then raise exception 'This item is not marked not applicable.'; end if;
  delete from public.closures where item_id = p_item;
  insert into public.audit_log (actor, actor_email, action, item_id, details)
  values (p.id, p.email, 'restore', p_item, jsonb_build_object('reason', btrim(p_reason),
    'previous_reason', c.reason, 'previous_closed_by', c.closed_by, 'previous_closed_at', c.closed_at));
end $$;

-- Final sign-off of the whole handover, by an administrator, once every item is either
-- ABC checked or not applicable. It then locks sign-off changes until reopened.
create or replace function public.final_signoff(p_note text) returns void
language plpgsql security definer set search_path = public as $$
declare p public.profiles := public._require_user(); n int;
begin
  if not p.is_admin then raise exception 'Only an administrator can give the final sign-off.'; end if;
  if exists (select 1 from public.closeout) then raise exception 'The handover is already closed.'; end if;
  if nullif(btrim(p_note), '') is null then raise exception 'Add a closing statement.'; end if;
  select count(*) into n from public.items i
   where not exists (select 1 from public.signoffs s where s.item_id = i.id)
     and not exists (select 1 from public.closures c where c.item_id = i.id);
  if n > 0 then raise exception '% item(s) are still outstanding. Each must be ABC checked or marked not applicable first.', n; end if;
  insert into public.closeout (id, note, signed_by, signed_at) values (1, btrim(p_note), p.id, now());
  insert into public.audit_log (actor, actor_email, action, details)
  values (p.id, p.email, 'final_signoff', jsonb_build_object('note', btrim(p_note),
    'items', (select count(*) from public.items), 'checked', (select count(*) from public.signoffs),
    'not_applicable', (select count(*) from public.closures)));
end $$;

create or replace function public.reopen_handover(p_reason text) returns void
language plpgsql security definer set search_path = public as $$
declare p public.profiles := public._require_user(); c public.closeout;
begin
  if not p.is_admin then raise exception 'Only an administrator can reopen the handover.'; end if;
  if nullif(btrim(p_reason), '') is null then raise exception 'Give a reason for reopening the handover.'; end if;
  select * into c from public.closeout;
  if c.id is null then raise exception 'The handover is not closed.'; end if;
  delete from public.closeout;
  insert into public.audit_log (actor, actor_email, action, details)
  values (p.id, p.email, 'reopen_handover', jsonb_build_object('reason', btrim(p_reason),
    'previous_signed_by', c.signed_by, 'previous_signed_at', c.signed_at, 'previous_note', c.note));
end $$;

create or replace function public.set_my_name(p_name text) returns void
language plpgsql security definer set search_path = public as $$
declare p public.profiles := public._require_user();
begin
  if nullif(btrim(p_name), '') is null then raise exception 'Enter your name.'; end if;
  update public.profiles set full_name = btrim(p_name) where id = p.id;
  insert into public.audit_log (actor, actor_email, action, details)
  values (p.id, p.email, 'set_name', jsonb_build_object('from', p.full_name, 'to', btrim(p_name)));
end $$;

revoke all on function public._require_user() from public, anon, authenticated;
revoke all on function public._add_evidence(text, text, text, text, text, text) from public, anon, authenticated;
revoke all on function public.handle_new_user() from public, anon, authenticated;
revoke all on function public.attach_evidence(text, text, text, text, text) from public, anon;
revoke all on function public.sign_off(text, text, text, text, text) from public, anon;
revoke all on function public.reopen_item(text, text) from public, anon;
revoke all on function public.complete_item(text, text, text, text, text) from public, anon;
revoke all on function public.uncomplete_item(text, text) from public, anon;
revoke all on function public.set_my_name(text) from public, anon;
revoke all on function public.password_changed() from public, anon;
revoke all on function public.admin_set_temp_password(uuid, text) from public, anon;
revoke all on function public.require_password_change(uuid) from public, anon;
revoke all on function public.set_user_name(uuid, text) from public, anon;
revoke all on function public._guard(text, text) from public, anon, authenticated;
revoke all on function public._not_handover() from public, anon, authenticated;
revoke all on function public.claim_admin() from public, anon;
revoke all on function public.set_user_role(uuid, text, boolean) from public, anon;
revoke all on function public.accept_assignment(text) from public, anon;
revoke all on function public.mark_not_applicable(text, text) from public, anon;
revoke all on function public.restore_item(text, text) from public, anon;
revoke all on function public.final_signoff(text) from public, anon;
revoke all on function public.reopen_handover(text) from public, anon;
revoke all on function public.set_priority(text, text) from public, anon;
revoke all on function public.set_followup(text, text, date, date, text) from public, anon;
revoke all on function public.followup_done(text, text) from public, anon;
revoke all on function public.clear_followup(text, text) from public, anon;
revoke all on function public.assign_item(text, uuid, date) from public, anon;
revoke all on function public.add_item(text, text, text, text, text) from public, anon;
grant execute on function public.attach_evidence(text, text, text, text, text) to authenticated;
grant execute on function public.sign_off(text, text, text, text, text) to authenticated;
grant execute on function public.reopen_item(text, text) to authenticated;
grant execute on function public.complete_item(text, text, text, text, text) to authenticated;
grant execute on function public.uncomplete_item(text, text) to authenticated;
grant execute on function public.set_my_name(text) to authenticated;
grant execute on function public.password_changed() to authenticated;
grant execute on function public.admin_set_temp_password(uuid, text) to authenticated;
grant execute on function public.require_password_change(uuid) to authenticated;
grant execute on function public.set_user_name(uuid, text) to authenticated;
grant execute on function public.claim_admin() to authenticated;
grant execute on function public.set_user_role(uuid, text, boolean) to authenticated;
grant execute on function public.accept_assignment(text) to authenticated;
grant execute on function public.mark_not_applicable(text, text) to authenticated;
grant execute on function public.restore_item(text, text) to authenticated;
grant execute on function public.final_signoff(text) to authenticated;
grant execute on function public.reopen_handover(text) to authenticated;
grant execute on function public.set_priority(text, text) to authenticated;
grant execute on function public.set_followup(text, text, date, date, text) to authenticated;
grant execute on function public.followup_done(text, text) to authenticated;
grant execute on function public.clear_followup(text, text) to authenticated;
grant execute on function public.assign_item(text, uuid, date) to authenticated;
grant execute on function public.add_item(text, text, text, text, text) to authenticated;

-- ---- file storage -----------------------------------------------------------
-- Private bucket. Signed-in users can add and read files; nobody can replace
-- or delete one from the app.
insert into storage.buckets (id, name, public) values ('handover-files', 'handover-files', false)
on conflict (id) do nothing;

drop policy if exists "handover files: signed-in read" on storage.objects;
create policy "handover files: signed-in read" on storage.objects
  for select to authenticated using (bucket_id = 'handover-files');

drop policy if exists "handover files: signed-in upload" on storage.objects;
create policy "handover files: signed-in upload" on storage.objects
  for insert to authenticated with check (bucket_id = 'handover-files');

-- ---- audit safety net ---------------------------------------------------------
-- Everything done in the app goes through the functions above, which write the audit
-- log themselves. These triggers cover what the app cannot see: a change made directly
-- in the database (for example from the Supabase dashboard) is logged as a
-- 'direct_change', and the audit log itself cannot be edited, deleted or emptied.
create or replace function public._audit_direct() returns trigger
language plpgsql security definer set search_path = public as $$
declare n bigint;
begin
  if auth.uid() is not null or coalesce(current_setting('tawa.bulk', true), '') = '1' then return null; end if;
  select count(*) into n from changed;
  if n > 0 then
    insert into public.audit_log (action, details)
    values ('direct_change', jsonb_build_object('table', tg_table_name, 'operation', lower(tg_op), 'rows', n, 'database_user', session_user));
  end if;
  return null;
end $$;

create or replace function public._audit_readonly() returns trigger
language plpgsql as $$
begin
  raise exception 'The audit log cannot be changed, deleted or emptied.';
end $$;

do $$
declare t text;
begin
  foreach t in array array['profiles', 'areas', 'items', 'evidence', 'signoffs', 'completions', 'assignments',
                           'followups', 'priorities', 'closures', 'closeout'] loop
    execute format('drop trigger if exists audit_direct on public.%I', t);
    execute format('drop trigger if exists audit_direct_ins on public.%I', t);
    execute format('drop trigger if exists audit_direct_upd on public.%I', t);
    execute format('drop trigger if exists audit_direct_del on public.%I', t);
    execute format('create trigger audit_direct_ins after insert on public.%I referencing new table as changed for each statement execute function public._audit_direct()', t);
    execute format('create trigger audit_direct_upd after update on public.%I referencing new table as changed for each statement execute function public._audit_direct()', t);
    execute format('create trigger audit_direct_del after delete on public.%I referencing old table as changed for each statement execute function public._audit_direct()', t);
  end loop;
end $$;

drop trigger if exists audit_log_readonly on public.audit_log;
create trigger audit_log_readonly before update or delete on public.audit_log
  for each row execute function public._audit_readonly();
drop trigger if exists audit_log_no_truncate on public.audit_log;
create trigger audit_log_no_truncate before truncate on public.audit_log
  for each statement execute function public._audit_readonly();

revoke all on function public._audit_direct() from public, anon, authenticated;
revoke all on function public._audit_readonly() from public, anon, authenticated;
