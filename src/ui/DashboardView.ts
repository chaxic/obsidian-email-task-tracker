import { ItemView, Menu, Notice, SearchComponent, ToggleComponent, setIcon, type WorkspaceLeaf } from "obsidian";
import type EmailTrackerPlugin from "../main";
import type { Category, ChartPreset, DateGranularity, EmailRecord, PanelConfig, PanelType, Tag, TaskStatus } from "../types";
import {
	ALL_KEY,
	UNTAGGED_KEY,
	byName,
	catKey,
	categoriesOfTag,
	inCategory,
	inSelectionKey,
	keyExists,
	keyLabel,
	parseKey,
	tagIdsOfKey,
	tagKey,
	tagsOfCategory,
} from "../classify/engine";
import { buildTaskIndex, newTask, type TaskIndex, type TaskInfo, type TemplateInfo } from "../classify/tasks";
import { bucketRange, daysBetween, formatDateTime, formatDuration, localIsoDate, median } from "../store/stats";
import { NO_TAG, realTasks, resolveMs, tagStats } from "../store/issues";
import { CategoryModal } from "./CategoryModal";
import { TagModal } from "./TagModal";
import { ConfirmModal } from "./ConfirmModal";
import { TaskModal } from "./TaskModal";
import { NamePromptModal } from "./NamePromptModal";
import { renderTaskDetail, statusPill } from "./TaskDetail";
import { PANEL_TYPES, openPanelMenu, panelHint, panelTitle, type PanelContext } from "./panels";
import { openCategoryMenu, openTagMenu } from "./tagActions";
import { STATUS_LABEL, TASK_ICON, categoryIcon, tagChoices } from "./icons";
import { idTitle } from "../classify/templates";
import { POP_ANCHOR, Popover } from "./Popover";
import { renderEmailRow, rowMenu, shortDate, tagPills, whenCell, type EmailContext, eyeButton, type EyeState } from "./emailRow";

export const VIEW_TYPE = "email-task-tracker-dashboard";

const PAGE = 100;
const TASK_PAGE = 50;
/** Show a search box in the tag picker once there are more tags than this. */
const FILTER_FROM = 12;
/** Open charts take at most this share of the pane's height; past that they scroll. */
const CHARTS_SHARE = 0.35;
/** Charts drawn over time, which the "Group by" choice applies to. */
const TIME_PANELS: PanelType[] = ["activity", "matrix", "taskTrend"];
const GROUPINGS: [ChartPreset["granularity"], string][] = [
	["auto", "Automatic"],
	["day", "By day"],
	["week", "By week"],
	["month", "By month"],
];

type RangePreset = "30" | "90" | "365" | "all";
type StatusFilter = "any" | TaskStatus | "active";
type Tab = "emails" | "tasks";
type PopKind = "scope" | "filter";
type EmailSort = "newest" | "oldest" | "subject" | "sender";
type TaskSort = "active" | "recent" | "created" | "due" | "emails" | "name";

const DEFAULT_RANGE: RangePreset = "90";
const RANGES: [RangePreset, string][] = [
	["30", "Last 30 days"],
	["90", "Last 90 days"],
	["365", "Last 12 months"],
	["all", "All time"],
];
const STATUSES: [StatusFilter, string][] = [
	["any", "Any status"],
	["active", "Open or waiting"],
	["open", "Open"],
	["waiting", "Waiting"],
	["done", "Done"],
];
/** The first of each is the default. */
const EMAIL_SORTS: [EmailSort, string][] = [
	["newest", "Newest first"],
	["oldest", "Oldest first"],
	["subject", "Subject"],
	["sender", "Sender"],
];
const TASK_SORTS: [TaskSort, string][] = [
	["active", "Open first"],
	["recent", "Latest activity"],
	["created", "Recently created"],
	["due", "Due date"],
	["emails", "Most emails"],
	["name", "Name"],
];
export class DashboardView extends ItemView {
	/** What the page shows, chosen from the title's dropdown: ALL_KEY, UNTAGGED_KEY or "cat:<id>". */
	private selected = ALL_KEY;
	/** Only emails with any of these tags; none ticked = everything in the selection. With a category, only its tags count. */
	private tagFilter: string[] = [];
	/** Only the ticked tags count: others fade on rows and stay out of the task charts. */
	private isolate = false;
	private tab: Tab = "emails";
	private popover: Popover | null = null;
	private popKind: PopKind | null = null;
	/** The task whose detail is expanded under its row (TaskInfo.id). */
	private selectedTask: string | null = null;
	private status: StatusFilter = "any";
	private range: RangePreset = DEFAULT_RANGE;
	private emailSort: EmailSort = EMAIL_SORTS[0][0];
	private taskSort: TaskSort = TASK_SORTS[0][0];
	private search = "";
	/** Narrows the tag picker to names that match. */
	private tagQuery = "";
	private limit = PAGE;
	private taskLimit = TASK_PAGE;
	private panelsEl: HTMLElement | null = null;
	/** Every task, worked out once per render. */
	private index: TaskIndex = { tasks: [], templates: [], byId: new Map(), ofRecord: new Map() };
	/** Templates whose tasks are folded away in the task list. */
	private foldedTemplates = new Set<string>();
	/** Lower-case tag names and their categories' names, per tag id, for search. */
	private searchNames = new Map<string, string[]>();
	private unsubscribe: (() => void) | null = null;
	/** Where each tab's list was scrolled to, and the tab last drawn. */
	private scroll: Record<Tab, number> = { emails: 0, tasks: 0 };
	private renderedTab: Tab | null = null;
	private chartsScroll = 0;

	constructor(
		leaf: WorkspaceLeaf,
		private plugin: EmailTrackerPlugin,
	) {
		super(leaf);
	}

	getViewType(): string {
		return VIEW_TYPE;
	}

	getDisplayText(): string {
		return "Email tracker";
	}

	getIcon(): string {
		return "mail";
	}

	async onOpen(): Promise<void> {
		this.unsubscribe = this.plugin.store.onChange(() => this.render());
		this.setUpDropOverlay();
		this.render();
	}

	/**
	 * Email files can be dropped anywhere on the pane: while one is dragged over it, an overlay says
	 * so. The top half imports and shows the emails (to build filters from them), the bottom half
	 * only imports. The plugin's window-level handler does the import, asking dropModeAt which half
	 * it was. Drop and dragleave aren't reliable here (the import handler stops the drop), so the
	 * overlay goes when dragover stops firing.
	 */
	private setUpDropOverlay(): void {
		const overlay = this.containerEl.createDiv({ cls: "ett-drop-overlay" });
		const half = (cls: string, icon: string, title: string, desc: string) => {
			const el = overlay.createDiv({ cls: `ett-drop-half ${cls}` });
			setIcon(el.createDiv({ cls: "ett-drop-icon" }), icon);
			el.createDiv({ cls: "ett-drop-title", text: title });
			el.createDiv({ cls: "ett-muted", text: desc });
			return el;
		};
		const preview = half("ett-drop-preview", "text-search", "Import and preview", "Highlight IDs, phrases or senders to build filters.");
		const plain = half("ett-drop-plain", "mail-plus", "Import only", "Only a reference is saved, never the email itself.");
		let timer: number | null = null;
		this.registerDomEvent(this.contentEl, "dragover", (e) => {
			const types = e.dataTransfer?.types ?? [];
			if (this.plugin.store.locked || (types.length && !types.includes("Files"))) return;
			e.preventDefault();
			const mode = this.dropModeAt(e);
			preview.toggleClass("is-active", mode === "preview");
			plain.toggleClass("is-active", mode === "plain");
			this.containerEl.addClass("ett-is-dropping");
			if (timer !== null) window.clearTimeout(timer);
			timer = window.setTimeout(() => this.containerEl.removeClass("ett-is-dropping"), 200);
		});
	}

	/** For a drag or drop over this pane: "preview" in its top half, "plain" in the bottom. Null if elsewhere. */
	dropModeAt(evt: DragEvent): "preview" | "plain" | null {
		const target = evt.target;
		if (!target || !this.containerEl.contains(target as Node)) return null;
		const rect = this.containerEl.getBoundingClientRect();
		return evt.clientY < rect.top + rect.height / 2 ? "preview" : "plain";
	}

	async onClose(): Promise<void> {
		this.unsubscribe?.();
		this.popover?.close();
	}

	onResize(): void {
		if (this.plugin.store.locked) return;
		this.sizeCharts();
		if (this.panelsEl) this.renderPanels(this.panelsEl, this.chartRecords());
		this.popover?.close();
	}

	private get tags(): Tag[] {
		return this.plugin.tags;
	}

	private get categories(): Category[] {
		return this.plugin.categories;
	}

	// ── Filtering ───────────────────────────────────────────────────────────

	private rangeStart(): Date | null {
		if (this.range === "all") return null;
		const d = new Date();
		d.setHours(0, 0, 0, 0);
		d.setDate(d.getDate() - Number(this.range) + 1);
		return d;
	}

	/** "last 90 days", for sentences. */
	private periodText(): string {
		return (RANGES.find(([v]) => v === this.range)?.[1] ?? "").toLowerCase();
	}

	/** The period only hides finished work: open, waiting and empty tasks always show. */
	private taskInPeriod(t: TaskInfo): boolean {
		const start = this.rangeStart();
		if (!start || !t.state.emailCount || t.state.status !== "done") return true;
		return (t.state.lastActivity ?? new Date(t.task.createdAt)) >= start;
	}

