# Email Task Tracker

> **Status: in development.** This plugin is at an early stage (0.x) and is subject to change. Features, settings and the stored record format may change between versions. Export your records to CSV before updating.

Drop emails into Obsidian and they're **tagged** by your own keyword, sender and domain filters. Group tags into **categories**, e.g. *Acme* and *Weekly Digest* in *Newsletters*. Anything that matches nothing is **Untagged**, and you can build a filter straight from the email. A dashboard lists your emails, with charts of activity over time on their own tab. Any email can become a **task**, and each task has its own filter (e.g. emails mentioning `ExampleDesk: 30551`), so its status (Open / Waiting / Done) follows what its emails say.

The plugin stores only a short reference to each email, never its body or attachments, and can encrypt what it stores. It's desktop-only.

## Installation
Requires Obsidian 1.13 or later (desktop).

- **Community plugins:** in Obsidian, open *Settings → Community plugins → Browse*, search for **Email Task Tracker**, then install and enable it.
- **Manual:** download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/chaxic/obsidian-email-task-tracker/releases/latest) into `<vault>/.obsidian/plugins/email-task-tracker/`, then enable the plugin under *Settings → Community plugins*.

## What is stored, and what isn't

The plugin reads each email **in memory only** to sort it. It saves a small reference record:

| Saved | Never saved |
|---|---|
| Subject (can be turned off) | Body text or HTML |
| Sender address and domain | Recipients (To/Cc/Bcc) |
| Date, Message-ID | Attachments |
| Up to N single keywords (no numbers; configurable, 0 = none) | The original file |
| Tags, and the task status phrases found in the email (e.g. "resolved") | |
| Status fields a task asks for, e.g. `Status = Resolved` (only the label/value pairs you set up) | |
| Task IDs that follow a label you set (e.g. `Job# 20117`), which tasks an email matched, and a hash of the subject so replies join their thread | Any other numbers |
| Task names, due dates, and links (vault paths) to notes you attach to tasks or tags | |

Tags, categories, filters, tasks and records live in `.obsidian/plugins/email-task-tracker/records.json` in the vault. Preferences such as dashboard layout live in `data.json` next to it. Nothing else is written, except a CSV file when you export, a `records.backup-….json` copy if `records.json` is ever found damaged or converted to a newer format (see *Security controls*), and notes you create or link (see *Notes*). To find the original email, click its subject (see *Opening the original email*).

### Encryption (optional)
*Settings → Encryption → Turn on* encrypts `records.json`. Tags, categories, filters, tasks and task settings are encrypted too, since they can contain sender addresses. Windows Explorer can still see and open the file, but its contents are unreadable ciphertext.
- **How:** a random AES-256-GCM data key encrypts the data, with a fresh IV on every save. The data key is stored twice, each copy locked by a different key: one made from your passphrase (PBKDF2-SHA-256, 600,000 rounds), and one made from your recovery key.
- **Recovery key:** shown once when you turn encryption on. Keep it in a password manager or print it. On the unlock screen, *Forgot passphrase?* lets you unlock with it and set a new passphrase. Changing your passphrase doesn't invalidate it; *Create new key* does.
- **Unlocking:** once per session. The keys exist only in memory.
- **Auto-lock:** after 15, 30 or 60 idle minutes. *Lock now* is a command. Locking writes the encrypted file first, and only reports "locked" once the data is gone from memory.
- **Sensitive changes ask for your passphrase.** Creating a recovery key, changing the passphrase and turning encryption off need the current passphrase (or the recovery key), not just an unlocked session.
- **If encryption disappears, you're told.** If `records.json` turns up unencrypted or missing while encryption was on (for example, replaced by a sync conflict or an old backup), the plugin warns you instead of quietly saving plain text.
- **If you lose both the passphrase and the recovery key, the data cannot be recovered.**
- **CSV exports are plain text.** You're warned on export; delete them when done.
- **Plain backup copies are removed.** Turning encryption on deletes unencrypted `records.backup-….json` files in the plugin folder. Copies elsewhere aren't erased, such as in sync history, other backups, or the old file's space on disk.

