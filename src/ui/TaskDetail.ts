import { Menu, TFile, setIcon } from "obsidian";
import type EmailTrackerPlugin from "../main";
import type { NoteTarget } from "../main";
import type { Tag, TaskStatus } from "../types";
import { notesOf, threadSubjectTitle, type TaskInfo } from "../classify/tasks";
import { formatDateTime, formatDuration } from "../store/stats";
import { resolveMs } from "../store/issues";
import { STATUS_LABEL, statusBadge } from "./icons";
import { NoteSuggestModal } from "./NoteModals";
import { TaskModal } from "./TaskModal";
import { emailOpener, openEmailMenu, rowMenu, shortDate, tagPills, taskLink, type EmailContext } from "./emailRow";
import { matchesFlexibly } from "../classify/rules";

export interface TaskDetailOptions {
	/** Wait on a save; a failed write must not go unnoticed. */
	persist(saving: Promise<void>): void;
	/** For the emails on the timeline, which work as they do on the Emails tab. */
	email: EmailContext;
}

/** One item on the timeline: an email, or a status you set by hand. */
type TimelineItem =
	| { kind: "email"; at: Date; event: TaskInfo["state"]["events"][number] }
	| { kind: "manual"; at: Date; status: TaskStatus };

/**
 * A task's status as a quiet pill: dot and label, plus a hand when you set it yourself. Clicking it
 * offers Automatic or a status set by hand.
 */
export function statusPill(parent: HTMLElement, plugin: EmailTrackerPlugin, task: TaskInfo, persist: (p: Promise<void>) => void): HTMLElement {
	const s = task.state;
	const manual = s.source === "manual";
	const pill = parent.createEl("button", {
		cls: `ett-status-pill is-${s.status}`,
		attr: { type: "button", "aria-haspopup": "menu", "aria-label": `Status: ${STATUS_LABEL[s.status]}${manual ? ", set by you" : ""}` },
	});
	pill.createSpan({ cls: `ett-status-dot is-${s.status}` });
	pill.createSpan({ text: STATUS_LABEL[s.status] });
	if (manual) setIcon(pill.createSpan({ cls: "ett-status-hand" }), "hand");
	pill.title = manual
		? "Set by you. Choose Automatic to follow the emails again."
		: s.lastSignal
			? `Automatic, from “${s.lastSignal.phrase}” on ${formatDateTime(s.lastSignal.at)}`
			: "Automatic: no status phrase yet";
	pill.addEventListener("click", (e) => {
		e.stopPropagation();
		const set = (v: TaskStatus | null) => persist(plugin.setTaskOverride(task.id, v));
		const menu = new Menu();
		menu.addItem((i) =>
			i
				.setTitle("Automatic")
				.setChecked(!manual)
				.onClick(() => set(null)),
		);
		menu.addSeparator();
		menu.addItem((i) => i.setTitle("Set by hand").setIsLabel(true));
		for (const v of ["open", "waiting", "done"] as TaskStatus[]) {
			menu.addItem((i) =>
				i
					.setTitle(STATUS_LABEL[v])
					.setChecked(manual && s.status === v)
					.onClick(() => set(v)),
			);
		}
		const r = pill.getBoundingClientRect();
		menu.showAtPosition({ x: r.left, y: r.bottom + 4 }, pill.doc);
	});
	return pill;
}

/**
 * The detail shown under a task's row. The row already has the name, status, tags, email count and
 * last activity, so this only adds what it doesn't: timing, due date, what the task tracks, the
 * timeline and notes.
 */