	private tasksOf(r: EmailRecord): TaskInfo[] {
		return this.index.ofRecord.get(r.id) ?? [];
	}

	private matchesTaskStatus(status: TaskStatus | undefined): boolean {
		if (this.status === "any") return true;
		if (!status) return false;
		if (this.status === "active") return status === "open" || status === "waiting";
		return status === this.status;
	}

	private matchesSearch(r: EmailRecord): boolean {
		const q = this.search.trim().toLowerCase();
		if (!q) return true;
		const texts = [r.subject ?? "", r.from, ...r.keywords, ...r.matchedKeywords, ...(r.statusPhrases ?? []), ...this.tasksOf(r).map((t) => t.title)];
		return texts.some((s) => s.toLowerCase().includes(q)) || r.tags.some((id) => this.searchNames.get(id)?.some((n) => n.includes(q)));
	}

	private selectedCategory(): Category | undefined {
		const s = parseKey(this.selected);
		return s.kind === "cat" ? this.categories.find((c) => c.id === s.id) : undefined;
	}

	/** The ticked tags the page is narrowed to (within the category, if one is selected), or null when it isn't. */
	private activeTags(): string[] | null {
		const cat = this.selectedCategory();
		const ids = cat ? this.tagFilter.filter((id) => cat.tagIds.includes(id)) : this.tagFilter;
		return ids.length ? ids : null;
	}

	/** With Isolate on and tags ticked, the ticked tags; otherwise null. */
	private isolatedTags(): Set<string> | null {
		const active = this.isolate ? this.activeTags() : null;
		return active ? new Set(active) : null;
	}

	/** The tags the charts split by: only the isolated ones when Isolate is on. */
	private chartTags(): Tag[] {
		const only = this.isolatedTags();
		return only ? this.tags.filter((t) => only.has(t.id)) : this.tags;
	}

	private setIsolate(on: boolean): void {
		this.isolate = on;
		this.render();
	}

	/** Do these tags pass the tag filter? */
	private matchesTags(tagIds: string[]): boolean {
		const active = this.activeTags();
		return !active || active.some((id) => tagIds.includes(id));
	}

	/** Emails for the current selection, tags, period and search; with `taskStatus`, only those on a task with the chosen status. */
	private filtered(taskStatus: boolean): EmailRecord[] {
		const start = this.rangeStart();
		return this.plugin.store.records.filter(
			(r) =>
				inSelectionKey(r, this.selected, this.categories) &&
				this.matchesTags(r.tags) &&
				(!taskStatus || this.status === "any" || this.tasksOf(r).some((t) => this.matchesTaskStatus(t.state.status))) &&
				this.matchesSearch(r) &&
				(!start || new Date(r.date) >= start),
		);
	}

	/** What the charts show: the current tab's emails (on the Tasks tab, task status counts too), less the ones whose eye is off. */
	private chartRecords(): EmailRecord[] {
		return this.filtered(this.tab === "tasks").filter((r) => this.emailEye(r) === "shown");
	}

	// ── What counts in the charts (the eyes on the rows) ─────────────────────

	private eyeCache: { preset: ChartPreset; emails: Set<string>; tasks: Set<string> } | null = null;

	/** The emails and tasks the active preset leaves out of its charts. */
	private hidden(): { emails: Set<string>; tasks: Set<string> } {
		const preset = this.activePreset();
		if (this.eyeCache?.preset !== preset) this.eyeCache = { preset, emails: new Set(preset.hiddenEmails ?? []), tasks: new Set(preset.hiddenTasks ?? []) };
		return this.eyeCache;
	}

	/** A task is left out by its own eye, or with its per-ID task, which overrides its IDs' eyes. */
	private taskEye(t: TaskInfo): EyeState {
		const { tasks } = this.hidden();
		if (tasks.has(t.id)) return "hidden";
		return t.parent && tasks.has(t.parent.id) ? "inherited" : "shown";
	}

	/** An email is left out by its own eye, or when every task it's on is left out. */
	private emailEye(r: EmailRecord): EyeState {
		if (this.hidden().emails.has(r.id)) return "hidden";
		const tasks = this.tasksOf(r);
		return tasks.length && tasks.every((t) => this.taskEye(t) !== "shown") ? "inherited" : "shown";
	}

	/** Turn one eye on or off, in the active preset, so saving the charts as a preset keeps it. */
	private toggleEye(kind: "hiddenEmails" | "hiddenTasks", id: string): void {
		const list = this.activePreset()[kind] ?? [];
		const next = list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
		this.persist(this.updateActivePreset({ [kind]: next.length ? next : undefined }));
	}

	/** How many rows are left out of the charts by their own eye. */
	private hiddenCount(): number {
		const { emails, tasks } = this.hidden();
		const recordIds = new Set(this.plugin.store.records.map((r) => r.id));
		const taskIds = new Set(this.plugin.store.tasks.map((t) => t.id));
		return [...emails].filter((id) => recordIds.has(id)).length + [...tasks].filter((id) => taskIds.has(id)).length;
	}

	/** The tasks the charts count: in the selection, with their eye on. */
	private chartTasks(): TaskInfo[] {
		return this.scopedTasks().filter((t) => this.taskEye(t) === "shown");
	}

	/** Wait on a save started from the dashboard; a failed write must not go unnoticed. */
	private persist(saving: Promise<void>): void {
		saving.catch(() => new Notice("Couldn't save your change. Try again."));
	}

	/**
	 * Show all emails, untagged ones, or a category. Ticked tags that still apply stay ticked (render
	 * drops the rest). A tag key shows only that tag.
	 */
	private select(key: string): void {
		const s = parseKey(key);
		if (s.kind === "tag") return this.showOnlyTag(s.id);
		this.selected = key;
		if (s.kind === "untagged") this.tagFilter = [];
		this.resetPaging();
		this.render();
	}

	/** Narrow the page to these tags; none = everything in the selection. */
	private setShownTags(ids: string[]): void {
		this.tagFilter = ids;
		if (ids.length && parseKey(this.selected).kind === "untagged") this.selected = ALL_KEY;
		this.resetPaging();
		this.render();
	}

	/** Show just one tag: within the category if it's one of its tags, otherwise across all emails. */
	private showOnlyTag(id: string): void {
		if (!this.selectedCategory()?.tagIds.includes(id)) this.selected = ALL_KEY;
		this.setShownTags([id]);
	}

	/** Back to every tag, the default period and any status. */
	private resetFilters(): void {
		this.tagFilter = [];
		this.isolate = false;
		this.range = DEFAULT_RANGE;
		this.status = "any";
		this.resetPaging();
		this.render();
	}

	private resetPaging(): void {
		// A new selection or filter starts both lists from the top.
		this.scroll = { emails: 0, tasks: 0 };
		this.selectedTask = null;
		this.limit = PAGE;
		this.taskLimit = TASK_PAGE;
	}

	private setTab(tab: Tab): void {
		this.tab = tab;
		this.render();
	}

	/** Expand a task under its row on the Tasks tab, or collapse it with null. */
	private openTaskDetail(id: string | null): void {
		const task = id ? this.index.byId.get(id) : undefined;
		this.selectedTask = task ? task.id : null;
		if (task) {
			this.tab = "tasks";
			// Keep the task in view: widen the selection and filters if they hide it.
			if (!this.taskInSelection(task)) {
				this.selected = ALL_KEY;
				this.tagFilter = [];
			}
			if (!this.visibleTasks().includes(task)) this.status = "any";
			if (!this.visibleTasks().includes(task)) this.search = "";
			if (!this.visibleTasks().includes(task)) this.range = "all";
			const at = this.visibleTasks().indexOf(task);
			if (at >= this.taskLimit) this.taskLimit = at + 1;
		}
		this.render();
		if (task) this.contentEl.querySelector(".ett-task-row.is-selected")?.scrollIntoView({ block: "nearest" });
	}

	/** Show the tasks with one tag (or with none). */
	private showTasksWithTag(tagId: string): void {
		this.selected = tagId === NO_TAG ? UNTAGGED_KEY : ALL_KEY;
		this.tagFilter = tagId === NO_TAG ? [] : [tagId];
		this.selectedTask = null;
		this.taskLimit = TASK_PAGE;
		this.tab = "tasks";
		this.render();
	}

	// ── Render ──────────────────────────────────────────────────────────────

