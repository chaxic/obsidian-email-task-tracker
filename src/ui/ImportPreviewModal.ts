import { Menu, Modal, Notice, setIcon } from "obsidian";
import type EmailTrackerPlugin from "../main";
import type { ImportedEmail } from "../main";
import { buildTaskIndex, cleanSelection, MAX_SELECTION, selectionKind, type SelectionKind, type TaskInfo } from "../classify/tasks";
import { domainOf, normFieldLabel, normFieldValue } from "../classify/rules";
import type { MatchField } from "../types";
import { categoryColor, explainEmail, progressSource, type ExplainSource, type Explanation } from "../classify/explain";
import { byName, handTag } from "../classify/engine";
import { quotedStart } from "../ingest/text";
import { countsOnlyFresh, highlightWriter, termKey, writePlain, type TextWriter } from "./highlight";
import { TaskModal } from "./TaskModal";
import { closeOnLock } from "./lockGuard";
import { STATUS_LABEL, TASK_ICON } from "./icons";
import { formatDateTime } from "../store/stats";
import { renderSafeHtml, safeColor } from "./safeHtml";
import { TagModal, type ListKey } from "./TagModal";
import { idTitle } from "../classify/templates";
import { TaskBuilder, type FieldMark, type FocusSpec, type Picked, type PickedField, type ProgressKind } from "./TaskBuilder";
import { SelectionBar, type BarAction } from "./SelectionBar";
import { NamePromptModal } from "./NamePromptModal";
import { parsedInput } from "../store/records";

/** Longest body shown; the rest is cut off (matching still used the whole email at import). */
const MAX_SHOWN = 100_000;
/** Longest HTML shown formatted. */
const MAX_HTML = 2_000_000;

const KIND_ICON: Record<ExplainSource["kind"], string> = { tag: "tag", task: TASK_ICON, template: TASK_ICON, id: "hash", status: "activity", draft: "wand-2" };
const FIELD_TEXT: Record<MatchField, string> = { subject: "subject", body: "body", from: "sender" };

const PROGRESS_ACTIONS: { kind: ProgressKind; title: string; icon: string }[] = [
	{ kind: "open", title: "Open (or reopen) when an email says this", icon: "rotate-ccw" },
	{ kind: "waiting", title: "Waiting when an email says this", icon: "clock" },
	{ kind: "done", title: "Done when an email says this", icon: "check-circle" },
	{ kind: "milestone", title: "Add as a milestone", icon: "flag" },
];

/**
 * The emails just imported, newest first, with their text, so you can highlight part of it and
 * right-click to track it: start a task for a job number, or teach a task the phrase that means
 * it's done. The text lives only in this window: it is never saved, and the window closes
 * when the tracker locks.
 */

export class ImportPreviewModal extends Modal {
	private emails: ImportedEmail[];
	private at = 0;
	/** Show the plain-text version even when the email has HTML. */
	private plainText = false;
	/** What the shown email matched, for the Why popover. */
	private explanation: Explanation | null = null;
	/** The bar next to highlighted text. */
	private bar: SelectionBar;
	/** The source whose marks stand out (the others dim), from a click in that panel. */
	private focusKey: string | null = null;
	/** The chip last clicked; clicking it again clears the focus. */
	private focusTermKey: string | null = null;
	/** The "Build a task" panel; it keeps its draft while you move between emails. */
	private builder: TaskBuilder;
	/** Highlighted text being dragged from the email. */
	private dragged: Picked | null = null;
	/** Marks that stand out for a moment, after a click on a condition. */
	private termFocus: FocusSpec | null = null;
	private focusTimer: number | null = null;
	/** Marks that stand out while the pointer is on a condition, or on a mark in the email. */
	private termHover: FocusSpec | null = null;

	constructor(
		private plugin: EmailTrackerPlugin,
		emails: ImportedEmail[],
	) {
		super(plugin.app);
		this.emails = [...emails].sort((a, b) => b.record.date.localeCompare(a.record.date));
		this.builder = new TaskBuilder({
			plugin,
			emails: () => this.emails,
			current: () => this.emails[this.at],
			tasksHere: () => this.tasksOfCurrent(),
			target: () => this.tasksOfCurrent()[0] ?? null,
			readSelection: () => this.readSelection(),
			dragging: () => this.dragged,
			changed: () => {
				if (this.emails.length) this.render(this.bodyScroll());
			},
			show: (recordId) => this.showEmail(recordId),
			renderWhy: (parent) => {
				if (this.explanation) this.renderWhy(parent, this.explanation);
			},
			whyCount: () => (this.explanation?.sources ?? []).filter((x) => x.kind !== "draft" && x.outcome === "matched").length,
			focusTerms: (spec) => this.focusTerms(spec),
			hoverTerms: (spec) => {
				this.termHover = spec;
				this.applyTermFocus();
			},
		});
		this.bar = new SelectionBar(this.modalEl);
	}

	onOpen(): void {
		closeOnLock(this, this.plugin);
		this.modalEl.addClass("ett-modal", "ett-import-preview");
		// Undo and redo the builder's changes; a text box keeps its own undo.
		this.modalEl.addEventListener("keydown", (e) => {
			if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
			const t = e.target as HTMLElement | null;
			if (t?.closest("input, textarea, [contenteditable='true']")) return;
			const key = e.key.toLowerCase();
			const redo = (key === "z" && e.shiftKey) || key === "y";
			if (key !== "z" && key !== "y") return;
			e.preventDefault();
			if (redo) this.builder.redo();
			else this.builder.undo();
		});
		this.render();
	}