export function renderTaskDetail(parent: HTMLElement, plugin: EmailTrackerPlugin, task: TaskInfo, opts: TaskDetailOptions): void {
	const card = parent.createDiv({ cls: "ett-task-detail" });
	const s = task.state;

	// Timing worth knowing, and the due date, on one line. Zeros are left out.
	const facts = card.createDiv({ cls: "ett-task-facts" });
	const fact = (text: string, hint?: string) => {
		const f = facts.createSpan({ cls: "ett-fact", text });
		if (hint) f.title = hint;
	};
	const toResolve = resolveMs(task);
	if (toResolve !== null) fact(`Resolved in ${formatDuration(toResolve)}`, s.resolvedAt ? `Done ${formatDateTime(s.resolvedAt)}` : undefined);
	else if (s.opened) fact(`Open for ${formatDuration(Date.now() - s.opened.getTime())}`, `Opened ${formatDateTime(s.opened)}`);
	if (s.timeInStatus.waiting > 0) fact(`Waiting ${formatDuration(s.timeInStatus.waiting)}`, "Time spent with status Waiting");
	if (s.reopenCount) fact(`Reopened ${s.reopenCount}×`);
	// How long it's been quiet isn't repeated here: the row's date column is its last activity.
	const dueWrap = facts.createEl("label", { cls: "ett-fact ett-due-wrap" });
	dueWrap.createSpan({ text: "Due" });
	const due = dueWrap.createEl("input", { type: "date", cls: "ett-due" });
	due.value = task.task.due ?? "";
	due.addEventListener("change", () => opts.persist(plugin.setTaskDue(task.id, due.value || undefined)));
	// No due date: a quiet link instead of an empty date field. It opens the date picker.
	if (!task.task.due) {
		dueWrap.hide();
		const add = facts.createEl("button", { cls: "ett-fact ett-link-btn is-quiet ett-due-add", attr: { type: "button" } });
		setIcon(add.createSpan(), "plus");
		add.createSpan({ text: "Due date" });
		add.addEventListener("click", () => {
			add.remove();
			dueWrap.show();
			due.focus();
			try {
				due.showPicker();
			} catch {
				// Not every platform can open it from code; the field is there to click.
			}
		});
	}

	// What it tracks, only when the name doesn't already say it; click to change it.
	if (trackingAddsInfo(task)) {
		const tracking = card.createDiv({ cls: "ett-tracking", attr: { role: "button", tabindex: "0" } });
		setIcon(tracking.createSpan({ cls: "ett-tracking-icon" }), "pencil");
		tracking.createSpan({ text: `Tracks ${trackingSummary(task, plugin.store.tags)}` });
		tracking.title = "Edit task";
		const openEditor = () => new TaskModal(plugin, task.task).open();
		tracking.addEventListener("click", openEditor);
		tracking.addEventListener("keydown", (e) => {
			if (e.key !== "Enter" && e.key !== " ") return;
			e.preventDefault();
			openEditor();
		});
	}

	renderTimeline(card, task, opts.email);
	renderNotes(card, plugin, task, opts);
}

/**
 * Is the "Tracks …" line worth showing? Not for a task named after the one ID it looks for, with
 * replies: the name says it all. It shows when there's more to it, or nothing at all yet.
 */
function trackingAddsInfo(task: TaskInfo): boolean {
	const t = task.effective;
	if (task.parent) return true;
	const r = t.rule;
	if (!r.anyOf.length) return true;
	if (r.allOf.length || r.noneOf.length || r.senders.length || r.domains.length || t.include.length || t.exclude.length || !t.followReplies) return true;
	return !r.anyOf.every((term) => matchesFlexibly(t.title, term));
}

/** "Emails mentioning ExampleDesk: 30551 · replies · 2 added by hand". */
export function trackingSummary(task: TaskInfo, tags: Tag[] = []): string {
	const t = task.effective;
	const r = t.rule;
	const parts: string[] = [];
	// A task built on a tag (or a template's task, through its template) follows the tag.
	const tagIds = r.tagIds?.length ? r.tagIds : (task.parent?.rule.tagIds ?? []);
	const names = tags.filter((x) => tagIds.includes(x.id)).map((x) => `“${x.name}”`);
	if (names.length) parts.push(`emails tagged ${names.join(" or ")}`);
	if (r.anyOf.length) parts.push(`emails mentioning ${r.anyOf.join(" or ")}`);
	if (r.senders.length || r.domains.length) parts.push(`from ${[...r.senders, ...r.domains].join(", ")}`);
	if (r.noneOf.length) parts.push(`never with ${r.noneOf.join(", ")}`);
	if (parts.length && t.followReplies) parts.push("and their replies");
	if (t.include.length) parts.push(`${t.include.length} added by hand${t.followReplies && !r.anyOf.length ? " (with replies)" : ""}`);
	if (t.exclude.length) parts.push(`${t.exclude.length} removed`);
	if (task.parent) parts.push(`one ID of ${task.parent.title || "a per-ID task"}`);
	return parts.length ? parts.join(" · ") : "nothing yet. Add emails from their ⋯ menu, or edit the task to say what they mention.";
}

/** "Thu, Sep 30", for the heading over each day's entries. */
function dayLabel(at: Date): string {
	return `${at.toLocaleDateString(undefined, { weekday: "short" })}, ${shortDate(at)}`;
}

/**
 * Every email, oldest first, grouped by day: one card per entry beside a dot on one rail. Each card
 * leads with its time and then shows only what's new since the entry before it (the subject when the
 * thread changes, the sender when someone else writes, tags the task doesn't already have, other
 * tasks, a status change or milestone), so a thread reads as when things happened. The time since
 * the previous email sits on the rail between the two dots. The dot and the card's edge take the
 * status after the entry.
 */