	private render(): void {
		const root = this.contentEl;
		this.saveScroll();
		root.empty();
		root.addClass("ett-dashboard");
		this.panelsEl = null;
		if (this.plugin.store.locked) {
			this.popover?.close();
			return this.renderLocked(root);
		}
		if (!keyExists(this.selected, this.tags, this.categories) || parseKey(this.selected).kind === "tag") this.selected = ALL_KEY;
		// Ticked tags that no longer exist, or aren't in the selected category, are dropped.
		const inScope = this.selectedCategory()?.tagIds;
		this.tagFilter = this.tagFilter.filter((id) => this.tags.some((t) => t.id === id) && (!inScope || inScope.includes(id)));

		this.index = buildTaskIndex(this.plugin.store.tasks, this.plugin.store.records, this.plugin.store.taskSettings);
		if (this.selectedTask && !this.index.byId.has(this.selectedTask)) this.selectedTask = null;
		this.searchNames = new Map(
			this.tags.map((t) => [t.id, [t.name, ...categoriesOfTag(this.categories, t.id).map((c) => c.name)].map((n) => n.toLowerCase())]),
		);
		this.sizeCharts();
		const main = root.createDiv({ cls: "ett-main" });
		const emails = this.filtered(false);
		this.renderPageHead(main, emails.length, this.visibleTasks().length);
		this.renderCharts(main);
		if (this.tab === "emails") {
			// Until there's a tag, say once what tags are for, rather than on every row.
			if (!this.tags.length && this.plugin.store.records.length) {
				const hint = main.createDiv({ cls: "ett-muted ett-hint" });
				hint.createSpan({ text: "Tags sort your emails automatically. " });
				const add = hint.createEl("button", { cls: "ett-link-btn is-accent", text: "New tag", attr: { type: "button" } });
				add.addEventListener("click", () => new TagModal(this.plugin).open());
			}
			this.renderEmails(main, emails);
		} else {
			this.renderTasks(main);
		}
		this.restoreScroll();
		this.replacePopover();
	}

	/** Remember where the list and the charts are scrolled to, so a redraw doesn't jump to the top. */
	private saveScroll(): void {
		const list = this.contentEl.querySelector<HTMLElement>(".ett-main > .ett-list");
		if (list && this.renderedTab) this.scroll[this.renderedTab] = list.scrollTop;
		const charts = this.contentEl.querySelector<HTMLElement>(".ett-charts-body");
		if (charts) this.chartsScroll = charts.scrollTop;
	}

	private restoreScroll(): void {
		const list = this.contentEl.querySelector<HTMLElement>(".ett-main > .ett-list");
		if (list) list.scrollTop = this.scroll[this.tab];
		const charts = this.contentEl.querySelector<HTMLElement>(".ett-charts-body");
		if (charts) charts.scrollTop = this.chartsScroll;
		this.renderedTab = this.tab;
	}

	private renderLocked(root: HTMLElement): void {
		const box = root.createDiv({ cls: "ett-locked" });
		setIcon(box.createDiv({ cls: "ett-locked-icon" }), "lock");
		box.createEl("h3", { text: "Email tracker is locked" });
		box.createDiv({ cls: "ett-muted", text: "Your tags, categories, tasks and records are encrypted on disk." });
		const b = box.createEl("button", { cls: "mod-cta", text: "Unlock" });
		b.addEventListener("click", () => void this.plugin.ensureUnlocked());
	}

	/**
	 * The header, which stays at the top while the page scrolls: the title (the dropdown that picks
	 * what to show) and actions; one row of tabs, Filter, Sort and Search; then the filters in use.
	 */
	private renderPageHead(main: HTMLElement, emailCount: number, taskCount: number): void {
		const head = main.createDiv({ cls: "ett-page-head" });
		const sel = parseKey(this.selected);
		const cat = this.selectedCategory();

		const titleRow = head.createDiv({ cls: "ett-page-title-row" });
		// "All emails" looks and sits the same whether it's the page or the way back from a category or Untagged.
		const crumbs = titleRow.createDiv({ cls: "ett-crumbs" });
		const atRoot = this.selected === ALL_KEY;
		if (!atRoot) {
			const root = crumbs.createEl("button", { cls: "ett-crumb-root", text: "All emails", attr: { type: "button", title: "Show all emails" } });
			root.addEventListener("click", () => this.select(ALL_KEY));
			setIcon(crumbs.createSpan({ cls: "ett-crumb-sep", attr: { "aria-hidden": "true" } }), "chevron-right");
		}
		const scope = crumbs.createEl("button", {
			cls: `ett-scope-btn ${POP_ANCHOR}` + (atRoot ? " is-root" : ""),
			attr: { type: "button", "data-pop": "scope", "aria-haspopup": "dialog", "aria-label": "Choose what to show" },
		});
		if (cat) categoryIcon(scope, cat.color);
		else if (!atRoot) setIcon(scope.createSpan({ cls: "ett-scope-icon" }), sel.kind === "untagged" ? "circle-dashed" : "tag");
		scope.createSpan({ cls: atRoot ? "ett-crumb-text" : "ett-page-title", text: keyLabel(this.selected, this.tags, this.categories) });
		setIcon(scope.createSpan({ cls: "ett-scope-chevron" }), "chevron-down");
		scope.addEventListener("click", () => this.togglePopover("scope", scope));
		const actions = titleRow.createDiv({ cls: "ett-actions" });
		if (cat) {
			const edit = actions.createEl("button", { cls: "clickable-icon", attr: { type: "button", "aria-label": "Edit category" } });
			setIcon(edit, "pencil");
			edit.addEventListener("click", () => new CategoryModal(this.plugin, { category: cat }).open());
		}
		this.renderHeaderActions(actions);
		// What the drill-down applies: the category's tags, each opening its editor.
		if (cat) {
			const tags = tagsOfCategory(this.tags, cat);
			const line = head.createDiv({ cls: "ett-crumb-tags" });
			line.createSpan({ cls: "ett-muted", text: tags.length ? "Tags:" : "No tags in this category yet." });
			for (const t of tags) {
				const b = line.createEl("button", { cls: "ett-link-btn is-quiet", text: t.name, attr: { type: "button", title: `Edit the tag “${t.name}”` } });
				b.addEventListener("click", () => new TagModal(this.plugin, { tag: t }).open());
			}
		}
		this.renderControls(head.createDiv({ cls: "ett-controls" }), emailCount, taskCount);
		this.renderFilterChips(head);
	}

	/** Tabs with their counts, then Filter, Sort and Search: one row that wraps on narrow panes. */
	private renderControls(row: HTMLElement, emailCount: number, taskCount: number): void {
		const tabs = row.createDiv({ cls: "ett-tabs", attr: { role: "tablist" } });
		const tab = (id: Tab, label: string, count: number) => {
			const on = this.tab === id;
			const b = tabs.createEl("button", { cls: "ett-tab" + (on ? " is-active" : ""), attr: { type: "button", role: "tab", "aria-selected": String(on) } });
			b.createSpan({ text: label });
			b.createSpan({ cls: "ett-tab-count", text: String(count) });
			b.addEventListener("click", () => this.setTab(id));
		};
		tab("emails", "Emails", emailCount);
		tab("tasks", "Tasks", taskCount);

		const tools = row.createDiv({ cls: "ett-tools" });
		const tool = (icon: string, label: string, active: boolean) => {
			const b = tools.createEl("button", { cls: "ett-tool" + (active ? " is-active" : ""), attr: { type: "button", "aria-label": label } });
			setIcon(b.createSpan({ cls: "ett-tool-icon" }), icon);
			b.createSpan({ cls: "ett-tool-label", text: label });
			return b;
		};

		const used = this.filtersInUse();
		const filter = tool("list-filter", "Filter", used > 0);
		filter.addClass(POP_ANCHOR);
		filter.setAttrs({ "data-pop": "filter", "aria-haspopup": "dialog" });
		// What's in use shows as chips right below, so the button only turns accent.
		filter.title = this.tab === "tasks" ? "Tags, period and status" : "Tags and period";
		filter.addEventListener("click", () => this.togglePopover("filter", filter));

		const sorts: [string, string][] = this.tab === "tasks" ? TASK_SORTS : EMAIL_SORTS;
		const current = this.tab === "tasks" ? this.taskSort : this.emailSort;
		const sort = tool("arrow-up-down", "Sort", current !== sorts[0][0]);
		sort.title = `Sorted by: ${sorts.find(([v]) => v === current)?.[1] ?? ""}`;
		sort.addEventListener("click", () => {
			const menu = new Menu();
			for (const [v, text] of sorts) {
				menu.addItem((i) =>
					i
						.setTitle(text)
						.setChecked(v === current)
						.onClick(() => {
							if (this.tab === "tasks") this.taskSort = v as TaskSort;
							else this.emailSort = v as EmailSort;
							this.render();
						}),
				);
			}
			const r = sort.getBoundingClientRect();
			menu.showAtPosition({ x: r.left, y: r.bottom + 4 }, sort.doc);
		});

		const search = new SearchComponent(tools.createDiv({ cls: "ett-search" }))
			.setPlaceholder(this.tab === "tasks" ? "Search tasks" : "Search emails")
			.setValue(this.search);
		search.inputEl.setAttrs({ "aria-label": "Search", title: "Subject, sender, keyword, tag or task" });
		let timer: number | null = null;
		search.onChange((value) => {
			if (timer !== null) window.clearTimeout(timer);
			timer = window.setTimeout(() => {
				this.search = value;
				this.render();
				const again = this.contentEl.querySelector<HTMLInputElement>(".ett-search input");
				again?.focus();
				again?.setSelectionRange(again.value.length, again.value.length);
			}, 250);
		});

		if (this.tab === "tasks") {
			const add = tools.createEl("button", { cls: "ett-new mod-cta", attr: { type: "button", "aria-label": "New task" } });
			setIcon(add.createSpan({ cls: "ett-tool-icon" }), "plus");
			add.createSpan({ cls: "ett-tool-label", text: "New task" });
			add.addEventListener("click", () => this.newTask());
		}
	}

	/** How many kinds of filter narrow the page: tags, period and (on Tasks) status. */
	private filtersInUse(): number {
		return Number(!!this.activeTags()) + Number(this.range !== DEFAULT_RANGE) + Number(this.tab === "tasks" && this.status !== "any");
	}

