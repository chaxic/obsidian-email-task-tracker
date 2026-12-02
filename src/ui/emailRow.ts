import { Menu, Notice, setIcon } from "obsidian";
import type EmailTrackerPlugin from "../main";
import type { EmailRecord, Tag, Task, TaskStatus } from "../types";
import { hasHandTags, tagsOfRecord } from "../classify/engine";
import { rulesFor, signalFor, taskFromRecord, type TaskInfo } from "../classify/tasks";
import { taskInTemplate } from "../classify/templates";
import { formatDateTime } from "../store/stats";
import { STATUS_LABEL, TASK_ICON, tagPill } from "./icons";
import { ConfirmModal } from "./ConfirmModal";
import { FindEmailModal, mailSearchQuery, mailTime } from "./FindEmailModal";
import { TagModal } from "./TagModal";
import { TagPickerModal } from "./TagPickerModal";
import { TaskModal } from "./TaskModal";
import { TaskPickerModal } from "./TaskPickerModal";

const GMAIL_SEARCH = "https://mail.google.com/mail/u/0/#search/rfc822msgid%3A";

/** What an email row needs from the page it's on: the Emails list and a task's timeline share it. */
export interface EmailContext {
	plugin: EmailTrackerPlugin;
	tasksOf: (r: EmailRecord) => TaskInfo[];
	/** How many tasks there are, for "Add to task…". */
	taskCount: number;
	openTask: (id: string) => void;
	/** Show only this tag. */
	selectTag: (id: string) => void;
	/** Wait on a save; a failed write must not go unnoticed. */
	persist: (saving: Promise<void>) => void;
	/** With the tag filter isolated, the ticked tags: other tags on a row are faded. */
	isolated?: ReadonlySet<string> | null;
	/** Whether the email counts in the charts, and how to change it; rows show an eye when given. */
	chartEye?: {
		state: (r: EmailRecord) => EyeState;
		toggle: (r: EmailRecord) => void;
	};
}

/** In the charts; left out by its own eye; or left out because every task it's on is. */
export type EyeState = "shown" | "hidden" | "inherited";

/**
 * The eye at the start of a row, like a layer's in an image editor: open when the row counts in
 * the charts, crossed out when it doesn't. Left out with its task, it's faded: its own setting
 * comes back when the task is shown again.
 */
export function eyeButton(parent: HTMLElement, state: EyeState, what: string, onToggle: () => void): HTMLElement {
	const label =
		state === "shown"
			? `In the charts. Click to leave this ${what} out.`
			: state === "hidden"
				? `Left out of the charts. Click to count this ${what} again.`
				: `Left out of the charts with its task. Click to leave this ${what} out on its own too.`;
	const b = parent.createEl("button", { cls: ["ett-eye", `is-${state}`], attr: { type: "button", "aria-label": label, "aria-pressed": String(state === "shown") } });
	setIcon(b, state === "shown" ? "eye" : "eye-off");
	b.title = label;
	b.addEventListener("click", (e) => {
		e.stopPropagation();
		onToggle();
	});
	return b;
}

/** Open the email where it lives: Gmail if that's set up, otherwise copy the search text for your mail app. */
export function openOriginal(plugin: EmailTrackerPlugin, r: EmailRecord): void {
	if (plugin.settings.gmailLinks && r.messageId) window.open(`${GMAIL_SEARCH}${encodeURIComponent(r.messageId)}`);
	else void copySearch(plugin, r);
}

/**
 * Copy the email's search text (sender and subject), only because you clicked. The plugin writes
 * to the clipboard here and nowhere else, and never reads it. If copying isn't allowed, the text
 * is shown to copy yourself.
 */
export async function copySearch(plugin: EmailTrackerPlugin, r: EmailRecord): Promise<void> {
	try {
		await navigator.clipboard.writeText(mailSearchQuery(r));
		new Notice(`Search text copied. Paste it into Outlook's search, then pick the email from ${mailTime(r)}.`);
	} catch {
		new FindEmailModal(plugin, r).open();
	}
}

/** Tags as grey chips; clicking one shows only that tag. With `isolated`, tags not in it are faded. */
export function tagPills(parent: HTMLElement, tagIds: string[], tags: Tag[], onSelect: (id: string) => void, isolated?: ReadonlySet<string> | null): void {
	for (const t of tagIds.map((id) => tags.find((x) => x.id === id)).filter((x): x is Tag => !!x)) {
		const pill = tagPill(parent, t, (e) => {
			e.stopPropagation();
			onSelect(t.id);
		});
		const muted = !!isolated && !isolated.has(t.id);
		pill.toggleClass("is-muted", muted);
		pill.title = muted ? `Not in the isolated tags. Click to show only ${t.name}` : `Show only ${t.name}`;
	}
}