function renderTimeline(card: HTMLElement, task: TaskInfo, ctx: EmailContext): void {
	const section = card.createDiv({ cls: "ett-detail-section" });
	const s = task.state;
	const items: TimelineItem[] = [
		...s.events.map((event) => ({ kind: "email" as const, at: new Date(event.record.date), event })),
		...s.history.filter((h) => h.manual).map((h) => ({ kind: "manual" as const, at: h.at, status: h.status })),
	].sort((a, b) => a.at.getTime() - b.at.getTime());
	if (!items.length) {
		section.createDiv({ cls: "ett-muted", text: "No emails yet. Add emails from their ⋯ menu." });
		return;
	}

	let list: HTMLElement | null = null;
	let status: TaskStatus = "open";
	let prevEmail: Date | null = null;
	let prevDay = "";
	let prevSubject: string | null = null;
	let prevFrom: string | null = null;
	const clock = (at: Date) => at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

	/**
	 * A new entry. A new day starts with its heading (and the time since the last email, when there
	 * is one) and its own stretch of rail; otherwise the gap goes on the rail above the entry's dot.
	 */
	const entry = (at: Date, gap: number | null): HTMLElement => {
		const day = at.toDateString();
		const gapText = gap === null ? null : `+${formatDuration(gap)}`;
		if (!list || day !== prevDay) {
			const head = section.createDiv({ cls: "ett-tl-day-head" });
			head.createSpan({ text: dayLabel(at) });
			if (gapText) head.createSpan({ cls: "ett-tl-day-gap", text: gapText, attr: { title: "Since the previous email" } });
			list = section.createEl("ol", { cls: "ett-timeline" });
			prevDay = day;
			return list.createEl("li", { cls: "ett-tl-item" });
		}
		const li = list.createEl("li", { cls: "ett-tl-item" + (gapText ? " has-gap" : "") });
		if (gapText) li.createSpan({ cls: "ett-tl-gap", text: gapText, attr: { title: "Since the previous email" } });
		return li;
	};

	for (const item of items) {
		if (item.kind === "manual") {
			const li = entry(item.at, null);
			const from = status;
			status = item.status;
			li.addClass(`is-${status}`, "is-manual");
			const cardEl = li.createDiv({ cls: "ett-tl-card" });
			cardEl.createDiv({ cls: "ett-tl-clock", text: clock(item.at), attr: { title: formatDateTime(item.at) } });
			const line = cardEl.createDiv({ cls: "ett-tl-main ett-tl-change" });
			setIcon(line.createSpan({ cls: "ett-tl-icon" }), "hand");
			line.createSpan({ text: from === status ? `You confirmed ${STATUS_LABEL[status]}` : `You set ${STATUS_LABEL[from]} → ${STATUS_LABEL[status]}` });
			continue;
		}

		const { event } = item;
		const r = event.record;
		const li = entry(item.at, prevEmail ? item.at.getTime() - prevEmail.getTime() : null);
		prevEmail = item.at;
		if (event.change) status = event.change.to;
		else if (event.signal) status = event.signal.status;
		li.addClass(`is-${status}`);
		if (event.signal && !event.change) li.title = `Still ${STATUS_LABEL[event.signal.status]} · “${event.signal.phrase}”`;

		const cardEl = li.createDiv({ cls: "ett-tl-card" });
		// The time is what tells entries apart, so it leads and opens the email.
		emailOpener(cardEl.createDiv({ cls: "ett-tl-clock", text: clock(item.at) }), ctx.plugin, r, formatDateTime(item.at));
		const main = cardEl.createDiv({ cls: "ett-tl-main" });

		const subject = r.subject ? threadSubjectTitle(r.subject).toLowerCase() : "";
		if (subject !== prevSubject) emailOpener(main.createDiv({ cls: "ett-tl-subject", text: r.subject ?? "(no subject stored)" }), ctx.plugin, r);
		prevSubject = subject;
		const meta = main.createDiv({ cls: "ett-item-meta" });
		if (r.from !== prevFrom) meta.createSpan({ cls: "ett-mail-from", text: r.from });
		prevFrom = r.from;
		const extraTags = r.tags.filter((id) => !task.tags.includes(id));
		if (extraTags.length) tagPills(meta.createSpan({ cls: "ett-mail-tags" }), extraTags, ctx.plugin.tags, ctx.selectTag, ctx.isolated);
		const others = ctx.tasksOf(r).filter((t) => t.id !== task.id);
		if (others.length) taskLink(meta, r, others, ctx);
		if (!meta.hasChildNodes()) meta.remove();

		const changed = event.change && event.signal ? event.change : null;
		if (changed || event.milestones.length) {
			const badges = main.createDiv({ cls: "ett-tl-badges" });
			if (changed && event.signal) statusBadge(badges, changed.to, `${STATUS_LABEL[changed.from]} → ${STATUS_LABEL[changed.to]} · “${event.signal.phrase}”`);
			for (const m of event.milestones) {
				const badge = badges.createSpan({ cls: "ett-badge is-milestone" });
				setIcon(badge.createSpan({ cls: "ett-badge-icon" }), "flag");
				badge.createSpan({ text: m });
			}
		}
		rowMenu(cardEl, cardEl.createDiv({ cls: "ett-item-actions" }), "Email options", (e) => openEmailMenu(e, r, ctx));
	}
}