	/** The filters in use, as chips you can remove: ticked tags, period and status. Nothing in use, no row. */
	private renderFilterChips(head: HTMLElement): void {
		const row = head.createDiv({ cls: "ett-filter-row" });
		const cat = this.selectedCategory();
		const chip = (text: string, removeLabel: string, onRemove: () => void, tag?: Tag) => {
			const c = row.createSpan({ cls: "ett-filter-chip" });
			c.createSpan({ text });
			const x = c.createEl("button", { cls: "ett-filter-chip-x", attr: { type: "button", "aria-label": removeLabel } });
			setIcon(x, "x");
			x.addEventListener("click", onRemove);
			if (tag) {
				c.addEventListener("contextmenu", (e) => {
					e.preventDefault();
					openTagMenu(e, this.plugin, tag, cat?.id ?? null);
				});
			}
		};

		const shown = (this.activeTags() ?? []).map((id) => this.tags.find((t) => t.id === id)).filter((t): t is Tag => !!t);
		for (const t of shown) {
			chip(t.name, `Stop filtering on ${t.name}`, () => this.setShownTags(shown.filter((s) => s.id !== t.id).map((s) => s.id)), t);
		}
		if (this.isolatedTags()) chip("Isolated", "Stop isolating these tags", () => this.setIsolate(false));
		if (this.range !== DEFAULT_RANGE) {
			chip(RANGES.find(([v]) => v === this.range)?.[1] ?? "", "Back to the last 90 days", () => {
				this.range = DEFAULT_RANGE;
				this.render();
			});
		}
		if (this.tab === "tasks" && this.status !== "any") {
			chip(STATUSES.find(([v]) => v === this.status)?.[1] ?? "", "Any status", () => {
				this.status = "any";
				this.render();
			});
		}
		if (this.filtersInUse()) {
			const clear = row.createEl("button", { cls: "ett-link-btn is-accent ett-filter-clear", text: "Clear", attr: { type: "button" } });
			clear.title = "Reset the filters";
			clear.addEventListener("click", () => this.resetFilters());
		}
		if (!row.hasChildNodes()) row.remove();
	}

	// ── Dropdowns ───────────────────────────────────────────────────────────

	private togglePopover(kind: PopKind, anchor: HTMLElement): void {
		const was = this.popKind;
		this.popover?.close();
		if (was === kind) return;
		this.popKind = kind;
		anchor.setAttr("aria-expanded", "true");
		const pop = new Popover(anchor, kind === "scope" ? "ett-scope-pop" : "ett-filter-pop", () => {
			if (this.popover === pop) {
				this.popover = null;
				this.popKind = null;
			}
			this.contentEl.querySelector(`[data-pop="${kind}"]`)?.setAttr("aria-expanded", "false");
		});
		this.popover = pop;
		if (kind === "scope") this.fillScopePopover(pop);
		else this.fillFilterPopover(pop);
		pop.place(anchor);
	}

	/** Keep an open dropdown under its button after the page redraws. */
	private replacePopover(): void {
		if (!this.popover || !this.popKind) return;
		const anchor = this.contentEl.querySelector<HTMLElement>(`[data-pop="${this.popKind}"]`);
		if (!anchor) return this.popover.close();
		anchor.setAttr("aria-expanded", "true");
		this.popover.place(anchor);
	}

	/** Emails in the period, before the selection and filters. */
	private inPeriod(): EmailRecord[] {
		const start = this.rangeStart();
		return this.plugin.store.records.filter((r) => !start || new Date(r.date) >= start);
	}

	/** All emails, each category with its tags, and Untagged. */
	private fillScopePopover(pop: Popover): void {
		const records = this.inPeriod();
		const grid = pop.el.createDiv({ cls: "ett-scope-grid" });
		const item = (key: string, lead: (el: HTMLElement) => void, name: string, desc: string, count: number, onMenu?: (e: MouseEvent) => Menu) => {
			const on = this.selected === key;
			const b = grid.createEl("button", { cls: "ett-scope-item" + (on ? " is-selected" : ""), attr: { type: "button" } });
			if (on) b.setAttr("aria-current", "true");
			lead(b.createSpan({ cls: "ett-scope-lead" }));
			const text = b.createSpan({ cls: "ett-scope-text" });
			const line = text.createSpan({ cls: "ett-scope-name" });
			line.createSpan({ text: name });
			line.createSpan({ cls: "ett-scope-count", text: String(count) });
			text.createSpan({ cls: "ett-scope-desc", text: desc });
			if (on) setIcon(b.createSpan({ cls: "ett-scope-check" }), "check");
			b.addEventListener("click", () => {
				pop.close();
				this.select(key);
			});
			if (onMenu) {
				// The dropdown stays open behind the menu, with this item marked, so you can see what it's for.
				b.addEventListener("contextmenu", (e) => {
					e.preventDefault();
					b.addClass("is-menu-target");
					onMenu(e).onHide(() => b.removeClass("is-menu-target"));
				});
			}
		};
		const icon = (name: string) => (el: HTMLElement) => setIcon(el, name);
		item(ALL_KEY, icon("inbox"), "All emails", "Everything you've imported", records.length);
		for (const c of byName(this.categories)) {
			const tags = tagsOfCategory(this.tags, c);
			item(
				catKey(c.id),
				(el) => categoryIcon(el, c.color),
				c.name,
				tags.length ? tags.map((t) => t.name).join(", ") : "No tags yet",
				records.filter((r) => inCategory(r, c)).length,
				(e) => openCategoryMenu(e, this.plugin, c),
			);
		}
		item(UNTAGGED_KEY, icon("circle-dashed"), "Untagged", "Emails no tag matched", records.filter((r) => r.tags.length === 0).length);

		const foot = pop.el.createDiv({ cls: "ett-pop-foot" });
		const add = foot.createEl("button", { attr: { type: "button" } });
		setIcon(add.createSpan(), "plus");
		add.createSpan({ text: "New category" });
		add.addEventListener("click", () => {
			pop.close();
			new CategoryModal(this.plugin).open();
		});
		// The how-to only shows while there's nothing to right-click yet; after that it's a tooltip.
		if (this.categories.length) grid.title = "Right-click a category to edit it";
		else foot.createSpan({ cls: "ett-muted", text: "Categories group tags, e.g. Acme and Weekly Digest in Newsletters." });
	}

	/**
	 * The Filter dropdown. Tags: tick some to only show what has any of them (with a category, from
	 * its tags). Then the period and, on the Tasks tab, the status.
	 */
	private fillFilterPopover(pop: Popover): void {
		const el = pop.el;
		const cat = this.selectedCategory();
		const tags = cat ? tagsOfCategory(this.tags, cat) : byName(this.tags);

		const tagSection = el.createDiv({ cls: "ett-pop-section" });
		const headRow = tagSection.createDiv({ cls: "ett-pop-head" });
		headRow.createDiv({ cls: "ett-pop-heading", text: cat ? `Tags in ${cat.name}` : "Tags" });
		// Clear only appears when there's something to undo.
		const reset = headRow.createEl("button", { cls: "ett-link-btn is-accent", text: "Clear", attr: { type: "button" } });
		let syncIsolate = () => {};
		const syncReset = () => {
			reset.toggle(this.tagFilter.length > 0);
			syncIsolate();
		};
		syncReset();
		let redrawTags = () => {};
		if (!tags.length) {
			tagSection.createDiv({
				cls: "ett-muted",
				text: cat ? "This category has no tags yet." : "No tags yet. Make one here, or with “New tag from this email” in an email's ⋯ menu.",
			});
		} else {
			const shown = () => this.tagFilter;
			const body = tagSection.createDiv({ cls: "ett-tag-pop-body", attr: { title: "Right-click a tag to edit it" } });
			const draw = () => {
				body.empty();
				const q = this.tagQuery.trim().toLowerCase();
				const list = tags.filter((t) => !q || t.name.toLowerCase().includes(q));
				if (!list.length) {
					body.createDiv({ cls: "ett-muted", text: "No tags match." });
					return;
				}
				const counts = new Map<string, number>();
				for (const r of this.inPeriod()) {
					if (inSelectionKey(r, this.selected, this.categories)) for (const id of r.tags) counts.set(id, (counts.get(id) ?? 0) + 1);
				}
				const listed = new Set(list.map((t) => t.id));
				const chips = tagChoices(
					body,
					list,
					shown(),
					// Tags hidden by the search box keep their state.
					(ids) => {
						this.setShownTags([...shown().filter((id) => !listed.has(id)), ...ids.filter((id) => listed.has(id))]);
						syncReset();
					},
					undefined,
					(t) => counts.get(t.id) ?? 0,
				);
				chips.querySelectorAll<HTMLElement>(".ett-tag-pill").forEach((chip, i) =>
					chip.addEventListener("contextmenu", (e) => {
						e.preventDefault();
						openTagMenu(e, this.plugin, list[i], cat?.id ?? null);
					}),
				);
			};
			if (tags.length > FILTER_FROM) {
				const input = tagSection.createEl("input", { type: "search", cls: "ett-pop-search", placeholder: "Find a tag" });
				body.before(input);
				input.value = this.tagQuery;
				input.addEventListener("input", () => {
					this.tagQuery = input.value;
					draw();
				});
				window.setTimeout(() => input.focus(), 0);
			}
			reset.addEventListener("click", () => {
				this.setShownTags([]);
				syncReset();
				draw();
			});
			draw();
			redrawTags = draw;

			// Isolate: an email or task with a ticked tag still shows, but its other tags fade and the
			// task charts only count the ticked ones.
			const iso = tagSection.createDiv({ cls: "ett-isolate-row" });
			const text = iso.createDiv({ cls: "ett-isolate-text" });
			text.createDiv({ cls: "ett-isolate-name", text: "Isolate" });
			const desc = text.createDiv({ cls: "ett-muted ett-isolate-desc" });
			const toggle = new ToggleComponent(iso).setValue(this.isolate).onChange((on) => this.setIsolate(on));
			toggle.toggleEl.setAttr("aria-label", "Isolate the ticked tags");
			syncIsolate = () => {
				const any = this.tagFilter.length > 0;
				toggle.setDisabled(!any);
				iso.toggleClass("is-disabled", !any);
				desc.setText(any ? "Fade other tags and leave them out of the charts." : "Tick a tag first.");
			};
			syncIsolate();
		}

		const period = el.createDiv({ cls: "ett-pop-section" });
		period.createDiv({ cls: "ett-pop-heading", text: "Period" });
		choiceRow(period, RANGES, this.range, (v) => {
			this.range = v;
			this.resetPaging();
			this.render();
			// Tag counts are per period.
			redrawTags();
		});

		if (this.tab === "tasks") {
			const status = el.createDiv({ cls: "ett-pop-section" });
			status.createDiv({ cls: "ett-pop-heading", text: "Status" });
			choiceRow(status, STATUSES, this.status, (v) => {
				this.status = v;
				this.resetPaging();
				this.render();
			});
		}

		const foot = el.createDiv({ cls: "ett-pop-foot" });
		const add = foot.createEl("button", { attr: { type: "button" } });
		setIcon(add.createSpan(), "plus");
		add.createSpan({ text: "New tag" });
		add.addEventListener("click", () => {
			pop.close();
			new TagModal(this.plugin, { categoryId: cat?.id }).open();
		});
	}