/** "Sep 24", with the year only when it isn't this year. */
export function shortDate(date: Date): string {
	const sameYear = date.getFullYear() === new Date().getFullYear();
	return date.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
}

/** The time for today, otherwise the short date: one line, like a mail app. */
export function shortWhen(date: Date): string {
	return date.toDateString() === new Date().toDateString() ? date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : shortDate(date);
}

/** The date column: one short line in a fixed width, so every row lines up. The full date is in the tooltip. */
export function whenCell(parent: HTMLElement, date: Date | null, label?: string): HTMLElement {
	const cell = parent.createDiv({ cls: "ett-when", text: date ? shortWhen(date) : "–" });
	if (date) cell.title = label ? `${label}: ${formatDateTime(date)}` : formatDateTime(date);
	return cell;
}

/** A row's ⋯ button; right-clicking the row opens the same menu. */
export function rowMenu(row: HTMLElement, side: HTMLElement, label: string, open: (e: MouseEvent) => void): void {
	const more = side.createEl("button", { cls: "clickable-icon ett-row-menu", attr: { type: "button", "aria-label": label } });
	setIcon(more, "more-horizontal");
	more.addEventListener("click", (e) => {
		e.stopPropagation();
		open(e);
	});
	row.addEventListener("contextmenu", (e) => {
		e.preventDefault();
		open(e);
	});
}

/** The status the email's own words give it, from the first task that hears one. */
function emailSignal(r: EmailRecord, tasks: TaskInfo[], ctx: EmailContext): { status: TaskStatus; phrase: string } | null {
	for (const task of tasks) {
		const sig = signalFor(r, rulesFor(task.effective, ctx.plugin.store.taskSettings), task.effective.statusFields);
		if (sig) return sig;
	}
	return null;
}

/** Open before waiting before done: with several tasks, the dot shows the one that needs you most. */
const STATUS_ORDER: TaskStatus[] = ["open", "waiting", "done"];

/**
 * The email's tasks as one small button: the task icon and a dot in the task's status colour.
 * One task: click to open it. Several: click to choose which.
 */
export function taskLink(parent: HTMLElement, r: EmailRecord, tasks: TaskInfo[], ctx: EmailContext): void {
	const status = STATUS_ORDER.find((s) => tasks.some((t) => t.state.status === s)) ?? "open";
	const names = tasks.map((t) => `${t.title} (${STATUS_LABEL[t.state.status]})`);
	const sig = emailSignal(r, tasks, ctx);
	const label = (tasks.length === 1 ? `Open the task ${names[0]}` : `On ${tasks.length} tasks: ${names.join(", ")}`) + (sig ? `. This email says “${sig.phrase}”.` : "");
	const b = parent.createEl("button", { cls: "ett-task-link", attr: { type: "button", "aria-label": label, "aria-haspopup": tasks.length > 1 ? "menu" : "false" } });
	setIcon(b.createSpan({ cls: "ett-task-link-icon" }), TASK_ICON);
	b.createSpan({ cls: `ett-status-dot is-${status}` });
	b.title = label;
	b.addEventListener("click", (e) => {
		e.stopPropagation();
		const only = tasks.length === 1 ? tasks[0] : null;
		if (only) return ctx.openTask(only.id);
		const menu = new Menu();
		for (const t of tasks) menu.addItem((i) => i.setTitle(`${t.title} · ${STATUS_LABEL[t.state.status]}`).setIcon(TASK_ICON).onClick(() => ctx.openTask(t.id)));
		const at = b.getBoundingClientRect();
		menu.showAtPosition({ x: at.left, y: at.bottom + 4 }, b.doc);
	});
}

/**
 * One email: its tasks (icon and status dot), subject (click to open or copy), then sender and
 * tags on one line, the date in a fixed-width column and a ⋯ menu.
 */
/** Make `el` open the email (Gmail, or copy its search text) on click or Enter. */
export function emailOpener(el: HTMLElement, plugin: EmailTrackerPlugin, r: EmailRecord, hint?: string): void {
	const gmail = plugin.settings.gmailLinks && !!r.messageId;
	el.addClass("ett-subject-link");
	el.setAttrs({ role: "link", tabindex: "0" });
	el.title = (hint ? `${hint}\n` : "") + (gmail ? "Open in Gmail" : "Copy Outlook search text");
	el.addEventListener("click", () => openOriginal(plugin, r));
	el.addEventListener("keydown", (e) => {
		if (e.key !== "Enter" && e.key !== " ") return;
		e.preventDefault();
		openOriginal(plugin, r);
	});
}