	/** Show one of the emails in this window. */
	private showEmail(recordId: string): void {
		const i = this.emails.findIndex((e) => e.record.id === recordId);
		if (i < 0 || i === this.at) return;
		this.at = i;
		this.focusKey = this.focusTermKey = null;
		this.render();
	}

	onClose(): void {
		if (this.focusTimer !== null) window.clearTimeout(this.focusTimer);
		this.bar.hide();
		this.contentEl.empty();
		this.emails = [];
	}

	private tasksOfCurrent(): TaskInfo[] {
		const { store } = this.plugin;
		const index = buildTaskIndex(store.tasks, store.records, store.taskSettings);
		return index.ofRecord.get(this.emails[this.at].record.id) ?? [];
	}

	private render(keepScroll = 0): void {
		const { contentEl } = this;
		this.bar.hide();
		contentEl.empty();
		const email = this.emails[this.at];
		if (!email) return;
		const { parsed } = email;
		const settings = this.plugin.settings;
		const { store } = this.plugin;
		const tasks = this.tasksOfCurrent();

		// The task being built is shown with the others, in its own colour, so you see what it picks up.
		const draftTask = this.builder.draftTask();
		const draftTag = this.builder.draftTag();
		const allTasks = draftTask ? [...store.tasks.filter((t) => t.id !== draftTask.id), draftTask] : store.tasks;
		const allTags = draftTag ? [...store.tags.filter((t) => t.id !== draftTag.id), draftTag] : store.tags;
		const explanation = explainEmail(parsedInput(parsed), { tags: allTags, categories: store.categories, tasks: allTasks, taskSettings: store.taskSettings, record: email.record, onTasks: tasks });
		const draftIds = new Set([draftTask?.id, draftTag?.id].filter((x): x is string => !!x));
		for (const src of explanation.sources) {
			if (!src.id || !draftIds.has(src.id) || (src.kind !== "task" && src.kind !== "template" && src.kind !== "tag")) continue;
			src.kind = "draft";
			src.key = `draft:${src.id}`;
		}
		// The task being built: its progress as the email says it now, in place of what was saved.
		const progress = this.builder.draftProgress();
		if (progress) {
			const src = progressSource(progress.task, email.record, parsedInput(parsed), store.taskSettings, "status:draft", `${progress.name}: status`, null, true);
			explanation.sources = explanation.sources.filter((x) => x.key !== `status:${progress.task.id}`);
			if (src) explanation.sources.push(src);
		}
		this.explanation = explanation;
		const write = settings.previewHighlights ? highlightWriter(explanation) : null;

		// Narrow (half a screen): the builder above the email. Wide: the email, with the builder beside it.
		const main = contentEl.createDiv({ cls: "ett-import-main" });
		const grid = main.createDiv({ cls: "ett-import-grid" });
		this.builder.render(grid.createDiv({ cls: "ett-import-side" }));
		// After the builder: the header's dots show which emails it takes.
		this.renderHead(!!parsed.html);
		const pane = grid.createDiv({ cls: "ett-import-pane" });
		this.renderOnEmail(pane, email, tasks);
		const body = pane.createDiv({ cls: "ett-import-body", attr: { tabindex: "0", "aria-label": "Email text", "data-field": "body" } });
		this.renderHeaders(body, email, write);
		const onText = write ? (to: HTMLElement, text: string, quoted: boolean) => write(to, text, "body", quoted) : undefined;
		if (parsed.html && !this.plainText) {
			const html = parsed.html.length > MAX_HTML ? parsed.html.slice(0, MAX_HTML) : parsed.html;
			if (settings.previewDark) {
				const theme = body.win.getComputedStyle(body);
				const dark = body.doc.body.hasClass("theme-dark");
				renderSafeHtml(body, html, {
					onText,
					exact: false,
					dark,
					themeBg: safeColor(theme.backgroundColor) ?? (dark ? "#262626" : "#f6f6f6"),
					themeFg: safeColor(theme.color) ?? (dark ? "#dadada" : "#222222"),
				});
			} else {
				// As sent: the email's own colours on a white page, like a mail client in light mode.
				renderSafeHtml(body.createDiv({ cls: "ett-email-paper" }), html, { onText, exact: true, dark: false, themeBg: "#ffffff", themeFg: "#000000" });
			}
		} else {
			const text = (parsed.body.length > MAX_SHOWN ? `${parsed.body.slice(0, MAX_SHOWN)}\n…` : parsed.body).trim();
			if (!text || !write) body.createDiv({ cls: "ett-email-plain", text: text || "(This email has no text.)" });
			else writePlain(body.createDiv({ cls: "ett-email-plain" }), text, quotedStart(text), write);
		}
		body.addEventListener("contextmenu", (e) => {
			const menu = this.selectionMenu();
			if (!menu) return;
			e.preventDefault();
			this.bar.hide();
			menu.showAtMouseEvent(e);
		});
		// Highlighting text shows the bar of places it can go.
		body.addEventListener("mousedown", () => this.bar.hide());
		body.addEventListener("mouseup", () => window.setTimeout(() => this.showBar(), 0));
		// A click on highlighted text (not a highlight of your own) opens what found it.
		body.addEventListener("click", (e) => this.openMark(e));
		body.addEventListener("keyup", (e) => {
			if (e.shiftKey || e.key === "Shift") this.showBar();
		});
		body.addEventListener("scroll", () => this.bar.hide());
		// Dragging highlighted text: remember where it came from, for the builder's sections.
		body.addEventListener("dragstart", (e) => {
			this.bar.hide();
			this.dragged = this.readSelection();
			if (!this.dragged || !e.dataTransfer) return;
			e.dataTransfer.setData("text/plain", this.dragged.text);
			e.dataTransfer.effectAllowed = "copy";
			this.modalEl.addClass("is-dragging-text");
		});
		body.addEventListener("dragend", () => {
			this.dragged = null;
			this.modalEl.removeClass("is-dragging-text");
		});
		markFieldCells(body, this.builder.fieldMarks());
		this.modalEl.toggleClass("is-picking", this.builder.isPicking());
		this.termHover = null;
		this.hoverMarks(body);
		this.applyTermFocus();
		if (keepScroll) body.scrollTop = keepScroll;
		this.applyFocus();
	}