	private renderHeaderActions(actions: HTMLElement): void {
		const importButton = actions.createEl("button", { cls: "clickable-icon", attr: { type: "button", "aria-label": "Import email files" } });
		setIcon(importButton, "mail-plus");
		importButton.title = "Import email files. You can also drop them anywhere on this pane.";
		importButton.addEventListener("click", () => this.plugin.pickFiles());
		if (this.plugin.store.encrypted) {
			const lock = actions.createEl("button", { cls: "clickable-icon", attr: { type: "button", "aria-label": "Lock" } });
			setIcon(lock, "lock");
			lock.addEventListener("click", () => void this.plugin.lock());
		}
	}

	/** Our actions go in Obsidian's own ⋮ menu for the pane, so there's one "more" button, not two. */
	onPaneMenu(menu: Menu, source: string): void {
		if (source === "more-options") {
			menu.addItem((i) => i.setTitle("Re-run filters").setIcon("refresh-cw").setSection("action").onClick(() => void this.plugin.rerunFilters()));
			menu.addItem((i) => i.setTitle("Export CSV").setIcon("download").setSection("action").onClick(() => void this.plugin.exportCsv()));
			menu.addItem((i) => i.setTitle("Email tracker settings").setIcon("settings").setSection("action").onClick(() => this.plugin.openSettings()));
		}
		super.onPaneMenu(menu, source);
	}

	/** Shown only before the first import; after that, files can be dropped anywhere on the pane. */
	private renderDropZone(root: HTMLElement): void {
		const zone = root.createDiv({ cls: "ett-drop" });
		setIcon(zone.createSpan({ cls: "ett-drop-icon" }), "mail-plus");
		const text = zone.createDiv();
		text.createDiv({ cls: "ett-drop-title", text: "Drop emails here, or click to import" });
		text.createDiv({ cls: "ett-muted", text: "Outlook: drag a message here. Gmail: ⋮ › Download message, then drop the .eml file. Only a reference is saved." });
		zone.addEventListener("click", () => this.plugin.pickFiles());
	}

	/**
	 * Why a list is empty, with the one click that undoes it: clear the search, reset the filters, or
	 * widen the period (for tasks, only when it hides done ones).
	 */
	private renderEmpty(card: HTMLElement, noun: "emails" | "tasks", fallback: string): void {
		const box = card.createDiv({ cls: "ett-empty" });
		const periodHides = this.range !== "all" && (noun === "emails" || this.hiddenDoneTasks() > 0);
		const cat = this.selectedCategory();
		const q = this.search.trim();
		const narrowed = !!this.activeTags() || (noun === "tasks" && this.status !== "any");
		let text = fallback;
		let action: [string, () => void] | null = null;
		if (cat && !cat.tagIds.length) text = "This category has no tags yet. Use the pencil at the top to choose some.";
		else if (q) {
			text = `No ${noun} match “${q}”.`;
			action = [
				"Clear search",
				() => {
					this.search = "";
					this.render();
				},
			];
		} else if (narrowed) {
			text = `No ${noun} match these filters.`;
			action = ["Clear filters", () => this.resetFilters()];
		} else if (periodHides) {
			text = `No ${noun} in the ${this.periodText()}.`;
			action = ["Show all time", () => this.showAllTime()];
		}
		box.createDiv({ text });
		if (action) {
			const [label, run] = action;
			box.createEl("button", { cls: "ett-link-btn is-accent", text: label, attr: { type: "button" } }).addEventListener("click", run);
		}
	}

	private showAllTime(): void {
		this.range = "all";
		this.resetPaging();
		this.render();
	}

	/** Done tasks the list would show but for the period. */
	private hiddenDoneTasks(): number {
		return this.scopedTasks().filter((t) => (!t.state.emailCount || this.matchesTaskStatus(t.state.status)) && !this.taskInPeriod(t)).length;
	}

	private renderKpis(root: HTMLElement, records: EmailRecord[]): void {
		const weekAgo = Date.now() - 7 * 86_400_000;
		const scoped = realTasks(this.chartTasks());
		const active = scoped.filter((t) => t.state.status !== "done" && this.matchesTaskStatus(t.state.status) && t.state.opened);
		const now = new Date();
		const avgOpen = active.length ? active.reduce((sum, t) => sum + daysBetween(t.state.opened!, now), 0) / active.length : null;
		const resolveTimes = scoped.map(resolveMs).filter((v): v is number => v !== null);
		const medianResolve = median(resolveTimes);
		const recurring = tagStats(scoped, this.chartTags(), this.plugin.store.tagNotes).filter((s) => s.tagId !== NO_TAG && s.tasks.length > 1);

		const row = root.createDiv({ cls: "ett-kpis" });
		const tile = (label: string, value: string, onClick?: () => void, hint?: string) => {
			// A tile that opens something is a button, so the keyboard reaches it.
			const t = onClick ? row.createEl("button", { cls: "ett-kpi is-link", attr: { type: "button" } }) : row.createDiv({ cls: "ett-kpi" });
			t.createDiv({ cls: "ett-kpi-value", text: value });
			t.createDiv({ cls: "ett-kpi-label", text: label });
			if (hint) t.title = hint;
			if (onClick) t.addEventListener("click", onClick);
		};
		// The email count is on the Emails tab already, so it isn't repeated here.
		tile("This week", String(records.filter((r) => new Date(r.date).getTime() >= weekAgo).length));
		// Counted over the period, like the Untagged list it opens.
		const untagged = this.inPeriod().filter((r) => r.tags.length === 0).length;
		if (untagged) {
			tile("Untagged", String(untagged), () => {
				this.tab = "emails";
				this.select(UNTAGGED_KEY);
			});
		}
		if (scoped.length) {
			tile(
				"Open tasks",
				String(active.length),
				() => {
					this.status = "active";
					this.setTab("tasks");
				},
				"Open or waiting",
			);
			tile("Avg days open", avgOpen === null ? "–" : avgOpen.toFixed(1));
		}
		if (medianResolve !== null) {
			tile("Time to resolve", formatDuration(medianResolve), undefined, `Median of ${resolveTimes.length} resolved task${resolveTimes.length === 1 ? "" : "s"}`);
		}
		if (recurring.length) {
			tile("Recurring tags", String(recurring.length), undefined, recurring.map((s) => `${s.label}: ${s.tasks.length} tasks`).join("\n"));
		}
	}

	/** A new, empty task; the tags you've narrowed the page to are ticked on it. "Per ID" is a switch inside. */
	private newTask(): void {
		const task = newTask("", new Date(), { tags: [...(this.activeTags() ?? [])] });
		new TaskModal(this.plugin, task, { isNew: true, onSaved: (id) => this.openTaskDetail(id) }).open();
	}

	/** One more ID of a per-ID task, by hand. */
	private newTaskIn(tpl: TemplateInfo): void {
		const task = newTask("", new Date(), { parentId: tpl.id });
		new TaskModal(this.plugin, task, { isNew: true, onSaved: (id) => this.openTaskDetail(id) }).open();
	}

	// ── Charts ──────────────────────────────────────────────────────────────

	private activePreset(): ChartPreset {
		const s = this.plugin.settings;
		return s.chartPresets.find((p) => p.id === s.activePreset) ?? s.chartPresets[0];
	}

