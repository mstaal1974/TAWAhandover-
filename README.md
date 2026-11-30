# TAWA Handover Checklist

A shared handover checklist with a login, backed by Supabase.

- Every person signs in with their own email and password (or an emailed one-time code), so each action is tied to a named account.
- An item can only be signed off with a note, a link or file location, or an uploaded file. The database enforces this, not just the page.
- Each item has two sign-off columns: "James / Matt completed" and "ABC checked". Both need evidence and both record who and when.
- Sign-offs record who and when, using the signed-in account and the server clock.
- A signed-off item can only be reopened with a reason. The earlier sign-off stays in the history.
- Every sign-off, attachment, reopen and name change is written to an audit log that cannot be edited or deleted from the app.
- Items can be assigned to a person with a complete-by date; overdue items are flagged and each person can filter to their own.
- Items can be flagged as follow-ups or recurring, with a required due date and reminder, and are listed on their own tab.
- Each item can be given a high, medium or low priority. A Priority board tab shows items in columns by priority, and dragging a card between columns changes it.
- Each login has a role. Only the handover team can mark items completed and only the ABC side can check them; an action or critical item must be completed before it is checked, and nobody can check their own completion.
- A Close-out tab exports the register and audit log as CSV and holds the final sign-off.
- The handover team can only work on its own column (complete, undo, add notes, accept); assignments, priorities, follow-ups and new tasks are for the ABC side and administrators.
- A Calendar tab shows complete-by dates, follow-ups, recurring items and reminders by month, with each person's items in their own colour.
- New tasks can be added to any area from the app.
- Files of any type are stored in a private Supabase storage bucket.

## What is in this repository

| File | Purpose |
|---|---|
| `index.html`, `app.js`, `styles.css` | The web app. Contains no checklist content. |
| `config.js` | Your Supabase project URL and anon key. |
| `supabase/schema.sql` | Tables, access rules, audited functions and the file bucket. |

**This repository is public.** The checklist content itself (names, contacts, contract detail) is not stored here. It is loaded into Supabase from a separate seed file and is only visible after sign-in. Do not commit that seed file, the `service_role` key, or any passwords.

## Setup

1. **Create a Supabase project** at <https://supabase.com/dashboard>.
2. **Create the database.** In the SQL editor, paste and run `supabase/schema.sql`.
3. **Load the checklist.** In the SQL editor, paste and run the seed file (`tawa-seed.sql`, supplied separately).
4. **Lock down sign-ups.** Authentication > Sign In / Providers: keep Email enabled and turn **off** "Allow new users to sign up". Only people you invite can then sign in.
5. **Show the code in the sign-in email.** Authentication > Emails > Magic Link template: include `{{ .Token }}` in the body, for example `Your sign-in code is {{ .Token }}`. Mail scanners such as Outlook Safe Links can use up a sign-in link before the person clicks it; the code always works. Do the same in the **Reset Password** template, which the app's "Forgot your password?" link uses.
6. **Add people.** Authentication > Users > Add user > Create new user, one per person, using their own work email and a starting password, with "Auto Confirm User" ticked. Give each person their password privately; they can change it in the app with "Set password". This sends no email. Do not share logins: the audit trail is only as good as one account per person.
7. **Connect the app.** Put the Project URL and `anon` `public` key (Project Settings > API) into `config.js`.
8. **Host the app** anywhere that serves static files (GitHub Pages, Netlify, Cloudflare Pages, Vercel). Then set Authentication > URL Configuration > Site URL to the hosted address.

Emailed sign-in codes use Supabase's built-in email service, which only sends a few emails per hour across the whole project. Password sign-in avoids that limit. To rely on emailed codes or invitations, set up custom SMTP in Supabase (Authentication > Emails).

## How the audit trail works

Signed-in users can read every table and write to none of them directly. All changes go through four database functions:

| Function | What it does |
|---|---|
| `complete_item` | Stage 1, "James / Matt completed". Fails without a note, location or file. |
| `uncomplete_item` | Undoes a completion. Requires a reason, and is blocked once the item is ABC checked. |
| `sign_off` | Stage 2, "ABC checked". Adds the evidence and the check together. Fails without a note, location or file, or if the item is already checked. |
| `attach_evidence` | Adds a note, location or file to an item without signing it off. |
| `add_item` | Adds a new task to an area, recorded against the person who added it. |
| `set_followup` | Flags an item as a follow-up or recurring item. Requires a due date and a reminder date. |
| `followup_done` | Records a follow-up as done (note required) and moves a recurring item to its next due date. |
| `clear_followup` | Removes the flag. Requires a reason. |
| `claim_admin`, `set_user_role` | The first administrator claims the role, then sets each person's side (handover team or ABC) and who else is an administrator. |
| `password_changed`, `require_password_change` | A new login must set its own password before it can do anything; the change is verified against the starting password. An administrator can require a change again later. |
| `admin_set_temp_password` | An administrator gives a person a temporary password, ends their sessions and forces a change at next sign-in. This writes to Supabase's `auth.users` table directly, which Supabase does not officially support. |
| `set_user_name` | An administrator sets or corrects another person's display name. Records the old and new name. |
| `accept_assignment` | The person an item is assigned to confirms they accept it. Only they can. |
| `mark_not_applicable`, `restore_item` | The ABC side or an administrator closes an item as not applicable, or restores it. Both need a reason. |
| `final_signoff`, `reopen_handover` | An administrator closes the whole handover once every item is ABC checked or not applicable, which locks sign-off changes; reopening needs a reason. |
| `set_priority` | Sets an item's priority to high, medium or low, or clears it. Records the previous priority. |
| `assign_item` | Assigns an item to a person and sets the date it is to be completed by. Records the previous assignee and date. |
| `reopen_item` | Removes a sign-off. Requires a reason and records who had signed it. |
| `set_my_name` | Sets the display name shown beside the person's email. |

Each one takes the user from the login session and the time from the server, so neither can be supplied by the browser, and each writes a row to `audit_log`. There are no update or delete paths for evidence, files or the audit log.

People with access to the Supabase dashboard (project owners) can still change data directly in the database, but such a change is itself logged as a `direct_change`, and the audit log cannot be edited, deleted or emptied without first removing its protection triggers. Keep dashboard access to as few people as possible.

Items already marked as actioned in the original handover document are loaded as signed off with source `handover-doc` and no named person.