	/**
	 * One line: which email of the batch (a dot each: filled when the task being built takes it),
	 * and icons for highlights, why it matched, and how it's shown.
	 */
	private renderHead(hasHtml: boolean): void {
		const head = this.titleEl;
		head.empty();
		head.addClass("ett-import-head");
		if (this.emails.length > 1) {
			const nav = head.createDiv({ cls: "ett-import-nav" });
			const go = (to: number) => {
				this.at = to;
				this.focusKey = this.focusTermKey = null;
				this.render();
			};
			const step = (label: string, icon: string, to: number) => {
				const b = nav.createEl("button", { cls: "clickable-icon", attr: { "aria-label": label } });
				setIcon(b, icon);
				b.disabled = to < 0 || to >= this.emails.length;
				b.addEventListener("click", () => go(to));
			};
			step("Newer email", "chevron-left", this.at - 1);
			const reach = this.builder.reach();
			const dots = nav.createDiv({ cls: "ett-import-dots" });
			this.emails.forEach((e, i) => {
				const taken = reach?.here.has(e.record.id);
				const cls = ["ett-import-dot", ...(i === this.at ? ["is-current"] : []), ...(reach ? [taken ? "is-taken" : "is-skipped"] : [])];
				const when = formatDateTime(new Date(e.record.date));
				const what = reach ? (taken ? " · the task being built takes it" : " · the task being built skips it") : "";
				const dot = dots.createEl("button", { cls, attr: { type: "button", "aria-label": `Email ${i + 1} of ${this.emails.length}, ${when}${what}` } });
				dot.title = `${e.parsed.subject || "(no subject)"}\n${when}${what}`;
				dot.addEventListener("click", () => go(i));
			});
			step("Older email", "chevron-right", this.at + 1);
		}

		const tools = head.createDiv({ cls: "ett-import-tools" });
		const settings = this.plugin.settings;
		const icon = (name: string, label: string, onClick: (b: HTMLElement) => void) => {
			const b = tools.createEl("button", { cls: "clickable-icon", attr: { type: "button", "aria-label": label } });
			setIcon(b, name);
			b.addEventListener("click", () => onClick(b));
			return b;
		};
		// Undo and redo the builder's changes (Ctrl+Z, Ctrl+Shift+Z).
		const history = (name: string, label: string | null, verb: string, keys: string, run: () => void) => {
			const b = icon(name, label ? `${verb}: ${label} (${keys})` : `Nothing to ${verb.toLowerCase()}`, () => {
				if (label) run();
			});
			b.toggleClass("is-disabled", !label);
			b.setAttr("aria-disabled", String(!label));
		};
		history("undo-2", this.builder.undoLabel, "Undo", "Ctrl+Z", () => this.builder.undo());
		history("redo-2", this.builder.redoLabel, "Redo", "Ctrl+Shift+Z", () => this.builder.redo());
		const hl = icon(settings.previewHighlights ? "highlighter" : "eye-off", settings.previewHighlights ? "Hide highlights" : "Show highlights: the words filters, task IDs and status phrases picked up", () => {
			settings.previewHighlights = !settings.previewHighlights;
			void this.plugin.saveSettings();
			this.render(this.bodyScroll());
		});
		hl.toggleClass("is-active", settings.previewHighlights);

		icon("more-horizontal", "More", (b) => {
			const menu = new Menu();
			this.builder.addMenuItems(menu);
			menu.addSeparator();
			const formatted = hasHtml && !this.plainText;
			if (hasHtml) {
				menu.addItem((i) =>
					i
						.setTitle(formatted ? "Show plain text" : "Show formatted")
						.setIcon(formatted ? "file-text" : "layout")
						.onClick(() => {
							this.plainText = !this.plainText;
							this.render();
						}),
				);
			}
			if (formatted) {
				menu.addItem((i) =>
					i
						.setTitle(settings.previewDark ? "Show as sent" : "Adapt colours to dark theme")
						.setIcon(settings.previewDark ? "sun" : "moon")
						.onClick(() => {
							settings.previewDark = !settings.previewDark;
							void this.plugin.saveSettings();
							this.render(this.bodyScroll());
						}),
				);
			}
			menu.addSeparator();
			menu.addItem((i) =>
				i
					.setTitle("Show emails after each import")
					.setChecked(settings.previewOnImport)
					.onClick(() => {
						settings.previewOnImport = !settings.previewOnImport;
						void this.plugin.saveSettings();
					}),
			);
			const r = b.getBoundingClientRect();
			menu.showAtPosition({ x: r.left, y: r.bottom + 4 }, b.doc);
		});
	}