	private async savePresets(presets: ChartPreset[], active?: string): Promise<void> {
		this.plugin.settings.chartPresets = presets;
		if (active) this.plugin.settings.activePreset = active;
		await this.plugin.saveSettings();
	}

	private updateActivePreset(patch: Partial<ChartPreset>): Promise<void> {
		const id = this.activePreset().id;
		return this.savePresets(this.plugin.settings.chartPresets.map((p) => (p.id === id ? { ...p, ...patch } : p)));
	}

	private effectiveGranularity(): DateGranularity {
		const g = this.activePreset().granularity;
		if (g !== "auto") return g;
		return this.range === "30" ? "day" : this.range === "90" ? "week" : "month";
	}

	/**
	 * The charts, in a section you can hide. Collapsed, it's just the "Charts" button; its controls
	 * only show when it's open. Open, it's capped to part of the pane and scrolls, so the email
	 * list always keeps most of the height.
	 */
	private renderCharts(main: HTMLElement): void {
		const s = this.plugin.settings;
		const open = s.chartsOpen;
		const section = main.createDiv({ cls: "ett-card ett-charts" + (open ? "" : " is-collapsed") });
		const head = section.createDiv({ cls: "ett-charts-head" });
		// One chevron that turns, and a header that doesn't move between the two states.
		const toggle = head.createEl("button", { cls: "ett-charts-toggle", attr: { type: "button", "aria-expanded": String(open) } });
		setIcon(toggle.createSpan({ cls: "ett-charts-chevron" }), "chevron-right");
		toggle.createSpan({ text: "Charts" });
		toggle.addEventListener("click", () => {
			// Turn the chevron first, then redraw with the charts shown or hidden.
			section.toggleClass("is-collapsed", open);
			s.chartsOpen = !open;
			window.setTimeout(() => void this.plugin.saveSettings(), 150);
		});
		if (!open) return;

		const preset = this.activePreset();
		const controls = head.createDiv({ cls: "ett-charts-controls" });
		// A choice of one isn't a choice: the preset picker only shows once you've saved a second.
		if (s.chartPresets.length > 1) {
			const presetSel = controls.createEl("select", { cls: "dropdown ett-preset", attr: { "aria-label": "Chart preset", title: "Chart preset" } });
			for (const p of s.chartPresets) presetSel.createEl("option", { value: p.id, text: p.name });
			presetSel.value = preset.id;
			presetSel.addEventListener("change", () => {
				s.activePreset = presetSel.value;
				void this.plugin.saveSettings();
			});
		}
		const left = this.hiddenCount();
		if (left) {
			const all = controls.createEl("button", {
				cls: "ett-eye-reset",
				attr: { type: "button", title: "Rows whose eye is off aren't counted in these charts. Click to count them all again." },
			});
			setIcon(all.createSpan({ cls: "ett-eye-reset-icon" }), "eye-off");
			all.createSpan({ text: `${left} left out` });
			all.addEventListener("click", () => this.persist(this.updateActivePreset({ hiddenEmails: undefined, hiddenTasks: undefined })));
		}
		const more = controls.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "Show, group, add or save charts" } });
		setIcon(more, "more-horizontal");
		more.addEventListener("click", (e) => this.openPresetMenu(e));

		const body = section.createDiv({ cls: "ett-charts-body" });
		const records = this.chartRecords();
		const anyPanel = preset.panels.some((p) => !p.hidden);
		if (!preset.hideSummary) this.renderKpis(body, records);
		if (!anyPanel && preset.hideSummary) {
			body.createDiv({ cls: "ett-empty", text: preset.panels.length ? "Every chart is turned off. Turn them on from ⋯." : "No charts yet. Add one from ⋯." });
			return;
		}
		if (!anyPanel) return;
		this.panelsEl = body.createDiv({ cls: "ett-panels" });
		this.renderPanels(this.panelsEl, records);
	}

	/** Cap the open charts to a share of the pane's height so the list below keeps most of it. */
	private sizeCharts(): void {
		const h = this.contentEl.clientHeight;
		if (h) this.contentEl.setCssProps({ "--ett-charts-max": `${Math.max(160, Math.round(h * CHARTS_SHARE))}px` });
	}

	private openPresetMenu(e: MouseEvent): void {
		const s = this.plugin.settings;
		const preset = this.activePreset();
		const menu = new Menu();
		// Turn each chart, and the summary numbers, on or off. They stay in the preset either way.
		menu.addItem((i) =>
			i
				.setTitle("Summary numbers")
				.setChecked(!preset.hideSummary)
				.onClick(() => void this.updateActivePreset({ hideSummary: !preset.hideSummary })),
		);
		for (const p of preset.panels) {
			menu.addItem((i) =>
				i
					.setTitle(panelTitle(p))
					.setChecked(!p.hidden)
					.onClick(() => this.panelActions(p).update({ hidden: !p.hidden })),
			);
		}
		// Grouping only matters to charts drawn over time.
		if (preset.panels.some((p) => !p.hidden && TIME_PANELS.includes(p.type))) {
			menu.addSeparator();
			menu.addItem((i) => i.setTitle("Group by").setIsLabel(true));
			for (const [v, text] of GROUPINGS) {
				menu.addItem((i) =>
					i
						.setTitle(text)
						.setChecked(preset.granularity === v)
						.onClick(() => void this.updateActivePreset({ granularity: v })),
				);
			}
		}
		menu.addSeparator();
		menu.addItem((i) => i.setTitle("Add chart").setIcon("plus").onClick(() => void this.addPanel()));
		menu.addSeparator();
		menu.addItem((i) =>
			i
				.setTitle("Save as new preset…")
				.setIcon("copy-plus")
				.onClick(() =>
					new NamePromptModal(this.app, "Save charts as a preset", `${preset.name} copy`, "Save", (name) => {
						const copy: ChartPreset = { ...structuredClone(preset), id: `preset-${Date.now().toString(36)}`, name };
						void this.savePresets([...s.chartPresets, copy], copy.id);
					}).open(),
				),
		);
		// With one preset its name shows nowhere, so renaming and deleting wait for a second.
		if (s.chartPresets.length > 1) {
			menu.addItem((i) =>
				i
					.setTitle("Rename preset…")
					.setIcon("pencil")
					.onClick(() => new NamePromptModal(this.app, "Rename preset", preset.name, "Rename", (name) => void this.updateActivePreset({ name })).open()),
			);
			menu.addItem((i) =>
				i
					.setTitle("Delete preset")
					.setIcon("trash-2")
					.onClick(() =>
						new ConfirmModal(this.app, `Delete preset “${preset.name}”?`, "Only this set of charts goes. Your emails and tasks aren't affected.", "Delete", () => {
							const rest = s.chartPresets.filter((p) => p.id !== preset.id);
							return this.savePresets(rest, rest[0].id);
						}).open(),
					),
			);
		}
		menu.showAtMouseEvent(e);
	}

	private panelContext(records: EmailRecord[]): PanelContext {
		const g = this.effectiveGranularity();
		const start = this.rangeStart() ?? earliest(records);
		return {
			records,
			allRecords: this.plugin.store.records,
			tags: this.chartTags(),
			categories: this.categories,
			selected: this.selected,
			tagFilter: this.activeTags() ?? [],
			buckets: bucketRange(start, new Date(), g),
			granularity: g,
			bucketLabel: (k) => formatBucket(k, g),
			rangeStart: start,
			onSelect: (key) => this.select(key),
			tasks: this.chartTasks(),
			tagNotes: this.plugin.store.tagNotes,
			onSelectTask: (id) => this.openTaskDetail(id),
			onSelectTaskTag: (tagId) => this.showTasksWithTag(tagId),
		};
	}

	private renderPanels(el: HTMLElement, records: EmailRecord[]): void {
		el.empty();
		const panels = this.activePreset().panels.filter((p) => !p.hidden);
		// Charts measure their container, so lay out the cards before drawing.
		const cards = panels.map((p) => {
			const card = el.createDiv({ cls: `ett-card ett-panel is-${p.width}` });
			const head = card.createDiv({ cls: "ett-card-head" });
			const title = head.createDiv({ cls: "ett-card-title", text: panelTitle(p) });
			const hint = panelHint(p);
			if (hint) title.title = hint;
			const menu = head.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "Chart options" } });
			setIcon(menu, "more-horizontal");
			menu.addEventListener("click", (e) => openPanelMenu(e, p, this.panelActions(p)));
			return { p, body: card.createDiv({ cls: "ett-panel-body" }) };
		});
		const ctx = this.panelContext(records);
		for (const { p, body } of cards) PANEL_TYPES[p.type].render(body, ctx, p.style);
	}

	/** Changes to a chart are saved into the active preset straight away. */
	private panelActions(p: PanelConfig) {
		const panels = () => this.activePreset().panels;
		const save = (next: PanelConfig[]) => void this.updateActivePreset({ panels: next });
		return {
			update: (patch: Partial<PanelConfig>) => save(panels().map((x) => (x.id === p.id ? { ...x, ...patch } : x))),
			move: (delta: -1 | 1) => {
				const list = [...panels()];
				const i = list.findIndex((x) => x.id === p.id);
				const j = i + delta;
				if (j < 0 || j >= list.length) return;
				[list[i], list[j]] = [list[j], list[i]];
				save(list);
			},
			remove: () => save(panels().filter((x) => x.id !== p.id)),
		};
	}

	private async addPanel(): Promise<void> {
		const panels = this.activePreset().panels;
		const used = new Set(panels.map((p) => p.type));
		const type = (Object.keys(PANEL_TYPES) as PanelType[]).find((t) => !used.has(t)) ?? "activity";
		const panel: PanelConfig = { id: `p-${Date.now()}`, type, style: PANEL_TYPES[type].styles?.[0]?.[0], width: "half" };
		this.plugin.settings.chartsOpen = true;
		await this.updateActivePreset({ panels: [...panels, panel] });
		new Notice(`Added “${PANEL_TYPES[type].label}”. Use its ⋯ menu to change the chart type.`);
	}

	// ── Tasks ───────────────────────────────────────────────────────────────

	/** Is the task in the selection (any of its tags in it; Untagged = no tags), and does it pass the tag filter? */
	private taskInSelection(t: TaskInfo): boolean {
		if (!this.matchesTags(t.tags)) return false;
		const scope = tagIdsOfKey(this.selected, this.categories);
		if (!scope) return true;
		if (parseKey(this.selected).kind === "untagged") return t.tags.length === 0;
		return t.tags.some((id) => scope.has(id));
	}

	/** Tasks under the current selection; optionally also by search. */
	private scopedTasks(applySearch = true): TaskInfo[] {
		const q = this.search.trim().toLowerCase();
		const tagName = (id: string) => this.tags.find((t) => t.id === id)?.name.toLowerCase() ?? "";
		return this.index.tasks.filter(
			(t) =>
				this.taskInSelection(t) &&
				(!applySearch ||
					!q ||
					t.title.toLowerCase().includes(q) ||
					t.task.rule.anyOf.some((a) => a.toLowerCase().includes(q)) ||
					t.tags.some((id) => tagName(id).includes(q)) ||
					t.records.some((r) => this.matchesSearch(r))),
		);
	}

	/** Tasks shown in the task list: scope, status, period and search, in the chosen order. Empty tasks go last unless sorted by name or creation. */
	private visibleTasks(): TaskInfo[] {
		const rank = { open: 0, waiting: 0, done: 1 } as const;
		const created = (t: TaskInfo) => new Date(t.task.createdAt).getTime();
		const last = (t: TaskInfo) => t.state.lastActivity?.getTime() ?? created(t);
		const empty = (a: TaskInfo, b: TaskInfo) => Number(!a.state.emailCount) - Number(!b.state.emailCount);
		const compare: Record<TaskSort, (a: TaskInfo, b: TaskInfo) => number> = {
			active: (a, b) => empty(a, b) || rank[a.state.status] - rank[b.state.status] || last(b) - last(a),
			recent: (a, b) => empty(a, b) || last(b) - last(a),
			created: (a, b) => created(b) - created(a),
			// No due date sorts after every date.
			due: (a, b) => empty(a, b) || (a.task.due ?? "~").localeCompare(b.task.due ?? "~") || last(b) - last(a),
			emails: (a, b) => b.state.emailCount - a.state.emailCount || last(b) - last(a),
			name: (a, b) => byText(a.title, b.title),
		};
		return this.scopedTasks()
			.filter((t) => (!t.state.emailCount || this.matchesTaskStatus(t.state.status)) && this.taskInPeriod(t))
			.sort(compare[this.taskSort]);
	}

	/** Emails in the chosen order; ties go newest first. */
	private sortEmails(records: EmailRecord[]): EmailRecord[] {
		const newest = (a: EmailRecord, b: EmailRecord) => b.date.localeCompare(a.date);
		const compare: Record<EmailSort, (a: EmailRecord, b: EmailRecord) => number> = {
			newest,
			oldest: (a, b) => a.date.localeCompare(b.date),
			// Emails with no stored subject go last.
			subject: (a, b) => Number(!a.subject) - Number(!b.subject) || byText(a.subject ?? "", b.subject ?? "") || newest(a, b),
			sender: (a, b) => byText(a.from, b.from) || newest(a, b),
		};
		return [...records].sort(compare[this.emailSort]);
	}

	/** What email rows (in the list and on a task's timeline) need from the page. */
	private emailContext(): EmailContext {
		return {
			plugin: this.plugin,
			tasksOf: (r) => this.tasksOf(r),
			taskCount: this.index.tasks.length,
			openTask: (id) => this.openTaskDetail(id),
			selectTag: (id) => this.select(tagKey(id)),
			persist: (p) => this.persist(p),
			isolated: this.isolatedTags(),
			chartEye: this.plugin.settings.chartsOpen
				? {
						state: (r) => this.emailEye(r),
						toggle: (r) => this.toggleEye("hiddenEmails", r.id),
					}
				: undefined,
		};
	}

	/**
	 * Tasks, laid out like the emails: chevron, name over tags, email count, progress and due date,
	 * then status, last activity and a ⋯ menu in fixed columns.
	 */
	private renderTasks(root: HTMLElement): void {
		const tasks = this.visibleTasks();
		const card = root.createDiv({ cls: "ett-card ett-list ett-tasks" });
		// Templates with nothing yet still show, so you can see they're there, unless you're searching.
		const bare = this.search.trim() ? [] : this.index.templates.filter((tpl) => !tpl.children.length);
		if (!tasks.length && !bare.length) {
			if (this.index.tasks.length) this.renderEmpty(card, "tasks", "No tasks here yet.");
			else card.createDiv({ cls: "ett-empty", text: "No tasks yet. Use New task, or Make task… in an email's ⋯ menu." });
			return;
		}
		const today = localIsoDate(new Date());
		const ctx = this.emailContext();
		// Each template's tasks under it, in the chosen order, then the tasks without one.
		const groups = new Map<string, TaskInfo[]>();
		for (const t of tasks) if (t.parent) groups.set(t.parent.id, [...(groups.get(t.parent.id) ?? []), t]);
		const ordered: { tpl?: TemplateInfo; t?: TaskInfo }[] = [];
		for (const tpl of this.index.templates) {
			const mine = groups.get(tpl.id) ?? [];
			if (!mine.length && !bare.includes(tpl)) continue;
			ordered.push({ tpl });
			if (!this.foldedTemplates.has(tpl.id)) for (const t of mine) ordered.push({ t });
		}
		for (const t of tasks) if (!t.parent) ordered.push({ t });
		let shown = 0;
		for (const entry of ordered) {
			if (entry.tpl) {
				this.renderTemplateRow(card, entry.tpl, groups.get(entry.tpl.id)?.length ?? 0);
				continue;
			}
			if (shown++ >= this.taskLimit) break;
			const t = entry.t!;
			const s = t.state;
			const open = this.selectedTask === t.id;
			const item = card.createDiv({ cls: "ett-item ett-task-row" + (open ? " is-selected" : "") + (s.emailCount ? "" : " is-empty") + (t.parent ? " is-in-template" : "") });
			item.dataset.task = t.id;
			const row = item.createDiv({ cls: "ett-item-row" });
			if (this.plugin.settings.chartsOpen) {
				const eye = this.taskEye(t);
				eyeButton(row, eye, "task", () => this.toggleEye("hiddenTasks", t.id));
				row.toggleClass("is-chart-hidden", eye !== "shown");
			}
			const toggle = () => {
				this.openTaskDetail(open ? null : t.id);
				this.contentEl.querySelector<HTMLElement>(`[data-task="${CSS.escape(t.id)}"] .ett-task-toggle`)?.focus({ preventScroll: true });
			};
			// The chevron is the real control; clicking anywhere else on the row is a mouse shortcut.
			const chevron = row.createEl("button", {
				cls: "ett-item-lead ett-task-toggle",
				attr: { type: "button", "aria-expanded": String(open), "aria-label": `${open ? "Hide" : "Show"} ${t.title}` },
			});
			setIcon(chevron, open ? "chevron-down" : "chevron-right");
			chevron.addEventListener("click", (e) => {
				e.stopPropagation();
				toggle();
			});
			row.addEventListener("click", (e) => {
				if (!(e.target as HTMLElement).closest("select, input, button, a, .ett-tag-pill, .ett-clickable")) toggle();
			});
			const main = row.createDiv({ cls: "ett-item-main" });
			// An ID of a per-ID task sits under it, so its name is just the ID: "10482 · Report not updating".
			main.createDiv({ cls: "ett-item-title" }).createSpan({ cls: "ett-item-text", text: t.parent ? idTitle(t.task, t.parent) : t.title });

			const meta = main.createDiv({ cls: "ett-item-meta" });
			meta.createSpan({ text: s.emailCount ? `${s.emailCount} email${s.emailCount === 1 ? "" : "s"}` : "No emails yet" });
			if (t.tags.length) tagPills(meta.createSpan({ cls: "ett-mail-tags" }), t.tags, this.tags, ctx.selectTag, ctx.isolated);
			if (s.milestones.length) {
				const reached = s.milestones.filter((m) => m.reachedAt).length;
				const prog = meta.createSpan({ cls: "ett-progress" });
				const dots = prog.createSpan({ cls: "ett-dots" });
				for (const m of s.milestones) dots.createSpan({ cls: "ett-dot" + (m.reachedAt ? " is-reached" : "") });
				prog.createSpan({ text: ` ${reached}/${s.milestones.length}` });
				prog.title = s.milestones.map((m) => `${m.reachedAt ? "✓" : "○"} ${m.phrase}${m.reachedAt ? ` (${formatDateTime(m.reachedAt)})` : ""}`).join("\n");
			}
			if (t.task.due) {
				const overdue = t.task.due < today && s.status !== "done";
				const when = shortDate(new Date(`${t.task.due}T00:00:00`));
				meta.createSpan({ cls: "ett-due-text" + (overdue ? " is-overdue" : ""), text: overdue ? `Overdue · ${when}` : `Due ${when}` });
			}

			const status = row.createDiv({ cls: "ett-item-status" });
			if (s.emailCount) statusPill(status, this.plugin, t, (p) => this.persist(p));
			whenCell(row, s.lastActivity ?? null, "Last activity");
			rowMenu(row, row.createDiv({ cls: "ett-item-actions" }), "Task options", (e) => this.openTaskMenu(e, t));

			if (open) {
				renderTaskDetail(item.createDiv({ cls: "ett-task-detail-wrap" }), this.plugin, t, {
					persist: ctx.persist,
					email: ctx,
				});
			}
		}
		const rows = ordered.filter((e) => e.t).length;
		if (rows > this.taskLimit) {
			const more = card.createEl("button", { cls: "ett-more", text: `Show more tasks (${rows - this.taskLimit} left)` });
			more.addEventListener("click", () => {
				this.taskLimit += TASK_PAGE;
				this.render();
			});
		}
		// What the period hides is said once, at the end, with the way to see it.
		const hidden = this.hiddenDoneTasks();
		if (hidden) {
			const foot = card.createDiv({ cls: "ett-muted ett-list-foot" });
			foot.createSpan({ text: `${hidden} done task${hidden === 1 ? "" : "s"} from before the ${this.periodText()} hidden. ` });
			foot.createEl("button", { cls: "ett-link-btn is-accent", text: "Show all time", attr: { type: "button" } }).addEventListener("click", () => this.showAllTime());
		}
	}

	/** A per-ID task: fold chevron, name, how its IDs stand, and a ⋯ menu. Its IDs are the rows under it. */
	private renderTemplateRow(card: HTMLElement, tpl: TemplateInfo, visible: number): void {
		const folded = this.foldedTemplates.has(tpl.id);
		const item = card.createDiv({ cls: "ett-item ett-template-row" });
		const row = item.createDiv({ cls: "ett-item-row" });
		// Its eye overrides its IDs': off, none of them count, whatever their own eyes say.
		if (this.plugin.settings.chartsOpen) {
			const off = this.hidden().tasks.has(tpl.id);
			eyeButton(row, off ? "hidden" : "shown", "task and its IDs", () => this.toggleEye("hiddenTasks", tpl.id));
			row.toggleClass("is-chart-hidden", off);
		}
		const fold = () => {
			if (folded) this.foldedTemplates.delete(tpl.id);
			else this.foldedTemplates.add(tpl.id);
			this.render();
		};
		const chevron = row.createEl("button", {
			cls: "ett-item-lead ett-task-toggle",
			attr: { type: "button", "aria-expanded": String(!folded), "aria-label": `${folded ? "Show" : "Hide"} the IDs of ${tpl.title}` },
		});
		setIcon(chevron, folded ? "chevron-right" : "chevron-down");
		chevron.addEventListener("click", (e) => {
			e.stopPropagation();
			fold();
		});
		row.addEventListener("click", (e) => {
			if (!(e.target as HTMLElement).closest("button, a")) fold();
		});
		const main = row.createDiv({ cls: "ett-item-main" });
		const title = main.createDiv({ cls: "ett-item-title" });
		setIcon(title.createSpan({ cls: "ett-template-icon" }), TASK_ICON);
		title.createSpan({ cls: "ett-item-text", text: tpl.title });
		const meta = main.createDiv({ cls: "ett-item-meta" });
		const n = tpl.children.length;
		if (!n) meta.createSpan({ text: "Per ID · no IDs yet: each new ID in an email it takes gets its own status" });
		else {
			const parts = (["open", "waiting", "done"] as const).filter((st) => tpl.counts[st]).map((st) => `${tpl.counts[st]} ${STATUS_LABEL[st].toLowerCase()}`);
			meta.createSpan({ text: `Per ID · ${n} ID${n === 1 ? "" : "s"}: ${parts.join(" · ")}` });
			if (visible < n) meta.createSpan({ cls: "ett-muted", text: `(${visible} shown here)` });
		}
		rowMenu(row, row.createDiv({ cls: "ett-item-actions" }), "Task options", (e) => this.openTemplateMenu(e, tpl));
	}

	private openTemplateMenu(e: MouseEvent, tpl: TemplateInfo): void {
		const menu = new Menu();
		menu.addItem((i) => i.setTitle("Edit task…").setIcon("pencil").onClick(() => new TaskModal(this.plugin, tpl.task).open()));
		menu.addItem((i) => i.setTitle("Add an ID by hand…").setIcon("list-plus").onClick(() => this.newTaskIn(tpl)));
		menu.addSeparator();
		const n = tpl.children.length;
		menu.addItem((i) =>
			i
				.setTitle(n ? "Stop splitting by ID (keep each ID as its own task)" : "Stop tracking")
				.setIcon("trash-2")
				.onClick(() =>
					new ConfirmModal(
						this.app,
						n ? `Stop splitting “${tpl.title}” by ID?` : `Stop tracking “${tpl.title}”?`,
						n ? `Its ${n} ID${n === 1 ? "" : "s"} stay, each as a task of its own. New IDs no longer start one.` : "New IDs no longer start a task.",
						n ? "Stop splitting" : "Stop tracking",
						() => this.plugin.deleteTask(tpl.id),
					).open(),
				),
		);
		if (n) {
			menu.addItem((i) =>
				i
					.setTitle(`Stop tracking it and its ${n} ID${n === 1 ? "" : "s"}`)
					.setIcon("trash-2")
					.onClick(() =>
						new ConfirmModal(this.app, `Stop tracking “${tpl.title}” and its ${n} ID${n === 1 ? "" : "s"}?`, "The task and its IDs go; their emails and linked notes stay.", "Stop tracking", () =>
							this.plugin.deleteTask(tpl.id, true),
						).open(),
					),
			);
		}
		menu.showAtMouseEvent(e);
	}

	private openTaskMenu(e: MouseEvent, t: TaskInfo): void {
		const menu = new Menu();
		menu.addItem((i) => i.setTitle("Edit task…").setIcon("pencil").onClick(() => new TaskModal(this.plugin, t.task).open()));
		menu.addSeparator();
		menu.addItem((i) =>
			i
				.setTitle("Stop tracking")
				.setIcon("trash-2")
				.onClick(() =>
					new ConfirmModal(this.app, `Stop tracking “${t.title}”?`, t.parent ? `The task goes; its emails and linked notes stay. “${t.parent.title}” won't start it again.` : "The task goes; its emails and linked notes stay.", "Stop tracking", () =>
						this.plugin.deleteTask(t.id),
					).open(),
				),
		);
		menu.showAtMouseEvent(e);
	}

	// ── Emails ──────────────────────────────────────────────────────────────

	/** Emails, one even row each: status dot, subject over sender, tags and tasks, then date and ⋯. */
	private renderEmails(root: HTMLElement, records: EmailRecord[]): void {
		if (!this.plugin.store.records.length) {
			this.renderDropZone(root);
			return;
		}
		const card = root.createDiv({ cls: "ett-card ett-list" });
		if (!records.length) {
			this.renderEmpty(card, "emails", parseKey(this.selected).kind === "untagged" ? "Every email has a tag." : "No emails here yet.");
			return;
		}
		const sorted = this.sortEmails(records);
		const ctx = this.emailContext();
		for (const r of sorted.slice(0, this.limit)) renderEmailRow(card.createDiv({ cls: "ett-item ett-mail" }), r, ctx);

		if (sorted.length > this.limit) {
			const more = card.createEl("button", { cls: "ett-more", text: `Show more emails (${sorted.length - this.limit} left)` });
			more.addEventListener("click", () => {
				this.limit += PAGE;
				this.render();
			});
		}
	}
}