export function renderEmailRow(parent: HTMLElement, r: EmailRecord, ctx: EmailContext): HTMLElement {
	const row = parent.createDiv({ cls: "ett-item-row ett-mail-row" });
	const tasks = ctx.tasksOf(r);
	if (ctx.chartEye) {
		const state = ctx.chartEye.state(r);
		eyeButton(row, state, "email", () => ctx.chartEye!.toggle(r));
		row.toggleClass("is-chart-hidden", state !== "shown");
	}

	// The empty column keeps rows without a task aligned.
	const lead = row.createDiv({ cls: "ett-item-lead" });
	if (tasks.length) taskLink(lead, r, tasks, ctx);

	const main = row.createDiv({ cls: "ett-item-main" });
	emailOpener(main.createDiv({ cls: "ett-item-title" }).createSpan({ cls: "ett-item-text", text: r.subject ?? "(no subject stored)" }), ctx.plugin, r);

	const meta = main.createDiv({ cls: "ett-item-meta" });
	// On narrow panes the date column goes and the date shows here instead.
	meta.createSpan({ cls: "ett-meta-when", text: shortWhen(new Date(r.date)) });
	meta.createSpan({ cls: "ett-mail-from", text: r.from });
	const tagWrap = meta.createSpan({ cls: "ett-mail-tags" });
	const tags = tagsOfRecord(ctx.plugin.tags, r);
	tagPills(
		tagWrap,
		tags.map((t) => t.id),
		ctx.plugin.tags,
		(id) => ctx.selectTag(id),
		ctx.isolated,
	);
	// Untagged emails keep a faint "+"; tagged ones show the pencil on hover.
	const edit = tagWrap.createEl("button", { cls: "ett-tag-edit" + (tags.length ? "" : " is-empty"), attr: { type: "button", "aria-label": tags.length ? "Edit tags" : "Add tag" } });
	setIcon(edit.createSpan(), tags.length ? "pencil" : "plus");
	edit.title = hasHandTags(r)
		? "Edit tags (some put on or taken off by hand)"
		: r.matchedKeywords.length
			? `Edit tags (matched: ${r.matchedKeywords.join(", ")})`
			: tags.length
				? "Edit tags"
				: "Add tag";
	edit.addEventListener("click", (e) => {
		e.stopPropagation();
		new TagPickerModal(ctx.plugin, r).open();
	});
	whenCell(row, new Date(r.date));
	const side = row.createDiv({ cls: "ett-item-actions" });
	rowMenu(row, side, "Email options", (e) => openEmailMenu(e, r, ctx));
	return row;
}

/**
 * What you can do with an email that a click on the row doesn't already do: the subject opens the
 * email and a task link opens its task, so neither is repeated here.
 */
export function openEmailMenu(e: MouseEvent, r: EmailRecord, ctx: EmailContext): void {
	const { plugin } = ctx;
	const tasks = ctx.tasksOf(r);
	const menu = new Menu();
	menu.addItem((i) => i.setTitle("Edit tags…").setIcon("tag").onClick(() => new TagPickerModal(plugin, r).open()));
	menu.addItem((i) => i.setTitle("New tag from this email…").setIcon("filter").onClick(() => new TagModal(plugin, { fromRecord: r }).open()));
	menu.addSeparator();
	const makeTask = (template?: Task) => {
		const settings = plugin.store.taskSettings;
		const task = template ? taskInTemplate(r, template, settings) : taskFromRecord(r, settings);
		new TaskModal(plugin, task, { isNew: true, onSaved: (id) => ctx.openTask(id) }).open();
	};
	// With other tasks or templates around, one picker offers them and a new task; with none, straight to a new one.
	if (ctx.taskCount > tasks.length || plugin.store.tasks.some((t) => t.template)) {
		menu.addItem((i) =>
			i
				.setTitle("Add to task…")
				.setIcon("clipboard-plus")
				.onClick(() => new TaskPickerModal(plugin, r, makeTask).open()),
		);
	} else {
		menu.addItem((i) => i.setTitle("Make task…").setIcon("clipboard-plus").onClick(() => makeTask()));
	}
	for (const task of tasks) {
		menu.addItem((i) =>
			i
				.setTitle(`Remove from “${task.title}”`)
				.setIcon("x")
				.onClick(() => ctx.persist(plugin.removeRecordFromTask(r, task.id))),
		);
	}
	menu.addSeparator();
	// The subject opens Gmail when that's set up; otherwise it already copies the search text.
	if (plugin.settings.gmailLinks && r.messageId) {
		menu.addItem((i) => i.setTitle("Copy search text").setIcon("copy").onClick(() => void copySearch(plugin, r)));
	}
	menu.addItem((i) =>
		i
			.setTitle("Delete record")
			.setIcon("trash-2")
			.onClick(() =>
				new ConfirmModal(plugin.app, "Delete this record?", "Only the tracker's reference is removed; your email is untouched.", "Delete", async () => {
					plugin.store.remove(r.id);
					await plugin.store.save();
				}).open(),
			),
	);
	menu.showAtMouseEvent(e);
}