	/** The bar next to the highlight: Find, Task ID, Open or Done, and the rest of the menu. */
	private showBar(): void {
		const picked = this.readSelection();
		const sel = this.contentEl.win.getSelection();
		if (!picked || !sel?.rangeCount) {
			this.bar.hide();
			return;
		}
		const term = cleanSelection(picked.text);
		if (!term) {
			this.bar.hide();
			return;
		}
		if (this.builder.consumePick(picked)) {
			this.bar.hide();
			sel.removeAllRanges();
			return;
		}
		const actions: BarAction[] = [];
		if (picked.field !== "date") {
			const where = picked.field === "to" ? "To / Cc" : picked.field === "any" ? "anywhere" : picked.field;
			actions.push({ label: "Filter", icon: "filter", title: `Add to the filter (${where})`, run: () => this.builder.take(picked, "find") });
		}
		if (/\p{N}/u.test(term)) actions.push({ label: "ID", icon: "hash", title: "Pick the task ID from this", run: () => this.builder.take(picked, "id") });
		if (selectionKind(term).kind === "text" && picked.field !== "date") {
			const open: BarAction = { label: "Open", icon: "circle-dot", title: "The task is open when an email says this", run: () => this.builder.takeProgress(picked, "open") };
			const done: BarAction = { label: "Done", icon: "check-circle", title: "The task is done when an email says this", run: () => this.builder.takeProgress(picked, "done") };
			if (/resolv|closed|complete|\bdone\b|fixed/i.test(term)) actions.push(done, open);
			else actions.push(open, done);
		}
		actions.push({
			label: "",
			icon: "more-horizontal",
			title: "More: tags, waiting, milestones, track now",
			run: (b) => {
				const r = b.getBoundingClientRect();
				this.selectionMenu()?.showAtPosition({ x: r.left, y: r.bottom + 4 }, b.doc);
			},
		});
		this.bar.show(sel.getRangeAt(0).getBoundingClientRect(), actions);
	}

	/** Subject, sender, recipients and date, as highlightable text above the email. Never stored. */
	private renderHeaders(parent: HTMLElement, email: ImportedEmail, write: TextWriter | null): void {
		const { parsed } = email;
		const box = parent.createDiv({ cls: "ett-email-headers" });
		const row = (label: string, value: string, picked: PickedField, cls?: string, field?: MatchField) => {
			if (!value) return;
			box.createSpan({ cls: "ett-email-header-label", text: label });
			// data-field: a highlight here becomes a condition on this part of the email.
			const el = box.createSpan({ cls: ["ett-email-header-value", ...(cls ? [cls] : [])], attr: { "data-field": picked } });
			if (write && field) write(el, value, field, false);
			else el.setText(value);
		};
		row("Subject", parsed.subject.trim() || "(no subject)", "subject", "is-subject", parsed.subject.trim() ? "subject" : undefined);
		const from = parsed.fromName && parsed.fromName.toLowerCase() !== parsed.fromAddress ? `${parsed.fromName} <${parsed.fromAddress}>` : parsed.fromAddress;
		row("From", from || "(unknown sender)", "from", undefined, from ? "from" : undefined);
		row("To", (parsed.to ?? []).join("; "), "to");
		row("Cc", (parsed.cc ?? []).join("; "), "to");
		row("Date", new Date(email.record.date).toLocaleString(), "date");
	}

	/**
	 * What picked up which words: one row per tag, task, template, the task IDs and each task's
	 * status phrases, with its words as chips. A chip scrolls to the word and makes that row's
	 * marks stand out; a name opens its editor. The task being built isn't listed: the builder shows it.
	 */
	private renderWhy(parent: HTMLElement, ex: Explanation): void {
		const box = parent.createDiv({ cls: "ett-why" });
		const sources = ex.sources.filter((s) => s.kind !== "draft");
		const matched = sources.filter((s) => s.outcome === "matched").length;
		box.createDiv({ cls: "ett-pop-heading", text: sources.length ? `This email matched: ${matched} of ${sources.length} applied` : "Nothing else in this email matched a filter, task ID or status phrase" });
		for (const src of sources) {
			const row = box.createDiv({ cls: `ett-why-row is-${src.outcome}`, attr: { "data-src": src.key } });
			const swatch = row.createSpan({ cls: `ett-why-swatch ett-hit-${src.kind}` });
			if (src.color) swatch.setCssProps({ "--ett-hit-color": src.color });
			setIcon(row.createSpan({ cls: "ett-why-icon" }), KIND_ICON[src.kind]);
			if (src.id) {
				const name = row.createEl("button", { cls: "ett-link-btn ett-why-name", text: src.name, attr: { type: "button", "aria-label": `Edit ${src.name}` } });
				name.addEventListener("click", () => this.openSource(src));
			} else row.createSpan({ cls: "ett-why-name", text: src.name });
			row.createSpan({ cls: "ett-why-note", text: src.note });
			if (!src.terms.length) continue;
			const chips = row.createDiv({ cls: "ett-why-terms" });
			for (const term of src.terms) {
				const cls = ["ett-why-chip", `ett-role-${term.role}`];
				const ignored = countsOnlyFresh(term) && term.counted === false;
				if (ignored) cls.push("is-not-counted");
				if (term.decided) cls.push("is-decided");
				const chip = chips.createEl("button", { cls, attr: { type: "button" } });
				chip.createSpan({ text: term.term });
				chip.createSpan({ cls: "ett-why-where", text: term.found.map((f) => FIELD_TEXT[f]).join(", ") });
				chip.title = ignored ? "Only in the quoted reply, so it doesn't count. Click to find it." : "Click to find it in the email";
				chip.addEventListener("click", () => this.focusTerm(src.key, termKey(src, term)));
			}
		}
	}