function renderNotes(card: HTMLElement, plugin: EmailTrackerPlugin, task: TaskInfo, opts: TaskDetailOptions): void {
	const tags = plugin.tags;
	const tagName = (id: string) => tags.find((t) => t.id === id)?.name ?? "?";
	const tagNames = task.tags.map(tagName).join(", ");
	const taskTarget: NoteTarget = { kind: "task", taskId: task.id, label: task.title };
	const tagTarget = (id: string): NoteTarget => ({ kind: "tag", tagId: id, label: tagName(id) });

	const notes = notesOf(task, plugin.store.tagNotes);
	const section = card.createDiv({ cls: "ett-detail-section ett-notes" });
	if (notes.length) section.createDiv({ cls: "ett-detail-heading", text: "Notes" });
	const list = section.createDiv({ cls: "ett-note-list" });
	// A quiet link rather than a button: notes are optional.
	const add = section.createEl("button", { cls: "ett-link-btn is-quiet ett-note-add", attr: { type: "button" } });
	setIcon(add.createSpan(), "plus");
	add.createSpan({ text: "Add note" });
	add.title = "Create a note from your template, or link an existing one";
	add.addEventListener("click", () =>
		new NoteSuggestModal(
			plugin,
			task.title,
			(name) => opts.persist(plugin.createNote(taskTarget, name, { task: task.title, tags: tagNames }).then(() => undefined)),
			(file) => opts.persist(plugin.linkNote(taskTarget, file.path)),
		).open(),
	);

	for (const n of notes) {
		const row = list.createDiv({ cls: "ett-note-row" });
		const file = plugin.app.vault.getAbstractFileByPath(n.path);
		setIcon(row.createSpan({ cls: "ett-note-icon" }), file ? "file-text" : "file-question");
		const name = n.path.replace(/^.*\//, "").replace(/\.md$/i, "");
		// An existing note is a button, so the keyboard reaches it; a missing one is plain text.
		const link = file ? row.createEl("button", { cls: "ett-link-btn is-accent", text: name, attr: { type: "button" } }) : row.createSpan({ cls: "ett-muted", text: name });
		link.title = n.path;
		const open = () => {
			if (file instanceof TFile) void plugin.app.workspace.getLeaf("tab").openFile(file);
		};
		if (file instanceof TFile) link.addEventListener("click", open);
		else row.createSpan({ cls: "ett-note-missing", text: "missing – relink" });
		if (n.tagId) row.createSpan({ cls: "ett-muted", text: `on every ${tagName(n.tagId)} task` });

		const target = n.tagId ? tagTarget(n.tagId) : taskTarget;
		const menuButton = row.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "Note options" } });
		setIcon(menuButton, "more-horizontal");
		menuButton.addEventListener("click", (e) => {
			const menu = new Menu();
			if (file instanceof TFile) menu.addItem((i) => i.setTitle("Open").setIcon("file-text").onClick(open));
			if (n.tagId) {
				menu.addItem((i) =>
					i
						.setTitle("Only this task")
						.setIcon("pin")
						.onClick(() => opts.persist(plugin.moveNote(n.path, target, taskTarget))),
				);
			}
			for (const id of task.tags) {
				if (id === n.tagId) continue;
				menu.addItem((i) =>
					i
						.setTitle(`Show on every “${tagName(id)}” task`)
						.setIcon("tag")
						.onClick(() => opts.persist(plugin.moveNote(n.path, target, tagTarget(id)))),
				);
			}
			menu.addSeparator();
			menu.addItem((i) =>
				i
					.setTitle("Unlink")
					.setIcon("unlink")
					.onClick(() => opts.persist(plugin.unlinkNote(target, n.path))),
			);
			menu.showAtMouseEvent(e);
		});
	}
}