The plugin works fully offline. It never connects to anything.

## Disclosures
- **No network access and no telemetry.** The plugin never makes network requests or collects usage data.
- **No file access outside the vault.** The plugin reads only the email files you drop in or pick, and writes only inside its plugin folder (plus CSV exports, in the vault root). It doesn't use Node's file system module.
- **Email drops anywhere in Obsidian.** `.eml` and `.msg` files dropped anywhere in Obsidian, including pop-out windows, are imported by this plugin instead of being saved into the vault. Other files are left alone.
- **Clipboard: write-only, and only when you click.** Clicking an email's subject (with Gmail links off) copies its search text (sender, subject and day) so you can paste it into Outlook. Nothing else is ever copied, and the plugin never reads the clipboard. If Windows clipboard history or clipboard sync is on, that text is kept there like anything else you copy. The recovery key is shown for you to select or type yourself.
- **Links.** *Open in Gmail* (off by default) opens your browser, only when you click it. It's the only thing that leaves Obsidian.
- **Desktop only.**
- **Storage and sync.** Without encryption, records are stored as plain text in the plugin folder. If Obsidian Sync (or another sync tool) includes plugin folders, `records.json` syncs with them. *Export to CSV* writes subjects and senders to a file in the vault root.
- **Uninstalling deletes your records.** Removing the plugin deletes its folder, including `records.json`. Export to CSV first if you want to keep them.

### Security controls
- **No network, clipboard reading or file system access.** `npm run build` scans the bundled `main.js` and fails if it finds `fetch`, `XMLHttpRequest`, `WebSocket`, `requestUrl`, workers, WebRTC, `src` assignments, remote CSS `url()`s, Node network or file system modules, any clipboard use other than writing text, dynamic `import()` or unexpected URLs. This covers dependencies too.
- **Email details close when the tracker locks.** Dialogs that show an email's subject or sender, or your filters, close as soon as the tracker locks.
- **An email's HTML is never rendered as it is.** For matching it's converted to text with an inert `DOMParser` document, so tracking pixels and remote images never load. The import window shows a copy rebuilt from that inert document, element by element, from a short list of layout elements (paragraphs, tables, lists, bold). Scripts, style sheets, images, links, forms and frames are left out (a link shows as its text, an image as its alt text). The email's styling is read, and only plain values are carried over: hex colours, sizes, spacing, alignment and local font names. Anything that can point elsewhere (`url()`, `@import`, `@font-face`, CSS variables) is dropped. Nothing in the copy can load or run anything.
- **Stored data is validated.** Settings, tags, categories and records are checked when loaded. Colours must be plain hex values, so an edited or synced file can't inject CSS that loads a remote resource. If `records.json` can't be read, or some entries are damaged, a `records.backup-….json` copy is kept and you're told, instead of the plugin failing to start. The same copy is kept, as it was on disk (still encrypted, if it was), before an older file is converted to a newer format.
- **No accidental copies.** Email files dropped anywhere in Obsidian, pop-out windows included, are captured before the editor or file explorer can save them into the vault.
- **Size limit.** Files over 50 MB are rejected before they're read.
- **Repo hygiene.** `.gitignore` and a pre-commit hook (`.githooks/pre-commit`) block `.eml`, `.msg`, `.csv`, `data.json` and every `records*.json` file, including temporary and backup copies. Test fixtures are synthetic.
- **Recommended:** turn on BitLocker for the drive holding the vault, and keep the vault out of cloud sync, or exclude the plugin folder from it.

## Getting emails in
- **Classic Outlook (Windows):** drag a message onto the dashboard (the top half imports and shows the email so you can build filters from it, the bottom half only imports), or anywhere in Obsidian. If nothing happens, turn on *Settings → Drop diagnostics*, try again, and note what it reports. Fallback: drag the message to a folder (Outlook saves a `.msg`), then drop that file in, or use the dashboard's import button.
- **Gmail (web):** open the email → ⋮ → *Download message* → drop the `.eml` file.