	/** Make one source's marks stand out and scroll to the word; clicking the same source again clears it. */
	private focusTerm(srcKey: string, key: string): void {
		if (this.focusKey === srcKey && this.focusTermKey === key) {
			this.focusKey = this.focusTermKey = null;
			this.applyFocus();
			return;
		}
		this.focusKey = srcKey;
		this.focusTermKey = key;
		this.applyFocus();
		const marks = Array.from(this.contentEl.querySelectorAll<HTMLElement>(".ett-import-body mark.ett-hit"));
		const mark = marks.find((m) => (m.dataset.terms ?? "").split("\n").includes(key));
		this.builder.closePopover();
		if (mark) mark.scrollIntoView({ block: "center" });
		else new Notice("That word isn't marked here: formatting may split it. Plain text shows it.");
	}

	/**
	 * A click on a condition, ID or progress chip: its marks (and table cells) flash while the rest
	 * fade for a moment, and the email scrolls to the first. Every mark stays highlighted otherwise.
	 */
	private focusTerms(spec: FocusSpec): void {
		if (this.focusTimer !== null) window.clearTimeout(this.focusTimer);
		this.termFocus = spec;
		const first = this.applyTermFocus(true);
		if (first) first.scrollIntoView({ block: "center", behavior: "smooth" });
		else new Notice(this.plugin.settings.previewHighlights ? "It isn't in this email." : "Turn highlights on to see where it is.");
		this.focusTimer = window.setTimeout(() => {
			this.termFocus = null;
			this.focusTimer = null;
			this.applyTermFocus();
		}, 1600);
	}

	/** The marks being pointed at (or clicked) stand out and the rest fade; nothing fades otherwise. Returns the first. */
	private applyTermFocus(flash = false): HTMLElement | null {
		const body = this.contentEl.querySelector<HTMLElement>(".ett-import-body");
		if (!body) return null;
		body.querySelectorAll<HTMLElement>(".is-focus-term").forEach((el) => el.removeClass("is-focus-term", "is-flash"));
		const f = this.termHover ?? this.termFocus;
		const keys = f?.keys ?? [];
		const suffixes = f?.suffixes ?? [];
		const fieldKeys = f?.fieldKeys ?? [];
		const srcs = f?.srcs ?? [];
		const hit = (k: string) => keys.includes(k) || suffixes.some((x) => k.endsWith(x));
		const ofSource = (m: HTMLElement) => srcs.length > 0 && (m.dataset.srcs ?? "").split("\n").some((x) => srcs.includes(x));
		const targets = !f
			? []
			: [
					...Array.from(body.querySelectorAll<HTMLElement>("mark.ett-hit")).filter((m) => ofSource(m) || (m.dataset.terms ?? "").split("\n").some(hit)),
					...(fieldKeys.length ? Array.from(body.querySelectorAll<HTMLElement>(".ett-field-hit")).filter((el) => fieldKeys.includes(el.dataset.fieldKey ?? "")) : []),
				];
		for (const t of targets) {
			t.addClass("is-focus-term");
			if (flash) t.addClass("is-flash");
		}
		body.toggleClass("has-term-focus", targets.length > 0);
		return targets[0] ?? null;
	}

