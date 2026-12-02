# Changelog

This project is in development. 0.x releases may include breaking changes to features, settings or the stored record format. Export your records to CSV before updating.

## 0.5.0 — 2026-12-02

Tags and categories, tasks with their own filters, a charts section with presets, timelines and notes.

- **Tags and categories replace nested categories.** Tags hold the filters, and an email gets every tag that matches. Categories are named groups of tags with no filter of their own, e.g. *Newsletters* holding *Acme* and *Weekly Digest*. A tag can be in several categories or none. An *Only when also tagged* option (under *More conditions*) keeps a tag within another, e.g. *Sync* only on *Helpdesk* emails. *Uncategorized* is now *Untagged*.
- **Only categories have a colour.** Pick one from a row of colours or any colour you like. Tags are plain grey chips everywhere, and turn blue with a tick when chosen, so a colour always means a category.
- **The title chooses what you see.** The dashboard's title is a dropdown listing *All emails*, each category (with its colour, tags and count), and *Untagged*. There's no sidebar any more, so the lists get the full width.
- **One row for filtering.** Under the title: the *Emails* and *Tasks* tabs, then *Filter* (tags, period and, on Tasks, status), *Sort* and *Search*. The filters in use show as chips you can remove. Ticking tags under *Filter* always narrows: nothing ticked shows everything in the selection, with a category or *All emails* alike. An empty list says why and offers *Clear search*, *Clear filters* or *Show all time*. On the Tasks tab the period hides only done tasks with no activity in it, and the list says how many it hides.
- **Isolate ticked tags.** A switch under *Filter* › *Tags*: with tags ticked, emails and tasks that have them still show, but their other tags fade and the charts (*Recurring tags*, *Time to resolve*, *New tasks over time*) only count the ticked ones. It shows as an *Isolated* chip you can remove.
- **Sort** emails by newest, oldest, subject or sender, and tasks by open first, latest activity, creation, due date, number of emails or name.
- **Only the list scrolls.** The title, tabs, filters and open charts stay in place while the email or task list scrolls on its own, so you can compare the two.
- **Fits half a screen.** Emails and tasks are two-line lists instead of wide tables, the tabs show their counts, and the layout follows the pane's width rather than the window's.
- **Tasks with their own filters.** Create an empty task with *New task*, or *Make task…* from an email. **Edit task** sets how it finds emails, e.g. those that mention `ExampleDesk: 30551`, `Case: ABC` or `REQ-12AB3` (spacing and punctuation inside an ID don't matter), plus replies, emails added by hand, tags, its own status phrases and milestones. Viewing a task (the default) shows its status, timing, timeline and notes. Tasks are no longer a tag setting.
- **An email can be on several tasks**, e.g. when it mentions two tickets. *Add to task…* and *Remove from “…”* adjust it by hand.
- **Track by highlighting.** After an import, the emails open in a window showing their subject, sender, recipients, date and text (held in memory only, never saved). Highlight anything and right-click it: start a task for a job number (or for emails from a sender), add it to a task's filter, make or extend a tag for emails mentioning it or sent from that address or domain, make a task's status follow a phrase such as *Status Resolved*, or add a milestone. HTML emails show as sent, with their own fonts, layout and colours on a white page, from a cleaned copy with no images, links, scripts or remote content; *Dark* adapts the colours to a dark theme instead. This includes HTML that Outlook .msg files keep inside their RTF body.
- **One-screen import window.** A header line (which email of the batch, the task it's on, highlights, *Why this email matched* as a popover, and a ⋯ view menu), then the builder and the email, each scrolling on its own: side by side in a wide window, stacked at half a monitor's width. The builder shows one line per section and opens one at a time. Highlighting text shows a small bar next to it (*Find*, *ID*, *Open*, *Done*, ⋯) instead of buttons in every section.
- **See what's on an email, and jump to it.** In the import window, a line above the email lists its tags and tasks; point at one to light up its words, click it to open it in the builder. Clicking highlighted text opens the tag or task that found it (a menu when several did).
- **Tags by hand, one at a time.** Tick a tag to put it on an email even when its filter can't see why (the **+** in the import window, or *Edit tags…*); untick one to take it off. The email's other tags keep following their filters, instead of all of them freezing. Emails tagged by hand in earlier builds keep exactly the tags they show.
- **Per-ID tasks instead of templates.** A task with *Per ID* on tracks each ID with its own status, shown under it as *10482 · Report not updating*. The word *template* is gone, the builder's task list shows the task once (not each ID), and *New task* has no separate template choice.
- **An eye on every row for the charts.** Like layers in an image editor: turn an email or task's eye off to leave it out of the charts above. A per-ID task's eye overrides its IDs', and a task's leaves out its emails. The eyes are saved in the chart preset, so a saved preset brings back exactly that view.
- **One ⋮ menu and one reset.** The dashboard's own ⋯ button is gone: *Re-run filters*, *Export CSV* and the settings are in Obsidian's ⋮ menu for the pane. *Delete all records* and *Reset all settings* are one *Reset everything* button (and command).
- **Breadcrumb and linked chips.** On the dashboard, choosing a category or *Untagged* reads *All emails › Sync Errors ▾*, with the category's tags underneath; *All emails* goes back. In the import window, Task ID and Progress chips point at their text in the email like Filter chips do (hover to make it stand out, click to flash it), Filter has one input row that adds to the set you click, the bar's *Find* is now *Filter*, and categories show as a coloured folder.
- **Tasks are built on tags; OR; a picker.** The builder starts with *Tag* (its *Filter* and categories); a *Task* chooses one of the tags these emails have and adds a task ID and progress. The name box renames, and its ▾ picks another tag or task or starts a new one. Every highlight stays on; clicking a condition flashes its marks while the rest fade for a moment, and pointing at a condition or a highlight fades the others while it stands out. A task follows its tag: the task tracks the emails with that tag (also ones you tag by hand) and follows the tag when it changes. Find emails takes sets of conditions: all of a set must match, and any set will do (*Add another set (or)*). Every box is ready to type in, with a pipette that takes the next text you highlight; Task ID starts with a box for the text with the ID. Right-click highlighted text to tag emails with it, or add it to one of the email's tags. Clicking a condition shows where it is in the email.
- **Build tags in the import window too.** A *Task | Tag* switch at the top of the builder: a tag uses the same dragged conditions, then its categories (tick them, or type a new one) and, optionally, *Only when also tagged*. Tags with Body, To or *Label → value* conditions are set at import, and keep them when filters run again. Each Progress step and the conditions have a clear button; undo, redo and the ⋯ menu sit in the window's header; *Why this email matched* is part of the list behind the count; where two things mark the same words (a Subject condition and a task ID), both show.
- **See what a task takes, and undo.** While you build, a line above the email says whether the task takes it (and for which ID) or what it's missing, the batch's dots fill in for the emails it takes, and the count opens the list: each email here with why it's skipped, earlier emails, and the tasks saving starts. Every change in the builder can be undone and redone (↶ ↷, or Ctrl+Z and Ctrl+Shift+Z). Conditions have one colour per part of the email (Subject blue, From pink, To yellow, Body purple) on their chips and their highlights alike.
- **Build a task by dragging.** The import window has a *Build a task* panel above the email. Drag highlighted text into *Find emails* to add a condition that looks only in the part of the email it came from (subject, sender, To / Cc or body), and choose how strictly it matches: *Loose* (case, spacing and punctuation don't matter), *Exact* (the same characters; a sender by address), or, in the body, *Label → value* (a *Status | Active* table row or *Status: Active* line, never the same words in a sentence). Drag text with an ID into *Task ID* and click the ID to make one task per ID, e.g. 5 digits after *ExampleDesk:* in the subject only. A sentence says what the task will track and how many emails it finds, and what it picks up is marked in the email as you go. *Add highlighted* and the right-click menu do the same without dragging. Tasks you build this way can be edited there or in *Edit task*. Body, To and *Label → value* conditions are checked at import; older emails keep the result they had, and the count says how many can't be checked.
- **Status fields.** The builder's *Progress* section sets what moves a task from Open to Done. Drop a *Status | Active* row on Open and type *Resolved* on Done: the task then follows the *Status* field itself, which beats any phrase, so a comment mentioning "resolved" no longer closes it early. Phrases and milestones can be dropped or typed there too, and a strip of dots previews how the emails in the window move the task. Right-click *Open / Waiting / Done when an email says this* fills it in. Fields are read at import; import older emails again to apply them.
- **Status phrases match fields.** A phrase's words may be split by a colon, "|", a dash, a line break or a table cell, so `status resolved` finds a *Status: Resolved* row in a ticket system's email. Table cells in HTML emails are now kept apart when converted to text.
- **Tasks from IDs.** Set ID labels such as `Job#` in *Settings → Tasks*: an email with a new ID (e.g. *Job# 20117*) starts its own task.
- **Task templates.** One template, e.g. *Sync errors* with the filter `sync error` and the ID label `ExampleDesk`, starts a task for each ID among the emails it matches (*ExampleDesk 20117 · …*, *ExampleDesk 10482 · …*). Later emails join by ID alone. Its tasks share the template's status phrases, milestones, tags and replies setting, sit under it on the Tasks tab with a count per status, and tasks you already had for its IDs join it. *Edit template* previews what saving starts and takes in.
- **Why this email matched.** The import window marks the words that tags, tasks, templates, task IDs and status phrases picked up, coloured by what found them, and lists each one with what it did (*Tagged*, *Blocked by “…”*, *Needs “…” too*, *Marks done via “…”*) and where its words were. Click a word to find it, or a name to edit it.
- **Charts section with presets.** Charts sit in a section above the email and task lists that you can hide, and follow the current selection and filters. Save sets of charts as presets (*Overview* and *Tasks* to start with) and switch between them. Turn single charts and the summary numbers on or off from the section's ⋯ menu. Open, the section takes at most about a third of the pane and scrolls, so the list below keeps most of the height.
- **Click a subject to open the email**: in Gmail (with Gmail links on), or by copying Outlook search text (sender, subject and the day it arrived), with a notice naming its time. The plugin only ever writes that text to the clipboard, and never reads it; the privacy guard still fails the build on any other clipboard use. No copies of emails are kept.
- **Drop emails anywhere on the dashboard.** The permanent drop zone is gone: dragging a file over the pane splits it in two: drop on the top half to import and preview the emails (to build filters from them), or on the bottom half to only import. An import button sits in the header. The drop zone only shows before your first import.
- **Quieter charts and editors.** The summary numbers no longer repeat the email count, and *Untagged* only shows when there are some. Collapsed, the Charts section is a single line whose header doesn't move when you open it (its chevron turns); open, *Group by* is in its ⋯ menu and the preset picker only shows with two or more presets. In *Edit task* and the tag editor, rarely used conditions sit under *More conditions* (and a task's own status phrases and milestones under *Status and milestones*), and the preview sits right under the filter (the tag editor's categories follow it, as chips). Untagged emails show a faint *+* instead of *Add tag*, a task without a due date shows *+ Due date*, and *Back to automatic* only appears on emails tagged by hand.
- **Less clutter.** Each email row has one ⋯ menu (or right-click) instead of a row of icons, without the items a click already does (opening the email or its task); *Make task…* and *Add to task…* share one entry once you have tasks; the header's buttons moved into one ⋯ menu; the task list has six columns instead of eleven.
- **Task timeline, inline.** Click a task to expand it under its row: every email with date and time, the gap between emails, status changes and milestones, plus time to resolve, time waiting and reopens. Emails on the timeline work as they do on the Emails tab: open the original, edit tags, and the same ⋯ menu.
- **A quieter task view.** Expanding a task only shows what its row doesn't: one line of timing and the due date, what it tracks, the timeline and notes. The repeated title, status menu, tags, email count and close button are gone. The timeline is grouped by day: each entry is a card beside a status-coloured dot on one line that leads with its time and only shows what changed since the entry before (subject, sender, extra tags, status change, milestone). The time since the previous email sits on the line between the dots. Status is a quiet button (e.g. *● Open*, with a hand when you set it) that opens *Automatic* and the hand-set choices. The *Tracks* line only shows when the task's name doesn't already say it, and the timeline's *Now* entry is gone, since the row's date already shows the last activity.
- **Even, aligned rows.** Emails and tasks share one row layout: an email's task icon with a status dot (or a task's chevron), the subject over sender and tags on a single line, then the status, a one-line date and ⋯ in columns that line up. On phone-width panes the date moves into the row's second line. Clicking an email's task icon opens the task, or lets you pick one when the email is on several. Tasks have a ⋯ menu too (edit, stop tracking). Hover an email to edit its tags in place.
- **Tags instead of issues.** A task's tags are its emails' tags plus any you give it. The *Recurring tags*, *Time to resolve* and *New tasks over time* charts show what keeps coming back.
- **Notes.** One *Add note* button: type a name to create a note from a template, or pick an existing note to link it. A note can show on one task, or on every task with one of its tags. Links follow renames; the task or tag can be written to the note's frontmatter. Template values go in as plain text, so a task named after an email's subject can't add links, remote images or HTML to the note.
- The build's privacy guard also fails if the plugin opens a window anywhere but the Gmail link.
- **Reset all settings.** *Settings → Data → Reset all settings* removes every tag, category and filter and puts the other settings back to their defaults, after asking. Emails and tasks are kept, untagged; encryption and the passphrase are unchanged.
- **Date and time** shown throughout the dashboard.
- **Keyboard reach.** Tag chips on rows, the task icon on an email, summary numbers that open a list, and note names are buttons, so Tab reaches them.
- **Importing an email again updates it** with task IDs, status phrases and task matches from its body, instead of skipping it.
- CSV export has *tags* and *categories* columns instead of *category*, and adds *task* and *task_status*.
- **Your data is converted automatically**, after keeping a copy as `records.backup-….json`. 0.4 categories with a filter, a task, or no child categories become tags; categories with child categories become categories holding every tag below them; a parent's filter carries over as *Only when also tagged*. Task categories become tasks (one per ID if they were split, with a filter that mentions it), issue labels become tags, and due dates, statuses you set and notes are kept.
- **Stored format (version 5):** records store tag ids, task IDs, which tasks they matched and a subject thread hash; tags, categories, tasks, task settings and tag notes each have their own list in `records.json`, which is encrypted like everything else. Chart presets live in `data.json`.

## 0.4.0 — 2026-11-22

Addresses every finding from the Obsidian community directory's automated review, and tightens privacy further.

- **Requires Obsidian 1.13 or later.** Earlier Obsidian versions keep 0.3.2.
- **Drop folder removed.** The plugin no longer reads or deletes files outside the vault and no longer uses Node's file system module. Import by dropping emails anywhere in Obsidian, or with *Import email files…*. If you had a drop folder set, you're told once; its files are untouched.
- **No clipboard access.** *Copy search* is now *Find in your mail app*, which shows the search text for you to select. The recovery key no longer has a Copy button.
- **Settings are searchable.** The settings tab uses Obsidian's declarative settings, so its options (and your category names) show up in Obsidian's settings search. Destructive buttons use the new destructive style.
- **Plain backups are removed when you turn on encryption.** Unencrypted `records.backup-….json` copies in the plugin folder are deleted once the encrypted file is saved.
- **Dialogs close when the tracker locks**, so an email's subject, sender or your filters don't stay on screen after auto-lock.
- The build's privacy guard now also fails on clipboard access and Node file system modules, and lint fails on deprecated Obsidian APIs.

## 0.3.2 — 2026-11-04

- Requires Obsidian 1.7.2 or later. 0.3.1 claimed 1.5.0, but it already relied on an API added in 1.7.2.
- Passes Obsidian's plugin lint rules (`eslint-plugin-obsidianmd`) with no errors, ahead of submission to the community directory. Run `npm run lint`.
- Tightened types in the chart statistics and settings loading, and removed unneeded type assertions.
- UI text follows Obsidian's sentence-case style.

## 0.3.1 — 2026-11-04

First public release.

- **Sensitive encryption changes need your passphrase.** Creating a recovery key, changing the passphrase or turning encryption off asks for the current passphrase (or recovery key), so someone at an unlocked, unattended computer can't make their own recovery key.
- **Warning if encryption silently goes away.** If `records.json` turns up unencrypted or missing while encryption was on (e.g. replaced by a sync conflict), you're warned instead of new data quietly being saved as plain text.
- **Lock is reliable.** Locking writes the encrypted file before forgetting the key, and only says "locked" once it really is.
- **Damaged data is handled.** Settings, categories and records are checked when loaded. Colours must be plain hex values, so an edited or synced file can't inject CSS that loads a remote resource. If `records.json` can't be read, or some entries are damaged, a backup copy is kept and you're told where it is, instead of the plugin failing to start. Unknown dashboard chart types are skipped.
- A file saved by a newer version of the plugin says so, instead of reporting a wrong passphrase.
- Email drops and activity (for auto-lock) are also caught in pop-out windows.
- Files over 50 MB are rejected before they're read.
- Releases are built in GitHub Actions with build provenance attestations. MIT license; bundled third-party licenses are in `THIRD_PARTY_LICENSES.md`.

## 0.3.0 — 2026-11-03

- **Tasks rethought: the category is the task.** Its emails, including those in its child categories, are the task's activity. Status follows the newest email containing a status phrase: Done ("resolved", "completed", "closed"), Waiting ("waiting on", "pending", "on hold") or Reopen ("not resolved", "still not working"). The longest phrase wins, and quoted reply history is ignored. Phrases are editable per task.
- Milestones: ordered phrases per task (e.g. approved → ordered → delivered) shown as progress with the date each was reached.
- New **Tasks** card on the dashboard: status and why, a manual status override (holds until a newer email changes it), progress, last activity, days open and due date. Click a task for its email timeline.
- The email table's Status and Due columns are replaced by **Signal**, showing what each email contributed to its tasks. Search covers status phrases.
- Task categories show a clipboard icon in the category list, settings, chips and the category filter.
- Per-email statuses from 0.2.x are dropped; status now belongs to the task.
- **Recovery key for encryption.** Turning encryption on shows a one-time recovery key. "Forgot passphrase?" on the unlock screen unlocks with it and sets a new passphrase. Changing the passphrase keeps the recovery key valid, and you can create a new key in settings. Existing encrypted files upgrade on unlock and prompt you to create a key.
- CSV exports always warn that the file is not encrypted.
- "Sub-categories" are now called "Child categories".
- HTML emails keep their line breaks when converted to text, so reply headers are recognised.

## 0.2.1 — 2026-11-03

- Fixed: saving a category while the settings tab had been opened froze Obsidian. The change was saved, but the settings tab kept redrawing itself in an endless loop.
- The category editor has a **Relationships** section with two lists, **Parent categories** and **Sub-categories**. Tick existing categories in either list, or type a name to create a new one. Choices that would put a category inside itself are greyed out.

## 0.2.0 — 2026-11-03

- Categories can have several parents (e.g. Acme under both Newsletters and Vendors), and an email gets every category it matches. A parent with its own filter must also match for an email to count through it; a parent with no filter is a group. Priority order is gone.
- Existing data migrates automatically: categories move from `data.json` into `records.json`, and each email keeps its category. Emails that also match another category pick it up the next time filters run.
- Manage categories from the dashboard (hover a category for edit, add and delete; right-click for "Remove from parent") and from settings, which now has a delete button on each row.
- Place an email in categories by hand from the table, or send it back to automatic sorting.
- Dashboard charts are configurable panels: stacked or grouped bars, lines, ranked bars, donut, category × period and day × hour heatmaps, calendar, top senders, task status. Add, remove, resize and reorder them.
- Optional encryption of `records.json`, including categories and filters (AES-256-GCM, key from your passphrase via PBKDF2-SHA-256 with 600k rounds). Unlock once per session; idle auto-lock; Lock and Unlock commands. CSV export warns that the file is unencrypted.
- Saves go through a temporary file, so a crash can't corrupt the data.
- Generic examples in placeholders and tests.

## 0.1.0 — 2026-11-03

First release.

- Drop emails (Outlook drag, `.eml`/`.msg` files, or a watched folder outside the vault) to import them.
- Sort into categories and sub-categories with keyword, sender and domain filters, checked by priority; unmatched emails go to Uncategorized, where you can build a filter from the email.
- Dashboard with activity over time per category and optional task tracking (Open / Waiting / Done, due dates).
- Stores references only: subject (optional), sender, date, Message-ID and a few keywords. Never saves body, recipients, attachments or the original file.
- No network access, enforced by a build-time scan of `main.js`. HTML is never rendered.
- Pre-commit hook and `.gitignore` block email and data files from the repo; `.gitattributes` keeps LF endings so the hook runs on Windows.