function byText(a: string, b: string): number {
	return a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
}

function earliest(records: EmailRecord[]): Date {
	let min = Date.now();
	for (const r of records) min = Math.min(min, new Date(r.date).getTime());
	return new Date(min);
}

function formatBucket(key: string, g: DateGranularity): string {
	const d = new Date(key + "T00:00:00");
	if (g === "month") return d.toLocaleDateString(undefined, { month: "short", year: "2-digit" });
	return d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

/** Pick one of a few options, shown as chips; the chosen one is highlighted. */
function choiceRow<T extends string>(parent: HTMLElement, options: [T, string][], value: T, onPick: (v: T) => void): HTMLElement {
	const row = parent.createDiv({ cls: "ett-tag-choices ett-choice-row", attr: { role: "radiogroup" } });
	const buttons: HTMLElement[] = [];
	for (const [v, text] of options) {
		const on = v === value;
		const b = row.createEl("button", { cls: "ett-tag-pill is-toggle" + (on ? " is-on" : ""), text, attr: { type: "button", role: "radio", "aria-checked": String(on) } });
		buttons.push(b);
		b.addEventListener("click", () => {
			for (const o of buttons) {
				o.toggleClass("is-on", o === b);
				o.setAttr("aria-checked", String(o === b));
			}
			onPick(v);
		});
	}
	return row;
}