	/**
	 * One line above the email: what the builder does with it, then the tags and tasks it's on.
	 * Pointing at one makes its words stand out; clicking opens it in the builder. "+" tags it by hand.
	 */
	private renderOnEmail(pane: HTMLElement, email: ImportedEmail, tasks: TaskInfo[]): void {
		const { store } = this.plugin;
		const record = email.record;
		const strip = pane.createDiv({ cls: "ett-onemail" });
		const verdict = this.builder.verdict(email);
		if (verdict) {
			const v = strip.createSpan({ cls: ["ett-onemail-verdict", verdict.taken ? "is-taken" : "is-skipped"], attr: { title: verdict.text } });
			setIcon(v.createSpan({ cls: "ett-import-verdict-icon" }), verdict.taken ? "check" : "x");
			v.createSpan({ text: verdict.text });
		}
		const link = (el: HTMLElement, srcs: string[], open: () => void) => {
			el.addEventListener("mouseenter", () => {
				this.termHover = { srcs };
				this.applyTermFocus();
			});
			el.addEventListener("mouseleave", () => {
				this.termHover = null;
				this.applyTermFocus();
			});
			el.addEventListener("click", open);
		};

		const tagsLine = strip.createSpan({ cls: "ett-onemail-group" });
		tagsLine.createSpan({ cls: "ett-onemail-label", text: "Tags" });
		const tags = byName(store.tags.filter((t) => record.tags.includes(t.id)));
		if (!tags.length) tagsLine.createSpan({ cls: "ett-muted", text: "none" });
		for (const t of tags) {
			const hand = handTag(record, t.id) === "added";
			const chip = tagsLine.createEl("button", {
				cls: ["ett-onemail-chip", "is-tag", ...(hand ? ["is-hand"] : [])],
				attr: { type: "button", title: hand ? `Put on by hand. Click to open the tag “${t.name}”; right-click to take it off.` : `Click to open the tag “${t.name}”` },
			});
			const color = categoryColor(store.categories, t.id);
			if (color) chip.setCssProps({ "--ett-chip-color": color });
			setIcon(chip.createSpan({ cls: "ett-onemail-icon" }), hand ? "hand" : "tag");
			chip.createSpan({ text: t.name });
			link(chip, [`tag:${t.id}`, `draft:${t.id}`], () => this.builder.edit("tag", t.id));
			chip.addEventListener("contextmenu", (e) => {
				e.preventDefault();
				const menu = new Menu();
				menu.addItem((i) => i.setTitle(`Open “${t.name}”`).setIcon("pencil").onClick(() => this.builder.edit("tag", t.id)));
				menu.addItem((i) => i.setTitle("Take this tag off this email").setIcon("x").onClick(() => void this.setHandTag(t.id, false)));
				menu.showAtMouseEvent(e);
			});
		}
		const add = tagsLine.createEl("button", { cls: "ett-onemail-add clickable-icon", attr: { type: "button", "aria-label": "Tag this email by hand" } });
		setIcon(add, "plus");
		add.addEventListener("click", (e) => this.handTagMenu().showAtMouseEvent(e));

		if (tasks.length) {
			const tasksLine = strip.createSpan({ cls: "ett-onemail-group" });
			tasksLine.createSpan({ cls: "ett-onemail-label", text: tasks.length === 1 ? "Task" : "Tasks" });
			for (const info of tasks) {
				const name = info.parent ? `${info.parent.title || "Untitled"} › ${idTitle(info.task, info.parent)}` : info.title;
				const chip = tasksLine.createEl("button", { cls: ["ett-onemail-chip", "is-task"], attr: { type: "button", title: `Click to open the task “${info.parent?.title || info.title}”` } });
				setIcon(chip.createSpan({ cls: "ett-onemail-icon" }), TASK_ICON);
				chip.createSpan({ cls: "ett-onemail-name", text: name });
				chip.createSpan({ cls: `ett-onemail-status is-${info.state.status}`, text: STATUS_LABEL[info.state.status] });
				const srcs = [`task:${info.id}`, `status:${info.id}`, ...(info.parent ? [`template:${info.parent.id}`, `draft:${info.parent.id}`] : [`draft:${info.id}`])];
				link(chip, srcs, () => this.builder.edit("task", info.id));
			}
		}
	}

	/** Every tag, ticked when the email has it: ticking one puts it on by hand, unticking takes it off. */
	private handTagMenu(): Menu {
		const record = this.emails[this.at].record;
		const menu = new Menu();
		menu.addItem((i) => i.setTitle("Tag this email by hand").setIsLabel(true));
		for (const t of byName(this.plugin.store.tags)) {
			const on = record.tags.includes(t.id);
			const hand = handTag(record, t.id);
			const title = hand === "added" ? `${t.name} (by hand)` : hand === "removed" ? `${t.name} (taken off by hand)` : t.name;
			menu.addItem((i) => i.setTitle(title).setChecked(on).onClick(() => void this.setHandTag(t.id, !on)));
		}
		menu.addSeparator();
		// A name is all a tag put on by hand needs; the builder is for one with conditions.
		menu.addItem((i) =>
			i
				.setTitle("New tag…")
				.setIcon("plus")
				.onClick(() =>
					new NamePromptModal(this.app, "New tag for this email", "", "Create and tag", (name) => void this.newHandTag(name)).open(),
				),
		);
		menu.addItem((i) => i.setTitle("New tag with conditions…").setIcon("filter").onClick(() => this.builder.edit("tag", null)));
		return menu;
	}

	/** Make a tag with no conditions (or find the one with this name) and put it on this email by hand. */
	private async newHandTag(name: string): Promise<void> {
		const { plugin } = this;
		if (!name.trim() || !(await plugin.ensureUnlocked())) return;
		const existed = plugin.tags.some((t) => t.name.toLowerCase() === name.trim().toLowerCase());
		const id = await plugin.findOrCreateTag(name);
		await this.setHandTag(id, true);
		new Notice(`${existed ? "Put" : "Created"} “${name.trim()}”${existed ? "" : " and put it"} on this email by hand.`);
	}

	private async setHandTag(tagId: string, on: boolean): Promise<void> {
		const { plugin } = this;
		if (!(await plugin.ensureUnlocked())) return;
		await plugin.setHandTag(this.emails[this.at].record, tagId, on);
		this.render(this.bodyScroll());
	}