## Tags and categories
**Tags** do the sorting. Each tag has a filter, and every section you fill in must match:
- **Contains any of**: at least one keyword or phrase.
- **Contains all of**: every keyword.
- Under **More conditions** (opened for you when any are set):
  - **Never if it contains**: excludes.
  - **From these addresses / domains**: domains include subdomains.
  - **Look for keywords in**: subject, body, sender name.
  - **Only when also tagged**: only tag emails that also have one of the tags you tick, e.g. *Sync* only on *Helpdesk* emails.

An email gets **every** tag whose filter matches, so it can have several. A tag with no filter is only added by hand.

**Categories** group tags. They have no filter of their own: an email is in a category when it has any of its tags. A tag can be in several categories, e.g. *Acme* in both *Newsletters* and *Vendors*, or in none.

**Only categories have a colour.** Choose one when you create or edit a category. Tags are plain grey chips, so a colour always means a category.

**Choosing what to show.** The dashboard's title is a dropdown: click it to pick *All emails*, a category, or *Untagged*. Each category in the list shows its colour, its tags and its email count. Right-click a category to edit it, delete it, or add a tag to it. *New category* is at the bottom, and **Edit category** sits at the top right while one is shown.

**Filtering by tag.** Under the title is one row: the *Emails* and *Tasks* tabs, then **Filter**, **Sort** and **Search**.
- Nothing ticked under **Filter** means everything in the selection: all emails, or every email in the category. Tick one or more tags (with a category, from its tags) to only show emails with any of them. Ticked tags appear as chips under that row, and a chip's **×** unticks it.
- When a list comes up empty, it says why and offers the one click that fixes it: *Clear search*, *Clear filters*, or *Show all time* when only the period hides what you're looking for.
- **Filter** also sets the period (default: last 90 days) and, on the Tasks tab, the status. The button turns blue while a filter is in use, and *Clear* resets them.
- On the Tasks tab, the period only hides **done** tasks with no activity in it: open and waiting tasks always show. A line at the end of the list says how many are hidden, with *Show all time*.

Clicking a tag anywhere else (on an email, a task or a chart) shows only that tag. Right-click a tag chip to edit it, and use *New tag* in the picker to add one. The *Search* box also matches tag and category names. You can manage everything from *Settings → Email Task Tracker* too.

To tag an email by hand, use **Edit tags…** in its ⋯ menu, the **+** on an untagged email, or the **+** next to its tags in the import window. Tick a tag to put it on by hand, even if its filter doesn't match; untick one to take it off. Each tag is set on its own: the email's other tags keep following their filters. *Clear changes by hand* lets the filters decide again. **New tag from this email…** builds a filter from its sender, domain and keywords: click a suggestion to add it.

New imports are matched against the full email. Re-running filters on past emails can only use what was stored (subject, sender, keywords). A tag you put on or took off by hand stays that way when filters run again.

**Coming from 0.4?** Categories with a filter, a task, or no child categories become tags. Categories with child categories become categories holding every tag below them. A child under a parent with its own filter gets *Only when also tagged* with that parent, so it still only matches within it. A copy of the old `records.json` is kept as `records.backup-….json`.

**Tasks from 0.4 or earlier 0.5 builds** carry over too. A task category or tag split by ID becomes one task per ID, whose filter mentions that ID (emails with no ID keep their tags). Any other one becomes a single task holding its emails. Status phrases and ID labels become the defaults in *Settings → Tasks*, and milestones move onto the tasks. Issue labels become tags, and notes on an issue go to that tag. Due dates, statuses you set and linked notes are kept.

## Tasks
A task is something you follow through its emails, such as a support ticket. Each task has its own filter, so it can track any ticket system, e.g. `ExampleDesk: 30551`, `Case: ABC` or `REQ-12AB3`.