	/**
	 * A click on highlighted text opens what found it in the builder: the tag, or the task (a per-ID
	 * task for its ID). Several: a menu. Not while text is being highlighted or picked.
	 */
	private openMark(e: MouseEvent): void {
		if (this.builder.isPicking()) return;
		const sel = this.contentEl.win.getSelection();
		if (sel && !sel.isCollapsed && sel.toString().trim()) return;
		const mark = (e.target as HTMLElement | null)?.closest<HTMLElement>("mark.ett-hit");
		if (!mark || (e.target as HTMLElement).closest("a")) return;
		const { store } = this.plugin;
		const here = this.tasksOfCurrent();
		const byKey = new Map((this.explanation?.sources ?? []).map((s) => [s.key, s]));
		const seen = new Set<string>();
		const targets: { kind: "tag" | "task"; id: string; name: string; matched: boolean }[] = [];
		const push = (kind: "tag" | "task", id: string, matched: boolean) => {
			let target = id;
			if (kind === "task") target = store.tasks.find((t) => t.id === id)?.parentId ?? id;
			const k = `${kind}:${target}`;
			if (seen.has(k)) return;
			const name = kind === "tag" ? store.tags.find((t) => t.id === target)?.name : store.tasks.find((t) => t.id === target)?.title;
			if (name === undefined) return;
			seen.add(k);
			targets.push({ kind, id: target, name: name || "Untitled", matched });
		};
		for (const key of (mark.dataset.srcs ?? "").split("\n").filter(Boolean)) {
			const src = byKey.get(key);
			const matched = src?.outcome === "matched";
			if (src?.kind === "tag" && src.id) push("tag", src.id, matched);
			else if ((src?.kind === "task" || src?.kind === "template" || src?.kind === "status") && src.id) push("task", src.id, matched);
			else if (src?.kind === "id") for (const info of here) push("task", info.parent?.id ?? info.id, true);
		}
		if (!targets.length) return;
		e.preventDefault();
		if (targets.length === 1) {
			this.builder.edit(targets[0].kind, targets[0].id);
			return;
		}
		const menu = new Menu();
		menu.addItem((i) => i.setTitle("Open in the builder").setIsLabel(true));
		for (const t of targets.sort((a, b) => Number(b.matched) - Number(a.matched))) {
			menu.addItem((i) =>
				i
					.setTitle(`${t.kind === "tag" ? "Tag" : "Task"} “${t.name}”${t.matched ? "" : " (not matched)"}`)
					.setIcon(t.kind === "tag" ? "tag" : TASK_ICON)
					.onClick(() => this.builder.edit(t.kind, t.id)),
			);
		}
		menu.showAtMouseEvent(e);
	}

	/** Pointing at a highlight in the email makes it (and everything found by the same words) stand out. */
	private hoverMarks(body: HTMLElement): void {
		body.addEventListener("mouseover", (e) => {
			const el = (e.target as HTMLElement | null)?.closest<HTMLElement>("mark.ett-hit, .ett-field-hit");
			const next: FocusSpec | null = !el ? null : el.matches("mark") ? { keys: (el.dataset.terms ?? "").split("\n").filter(Boolean) } : { fieldKeys: [el.dataset.fieldKey ?? ""] };
			if (JSON.stringify(next) === JSON.stringify(this.termHover)) return;
			this.termHover = next;
			this.applyTermFocus();
		});
		body.addEventListener("mouseleave", () => {
			this.termHover = null;
			this.applyTermFocus();
		});
	}

	private applyFocus(): void {
		const key = this.focusKey;
		this.contentEl.querySelector(".ett-import-body")?.toggleClass("has-focus", !!key);
		this.contentEl.querySelectorAll<HTMLElement>("mark.ett-hit").forEach((m) => m.toggleClass("is-focus", !!key && (m.dataset.srcs ?? "").split("\n").includes(key)));
	}

	/** The editor for a tag, task or template from the panel; on save the emails here are checked again in full. */
	private openSource(src: ExplainSource): void {
		const scroll = this.bodyScroll();
		const after = async () => {
			await this.plugin.retagImported(this.emails);
			if (this.emails.length) this.render(scroll);
		};
		if (src.kind === "tag") {
			const tag = this.plugin.tags.find((t) => t.id === src.id);
			if (tag) new TagModal(this.plugin, { tag, afterSave: after }).open();
			return;
		}
		const task = this.plugin.store.tasks.find((t) => t.id === src.id);
		if (task) new TaskModal(this.plugin, task, { onSaved: () => void after() }).open();
	}

	private bodyScroll(): number {
		return this.contentEl.querySelector<HTMLElement>(".ett-import-body")?.scrollTop ?? 0;
	}

	/**
	 * The highlighted email text and the part of the email it's in: a header (Subject, From,
	 * To / Cc, Date) or the body. A highlight across parts counts as "anywhere". One running from
	 * a table cell into the next cell of its row is a label and its value.
	 */
	private readSelection(): Picked | null {
		const body = this.contentEl.querySelector<HTMLElement>(".ett-import-body");
		const sel = body?.win.getSelection();
		if (!body || !sel || sel.isCollapsed || !sel.rangeCount) return null;
		const range = sel.getRangeAt(0);
		if (!body.contains(range.commonAncestorContainer)) return null;
		const el = (n: Node) => (n.nodeType === Node.ELEMENT_NODE ? (n as Element) : n.parentElement);
		const fieldOf = (n: Node) => (el(n)?.closest<HTMLElement>("[data-field]")?.dataset.field ?? "body") as PickedField;
		const start = fieldOf(range.startContainer);
		const end = fieldOf(range.endContainer);
		const picked: Picked = { text: sel.toString(), field: start === end ? start : "any" };
		if (picked.field === "body") {
			const a = el(range.startContainer)?.closest("td, th");
			const b = el(range.endContainer)?.closest("td, th");
			if (a && b && a !== b && a.parentElement === b.parentElement && body.contains(a)) {
				picked.cells = { label: a.textContent ?? "", value: b.textContent ?? "" };
			}
		}
		return picked;
	}

	private selectionMenu(): Menu | null {
		const picked = this.readSelection();
		const raw = picked?.text ?? null;
		const menu = new Menu();
		if (raw === null) {
			menu.addItem((i) => i.setTitle("Highlight some of the email's text first").setDisabled(true));
			return menu;
		}
		const term = cleanSelection(raw);
		if (!term) {
			menu.addItem((i) => i.setTitle(`Highlight up to ${MAX_SELECTION} characters to track`).setDisabled(true));
			return menu;
		}
		const { kind, value } = selectionKind(term);
		const short = value.length > 40 ? `${value.slice(0, 40)}…` : value;
		const domain = kind === "address" ? domainOf(value) : value;
		const target = this.tasksOfCurrent()[0];

		// Into the builder: the condition keeps the part of the email it came from.
		const from = picked!;
		const where = from.field === "date" ? null : from.field === "to" ? "To / Cc" : from.field === "any" ? "anywhere" : from.field;
		if (where) {
			menu.addItem((i) =>
				i
					.setTitle(`Add to Find emails (${where})`)
					.setIcon("filter")
					.onClick(() => this.builder.take(from, "find")),
			);
		}
		if (/\p{N}/u.test(term)) {
			menu.addItem((i) =>
				i
					.setTitle("Pick the task ID from this…")
					.setIcon("hash")
					.onClick(() => this.builder.take(from, "id")),
			);
		}
		menu.addSeparator();

		// Tasks, straight away
		menu.addItem((i) =>
			i
				.setTitle(kind === "text" ? `Track as new task now: “${short}”` : `Track emails from ${kind === "domain" ? "@" : ""}${short} as a task now`)
				.setIcon("list-plus")
				.onClick(() => void this.track(value, kind)),
		);
		if (target && kind === "text") {
			menu.addItem((i) =>
				i
					.setTitle(`Add to “${target.title}”'s filter`)
					.setIcon("list-checks")
					.onClick(() => void this.addToFilter(target, value)),
			);
		}

		// Tags
		menu.addSeparator();
		// Tags, in the builder: the condition keeps the part of the email it came from.
		if (from.field !== "date") {
			menu.addItem((i) => i.setTitle(`Tag emails with “${short}”`).setIcon("tag").onClick(() => this.builder.takeTag(from, null)));
			const mine = this.plugin.store.tags.filter((t) => this.emails[this.at].record.tags.includes(t.id)).slice(0, 3);
			for (const t of mine) menu.addItem((i) => i.setTitle(`Add to the tag “${t.name}” (as another set)`).setIcon("tag").onClick(() => this.builder.takeTag(from, t.id)));
		}
		if (kind === "domain" || kind === "address") menu.addItem((i) => i.setTitle(`Tag emails from @${domain}…`).setIcon("tag").onClick(() => this.openTag("domains", domain)));

		if (kind === "text") {
			// Into the builder's Progress: a "Status | Resolved" row becomes a field, anything else a phrase.
			menu.addSeparator();
			menu.addItem((i) => i.setTitle("Task progress, in the builder").setIsLabel(true));
			for (const a of PROGRESS_ACTIONS) {
				menu.addItem((i) =>
					i
						.setTitle(a.title)
						.setIcon(a.icon)
						.onClick(() => this.builder.takeProgress(from, a.kind)),
				);
			}
		}
		return menu;
	}

	/** The tag editor, with this filter filled in; emails in this window are tagged from their full text on save. */
	private openTag(key: ListKey, value: string): void {
		const scroll = this.bodyScroll();
		new TagModal(this.plugin, {
			fromRecord: this.emails[this.at].record,
			prefill: { key, value },
			afterSave: async () => {
				await this.plugin.retagImported(this.emails);
				if (this.emails.length) this.render(scroll);
			},
		}).open();
	}

	private async addToFilter(target: TaskInfo, value: string): Promise<void> {
		const scroll = this.bodyScroll();
		const added = await this.plugin.addToTaskFilter(target.id, value, this.emails);
		if (added === null) return;
		new Notice(added ? `“${target.title}” now also tracks emails mentioning “${value}”.` : `“${target.title}” already tracks “${value}”.`);
		this.render(scroll);
	}

	private async track(term: string, kind: SelectionKind): Promise<void> {
		const scroll = this.bodyScroll();
		const res = await this.plugin.trackText(term, this.emails[this.at], this.emails, kind);
		if (!res) return;
		new Notice(res.existed ? `Already tracked by “${res.task.title}”.` : `Started task “${res.task.title}”.`);
		this.render(scroll);
	}

}

const MARK_TITLE: Record<FieldMark["role"], string> = {
	cond: "The task being built only takes emails with this label and value",
	open: "The task being built opens when an email has this label and value",
	waiting: "The task being built is waiting when an email has this label and value",
	done: "The task being built is done when an email has this label and value",
};

/**
 * Outline the table cells the task being built looks for, coloured by what they do: the
 * highlights can't mark them, as the label and value are in separate cells.
 */
function markFieldCells(body: HTMLElement, marks: FieldMark[]): void {
	if (!marks.length) return;
	for (const row of Array.from(body.querySelectorAll("tr"))) {
		const cells = Array.from(row.children).filter((c): c is HTMLElement => c.tagName === "TD" || c.tagName === "TH");
		for (let i = 0; i + 1 < cells.length; i++) {
			const label = normFieldLabel(cells[i].textContent ?? "");
			const value = normFieldValue(cells[i + 1].textContent ?? "");
			const mark = marks.find((m) => normFieldLabel(m.label) === label && normFieldValue(m.value) === value);
			if (!mark) continue;
			cells[i].addClass("ett-field-hit", "is-label", `is-${mark.role}`);
			cells[i].dataset.fieldKey = cells[i + 1].dataset.fieldKey = `${label}=${value}`;
			cells[i + 1].addClass("ett-field-hit", "is-value", `is-${mark.role}`);
			cells[i].title = cells[i + 1].title = MARK_TITLE[mark.role];
		}
	}
}