**Starting a task:**
- **Build a task in the import window.** The window fits on one screen, even at half a monitor's width: a header line, the task builder, and the email, which scrolls on its own. In a wide window the builder sits beside the email; in a narrow one, above it. The builder is three lines, one per section, each saying what's in it; click one to open it (one at a time). Highlight text in the email and a small bar appears next to it: **Find**, **ID**, **Open**, **Done** and **⋯** for the rest (tags, Waiting, milestones). You can also drag the highlight onto a section, or right-click it.
  1. **Find emails.** Each condition looks in the part of the email it came from: text from the Subject only matches subjects, the sender only matches the sender, and so on. Each one has a strictness:
     - *Loose*: the same letters and digits in order; case, spacing and punctuation don't matter. The default for the subject and To.
     - *Exact*: the same characters as a whole phrase, punctuation included; only case and the amount of spacing don't matter. A sender is compared by address, so `Test Helpdesk <helpdesk@example.test>` matches any email from that address, whatever the display name.
     - *Label → value* (body only): a label and its whole value, such as a *Status | Active* table row or a *Status: Active* line. Highlight from the label cell into the value cell (or a *Label: value* line) and it's set up for you. A sentence such as *Changed Status from: New -> Resolved* doesn't count.

     All conditions must match. Change where a condition looks, its text or its strictness in place; a sentence above the sections says what the task will track, with how many emails here and earlier it finds.
  2. **Task ID** (optional). Drag text that includes the ID, e.g. *[EXTERNAL] ExampleDesk: 10482* from the subject, and click the ID if it isn't picked already. The text before it becomes the label every ID follows; click a word of the label to start it there (e.g. to leave out *[EXTERNAL]*). Choose where to look (subject, body or both) and what the ID looks like (*exactly 5 digits*, any number of digits, or letters and digits). This makes it a **per-ID** task (the *Per ID* switch next to its name): one task whose IDs each get their own status, e.g. *ExampleDesk › 10482 · Report not updating*.

     For one task per ID, these conditions only decide which emails *start* a task for an ID. After that, every email with the same ID joins its task whatever else it says, so the replies and the closing email are on it too.
  3. **Progress.** Open, Waiting and Done, each with what moves a task there. Drag a *Status | Active* row onto Open and it becomes a **status field**: the task is open when an email's *Status* is *Active*. Done then offers *Status = ___* with the label filled in, so you only type *Resolved*. A field beats any phrase and only counts as a label with that whole value, so a comment like "am I alright to update this ticket to resolved?" no longer closes the task. Plain phrases still work: drop or type one instead. Setting a field or phrase on a status that used the default phrases replaces them for that status (they're shown, and can be put back). Milestones go here too. A strip of dots shows how the emails in the window would move the task.

     Fields are read when an email is imported: emails imported before you add one keep their old status until you import them again.

  **Tags, then tasks.** The builder starts on **Tag**: ① Filter says which emails get it, ② Categories where it sits. Switch to **Task** to follow a tag: ① Tag picks one of the tags these emails have (the one you just made is picked for you), then ② Task ID and ③ Progress. The task tracks the emails with that tag (also ones tagged by hand), so it follows the tag when you change its filter. The name box at the top renames what you're building; its ▾ picks another tag or task, or starts a new one. Find emails takes sets of conditions: all of a set must match, any set will do (*Add another set (or)*), e.g. (Subject ExampleDesk and From helpdesk) or (Body Job# and From helpdesk). Each box takes typing straight away; its pipette takes the next text you highlight in the email. Click a condition to see where it is in the email; ▾ or right-click it to change it.

  **Tags too.** Switch the builder to **Tag** to build a tag the same way: drag in its conditions, tick its categories (or type a new one), and optionally *Only when also tagged*. *Create tag* tags the emails in the window from their full text; a tag whose condition needs the body or recipients keeps its emails when filters run again. Each Progress step (and Find emails) has an eraser that clears it.

  **What it takes.** A line above the email says whether the task takes this email (and for which ID) or what it's missing; the dots next to *‹ ›* fill in for the emails it takes; and the count at the bottom (*Takes 1 here · 6 earlier ▾*) lists them, with the reason for each email it skips and the tasks saving would start. **↶ ↷** (or Ctrl+Z, Ctrl+Shift+Z) undo and redo any change in the builder until you save.

  What the task picks up is marked in the email as you go, in the colour of the part it looks in (Subject blue, From pink, To yellow, Body purple), and the table cells of its fields are outlined in their status colour. *Create task* saves it; nothing is saved before that. Pick a task in the panel's dropdown to edit it the same way: a per-ID task is one entry, and a line under its name says which of its IDs this email is on.

  **What's on this email.** A line above the email lists the email's tags and tasks (a per-ID task with the ID and its status, e.g. *ExampleDesk › 10482 · Report not updating · Done*), after what the builder does with it. Point at one to make its words in the email stand out; click it to open it in the builder. **+** tags the email by hand; right-click a tag put on by hand to take it off. Clicking highlighted text in the email does the same: it opens the tag or task that found it, or offers a menu when several did. If the builder has unsaved changes, it asks first. *Tags, status and more…* opens the full task editor.

  Body, To and *Label → value* conditions (marked with a clock) are checked when an email is imported: older emails' text isn't stored, so they keep the result they had, and the count says how many *can't be checked*. Import them again to check them in full. A *Status = Active* condition under *Find emails* gets a hint: there it only decides which emails belong, so it offers to move it to Progress.
- **Highlight and right-click.** After you drop emails in, they open in a window, newest first (*‹ ›* steps through a batch). It shows the subject, sender, recipients and date, then the email itself. HTML emails show with their own colours on a white page, as your mail app shows them with dark mode off; the header's **⋯** menu can adapt the colours to a dark theme instead (an approximation of Outlook's dark mode) or show the plain-text version. Highlight anything, then right-click it (or use the bar's **⋯**):
  - **Add to Find emails** and **Pick the task ID from this…** put it into the *Build a task* panel.
  - **Track as new task now**: the task holds the email and finds every email that mentions the text. For a sender address or domain, it tracks emails from it.
  - **Add to "…"'s filter**: emails mentioning the text join the task this email is on.
  - **Tag emails mentioning "…"**, or for an address **Tag emails from …** / **from @domain**: opens the tag editor with the filter filled in, to start a new tag or add to an existing one. On save, the emails in the window are tagged from their full text.
  - **Open / Waiting / Done when an email says this** and **Add as a milestone** put it into the builder's *Progress*: a *Status | Resolved* row as a status field, anything else as a phrase. With nothing built yet, they edit the task this email is on (its per-ID task, if it has one). Save to keep it.

  **Why this email matched.** The header's **ⓘ** button (with how many applied) opens a list of every tag, task, template, task ID and status phrase that found something in it, and what it did: *Tagged*, *On this task*, *Blocked by “newsletter”*, *Needs “report” too*, *Marks done via “status resolved”*. Each word it found is a chip saying where it was (subject, body or sender); click one to scroll to it, with that row's words standing out. The same words are marked in the email, coloured by what found them: a tag's category colour, the accent colour for tasks and templates, an outline for task IDs, red for words that block a filter, and the status colours for status phrases. A status phrase in the quoted reply is dashed when it doesn't count. Click a name to edit that tag or task; the emails in the window are checked again on save. The highlighter button in the header turns the marks off.

  The email's text, HTML and recipients are only kept while the window is open and are never saved. To see an older email again, drop it in again. Turn the window off under *Settings → Tasks → Show emails after import*, or in the header's **⋯** menu. On the dashboard, where you drop decides instead: the top half shows the window, the bottom half doesn't.
- **New task** on the Tasks tab creates an empty one. Add emails later, or give it a filter.
- **Make task…** in an email's ⋯ menu creates one from that email. It holds the email, and its filter looks for the email's task IDs. Once you have tasks, the menu says *Add to task…* instead, and *Make task from this email…* is the first choice in its list.
- **Automatically, from IDs:** in *Settings → Tasks*, set the labels that come before an ID, e.g. `Job#`. An email with a new ID, such as *Job# 20117*, starts its own task that mentions it.
- **Per ID:** turn on *Per ID* in *New task* (or in the builder) for a task such as *ExampleDesk* that follows many tickets. Its filter says what the emails mention (e.g. `sync error`), and its *ID labels* say what comes before an ID (e.g. `ExampleDesk`; leave them empty to use the labels in settings). An email that matches the filter **and** carries an ID starts that ID, named after the ID and the subject, e.g. *10482 · Report not updating*. Later emails with the ID join it even without the filter's words, and replies join through their thread.
  - A task you already track for one of its IDs becomes one of its IDs instead of getting a twin; *Edit task* lists what saving would start and take in.
  - Its IDs use its status phrases, milestones, tags and *Include replies* setting, so you set them once. Editing one ID only changes its name and the ID it looks for.
  - On the Tasks tab a per-ID task is a header over its IDs, with how many are open, waiting and done; click it to fold them away. Its ⋯ menu has *Edit task…*, *Add an ID by hand…* and *Stop splitting by ID* (each ID stays, as a task of its own, unless you choose to stop tracking them too). An ID you stop tracking isn't started again.

**Which emails a task tracks:**
- **Its filter.** Choose **Edit task** to set it.
  - *Mentions any of* lists IDs or phrases. Spacing, case and punctuation inside an ID don't matter: `REQ-12AB3` also finds "req 12ab3", and `ExampleDesk: 30551` finds "ExampleDesk:30551". The whole ID must match, so `REQ-12AB34` doesn't count.
  - You can also limit it by sender or domain, exclude words, and choose where to look: subject, body, sender name.
- **Replies**, when *Include replies* is on: emails with the same subject as one of its emails (ignoring RE:, FW: and tags like [EXT]). A thread that belongs to more than one task isn't guessed.
- **By hand:** *Add to task…* and *Remove from “…”* in an email's ⋯ menu. An email you remove never rejoins on its own.

An email can be on several tasks, e.g. when it mentions two tickets.

**What is checked when:**
- New emails are checked against every task's filter in full when you import them. Only *which* tasks matched is stored.
- When you save a task, or *Re-run filters*, past emails are checked against what was stored: subject, sender, keywords and task IDs. A condition on the body or To can't be checked then, so a past email keeps the result it had at import.
- To check a past email's body again, drop it in again. It isn't duplicated.

**Status** follows what the emails say:
- *Settings → Tasks* holds the default phrases for *Done* (default: resolved, completed, closed), *Waiting* (waiting for, waiting on, pending, on hold) and *Reopen* (reopened, not resolved, still not working, still an issue). A task can have its own phrases instead, in **Edit task**. The status follows the newest email that contains one.
- A phrase's words may be split by spaces, a line break, a table cell, ":", "|" or a dash, so `status resolved` finds a *Status: Resolved* field in a ticket system's email. Use it instead of `resolved` when a ticket email's comments say things like "once processing is completed" before the ticket is actually closed.
- Picking a status phrase from an email's text for a task that uses the defaults gives the task its own phrases. That status then listens only to the phrase you picked, so `status resolved` replaces *resolved, completed, closed* for that task, and its other statuses keep the defaults.
- The longest phrase wins, so "not resolved" beats "resolved". Quoted reply history is ignored, so an old "is this resolved?" doesn't count.
- **Milestones** (in Edit task): an ordered list of phrases, e.g. approved, ordered, delivered. Each is ticked off, with its date, the first time one of the task's emails mentions it, and progress shows as ●●○ 2/3.
- **Set it yourself:** click the task's status (e.g. *● Open*) and pick one under *Set by hand*; a small hand marks it. Your choice holds until a newer email changes it; choose *Automatic* to hand back control.
- On the Emails tab, an email on a task starts with the task icon and a dot in the task's status colour. Click it to open the task; if the email is on several tasks, pick one from the list. Hover it to see the task's name and, when there is one, the phrase this email said.

### Viewing and editing a task
The Tasks tab lists each task with its email count, tags, progress, due date, status and last activity. Its ⋯ menu has *Edit task…* and *Stop tracking*. Click a task to **view** it under its row. The view only adds what the row doesn't show:
- one line with how long it has been open (or took to resolve), time spent *Waiting* and how often it reopened (each only when there is any; the row's date already says when it was last active), and the **due date** (*+ Due date* until you set one)
- a **Tracks** line summing up its filter, e.g. *emails mentioning ExampleDesk: 30551 · and their replies · 1 added by hand*; click it to edit the task. It's left out when the task's name already says it, e.g. a *Job# 20117* task that tracks emails mentioning Job# 20117 and their replies
- a **timeline** of every email, oldest first, grouped under a heading per day. Each entry is a card beside a dot on one line. The card leads with the time, and only shows what's new since the entry before: the subject when the thread changes, the sender when someone else writes, tags the task doesn't already have, other tasks the email is on, and status changes (e.g. *Open → Waiting · "pending"*) or milestones. The time since the previous email (e.g. *+15m*) sits on the line between the two dots. Click the time (or subject) to open the email; hover a card for its ⋯ menu. The dot and the card's edge take the colour of the status after that email; hover the entry to see the phrase. Statuses you set by hand show as a ring and a dashed card.
- its **notes**, with *Add note* under them.

**Edit task…** (or clicking the Tracks line) opens the editor. There you set the name, the filter (senders, exclusions and where to look are under *More conditions*), replies and tags, and see the emails added or removed by hand. A preview right under the filter shows how many emails the task would track. Its own status phrases and milestones are under *Status and milestones*, which opens by itself once a task has either. *Stop tracking* removes the task; its emails stay.

### What keeps coming back
Tags show which kinds of task recur. Tag the emails (or the task itself) with something like *Sync error*, then use the charts:
- **Recurring tags** counts tasks per tag, with median time to resolve. ⚠ marks tags that recur but have no note yet.
- **Time to resolve** ranks tags slowest first.
- **New tasks over time** shows how often each starts.

Click a bar to list those tasks.

### Notes
On a task, **Add note** opens one picker: type a name and choose *Create* to make a note from your template (*Settings → Notes*: folder, template, frontmatter), or pick an existing note to link it. Use notes for whatever you keep about a task: a fix, a decision, meeting notes.
- A note starts on its task. Its ⋯ menu can **show it on every task with one of its tags**, past and future, or take it back to *only this task*.
- Templates can use `{{title}}`, `{{task}}`, `{{tags}}` and `{{date}}`. Their values go in as plain text, so a task named after an email's subject can't add links, images or HTML to the note.
- Linked notes follow renames and moves.
- By default the plugin adds `email-tracker-tasks: [Job# 20117]` or `email-tracker-tags: [Sync error]` to the note's frontmatter, so you can find or query them, and removes it when you unlink. Turn this off in settings.
- Notes are ordinary vault notes and **are not encrypted**, even when the tracker is. Only what you write in them, and the task or tag name in their frontmatter, ends up there.

## Dashboard
The dashboard's header and the Charts section stay put: only the email or task list scrolls, so you can compare it with open charts. It holds a title you can click to choose what to show, then one row with two tabs, **Filter**, **Sort** and **Search** (see *Tags and categories*). Below it are a **Charts** section and the current tab:
- **Emails** (the default): the list of emails for the selection, period and search. Each row shows its task (icon and status dot) when it's on one, the subject over the sender and tags, and the date (the time for today's emails). Before your first import, a drop zone takes the list's place; after that, drop files anywhere on the dashboard. Hover a row to edit its tags, and use its ⋯ menu (or right-click) for tags, tasks and deleting the record. The menu leaves out what a click already does: the subject opens (or copies) the email, and the task icon opens the task. **Sort** orders them newest or oldest first, or by subject or sender.
- **Tasks:** the tasks for the selection. See *Tasks*. **Sort** orders them open first (the default), by latest activity, creation, due date, number of emails or name.

The page title says what's selected: *All emails*, *Untagged*, a category or a tag. Next to it are an import button and a ⋯ menu with *Re-run filters*, *Export CSV* and *Settings*. When encryption is on, a lock button sits next to it.

### Opening the original email
Click an email's subject:
- With *Settings → Gmail search links* on, it opens Gmail in your browser at that message, found by its Message-ID.
- Otherwise it copies Outlook search text, e.g. `from:helpdesk@example.test subject:"…" received:2026-11-19`, and the notice names the email's time. Paste it into Outlook's search: replies in one thread share a sender and subject, so the day narrows it down, and the time tells you which one to open (Outlook can't search by time). On a task's timeline, clicking an entry's time does the same. With Gmail links on, *Copy search text* in the email's ⋯ menu does the same.

Outlook doesn't let another app open a particular message, so there's no direct Outlook link. The only way around that would be for the tracker to keep a copy of each email file. Those copies would hold the full email, unencrypted, and would sync with your vault. The tracker deliberately doesn't keep them: it stores only a reference to each email.

### Charts
The Charts section sits under the header, above the list. Click its title to hide or show it.
- **Presets** are named sets of charts, so you can switch views quickly. *Overview* and *Tasks* are there to start with. The preset picker shows once there's more than one.
- The section's ⋯ menu turns charts and the summary numbers on or off, sets *Group by* (day, week or month, for charts over time), adds a chart, saves the current charts as a new preset, and renames or deletes it.
- Each chart's own ⋯ menu picks its type, style, width and position. Changes are saved into the current preset.
- **The eye on each row** says whether it counts in the charts, like a layer's eye in an image editor. Click it to leave an email or task out (the row fades); click again to count it. Leaving a task out leaves out its emails too, and leaving out a per-ID task leaves out all its IDs, whatever their own eyes say (theirs fade, and come back as they were when you show the task again). An email on several tasks is only left out when all of them are. *N left out* next to the preset picker counts them all again. The eyes are part of the current preset, so *Save as new preset…* keeps a view with exactly these emails and tasks to come back to. They only show while the charts are open.
- Charts follow what's chosen in the title, the tag filter, and the current tab's filters: period and search, plus status on the Tasks tab. With everything shown, charts split by category, in each category's colour, plus tags in no category. With a category shown, they split by its tags. When you filter by tag, they split by the tags shown. Tags have no colour of their own, so charts give them colours from a fixed palette.

The charts you can add:
- **Activity over time:** stacked bars, grouped bars or lines.
- **Share by category and tag:** ranked bars or donut. Click a bar to drill down.
- **Heatmaps:** category or tag × period, busiest days and hours, or a calendar.
- **Top senders:** by address or by domain.
- **Tasks by status:** one bar per task, coloured and labelled by status.
- **Recurring tags**, **Time to resolve** and **New tasks over time:** see *What keeps coming back*.

## Verify a release
Releases are built by GitHub Actions from the tagged source, with a signed build provenance attestation. To check that a downloaded `main.js` came from this repository:
```sh
gh attestation verify main.js -R chaxic/obsidian-email-task-tracker
```

## Development
```sh
npm install
git config core.hooksPath .githooks   # once per clone: turns on the pre-commit hook
npm test          # vitest: parsing, classification, tasks, encryption and recovery, validation, storage-minimisation checks
npm run build     # type-check, bundle, network guard
OBSIDIAN_VAULT=/path/to/test/vault npm run deploy   # build + copy into that vault
npm audit
```
After deploying, reload Obsidian (or toggle the plugin off and on) under *Settings → Community plugins*.

Security issues: see [SECURITY.md](SECURITY.md).

## License
[MIT](LICENSE). Bundled third-party code is listed, with its licenses, in [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
