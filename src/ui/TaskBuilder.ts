import { Menu, Notice, setIcon } from "obsidian";
import { Popover } from "./Popover";
import type EmailTrackerPlugin from "../main";
import type { ImportedEmail } from "../main";
import { emptyRule, type Category, type Condition, type ConditionField, type EmailRecord, type IdSpec, type Rule, type StatusField, type StatusRules, type Tag, type Task, type TaskStatus } from "../types";
import { byName, classify, filterTagsOf, findNameClash, handTag, inputFromRecord, withHandTags } from "../classify/engine";
import { addressIn, cleanFieldLabel, conditionMatches, evaluateRule, hasConditions, matchesFlexibly, onlyTags } from "../classify/rules";
import {
	addMilestone,
	addStatusField,
	addStatusPhrase,
	cleanSelection,
	detectFieldHits,
	detectPhrases,
	effectiveTask,
	fieldKey,
	fieldText,
	newTask,
	parentOf,
	signalFor,
	storedTaskInput,
	taskMatches,
	templateLabels,
	threadSubjectTitle,
	type TaskInfo,
} from "../classify/tasks";
import { idTitle, spawnTemplateTasks, templateChild } from "../classify/templates";
import { displayKey, extractTaskIds, labelAnchor, mergeIds, splitIdKey } from "../classify/taskIds";
import { formatDateTime } from "../store/stats";
import { parsedInput } from "../store/records";
import { FIELD_NAMES, commitOnLeave, conditionShort, renderConditionTokens, splitField } from "./conditionChips";
import { STATUS_LABEL, categoryIcon, tagChoices } from "./icons";
import { conditionLabel } from "../classify/explain";
import { TaskModal } from "./TaskModal";
import { newTag } from "./TagModal";
import { newCategory } from "./CategoryModal";
import { ConfirmModal } from "./ConfirmModal";

/** Where highlighted text came from in the import window. */
export type PickedField = "subject" | "from" | "to" | "date" | "body" | "any";

/** Highlighted email text, with the part of the email it's in. */
export interface Picked {
	text: string;
	field: PickedField;
	/** Set when the highlight ran from one table cell to the next in the same row. */
	cells?: { label: string; value: string };
}

/** What the builder needs from the import window. */
export interface BuilderHost {
	plugin: EmailTrackerPlugin;
	emails(): ImportedEmail[];
	current(): ImportedEmail;
	/** The tasks the current email is on. */
	tasksHere(): TaskInfo[];
	/** The task chosen above the email, if it's on any. */
	target(): TaskInfo | null;
	/** The highlighted text, or null. */
	readSelection(): Picked | null;
	/** The highlighted text being dragged, or null. */
	dragging(): Picked | null;
	/** Something changed: draw the window again (highlights and counts). */
	changed(): void;
	/** Show this email in the window. */
	show(recordId: string): void;
	/** "Why this email matched" for the email shown, into the reach list. */
	renderWhy(parent: HTMLElement): void;
	/** How many filters, IDs and status phrases applied to the email shown. */
	whyCount(): number;
	/** Make these marks in the email stand out for a moment, and scroll to the first. */
	focusTerms(spec: FocusSpec): void;
	/** While the pointer is on a chip, its marks stand out; null when it leaves. */
	hoverTerms(spec: FocusSpec | null): void;
}

/**
 * Marks to make stand out: by a term's whole key, by its end ("|id|ExampleDesk: 10482", for
 * whichever source found it), or table cells by label and value ("status=active").
 */
export interface FocusSpec {
	keys?: string[];
	suffixes?: string[];
	fieldKeys?: string[];
	/** Every mark of these sources ("tag:<id>", "task:<id>", "status:<id>"). */
	srcs?: string[];
}

/** Where the next highlight goes, when a picker is armed. */
type PickTarget = { section: "find"; group: number } | { section: "id" } | { section: "progress" };

/** Building a task, or a tag. */
type Kind = "task" | "tag";

/** A tag being built: the tag, the categories it will be in, and categories made here. */
interface TagDraft {
	tag: Tag;
	memberOf: string[];
	newCategories: Category[];
}

/** Which emails the draft takes: the ones here, earlier stored ones, and ones it can't check. */
export interface Reach {
	/** Ids of the emails in the window it takes. */
	here: Set<string>;
	earlier: EmailRecord[];
	/** Earlier emails that might match, but a Body or To condition can't be checked on them. */
	unknown: EmailRecord[];
	/** Tasks saving would start, for one task per ID. */
	starts: string[];
}

/** The builder's state, for undo. */
interface Snapshot {
	kind: Kind;
	draft: Task;
	tag: TagDraft;
	idSource: IdSource | null;
	dirty: boolean;
	/** What the change after it was, e.g. "Per ID". */
	label: string;
}

/** A label and value to outline in the email's tables, and what it's for. */
export interface FieldMark {
	label: string;
	value: string;
	/** "cond" for a Find emails condition, else the status it sets. */
	role: "cond" | TaskStatus;
}

type Section = "find" | "tag" | "id" | "progress" | "cats" | "requires";
export type ProgressKind = TaskStatus | "milestone";

interface Token {
	text: string;
	start: number;
	word: boolean;
}

/** Text the ID picker splits into clickable pieces, e.g. "[EXTERNAL] ExampleDesk: 10482". */
interface IdSource {
	text: string;
	field: IdSpec["field"];
	tokens: Token[];
	/** The token that is the ID; -1 until one is picked. */
	idAt: number;
	/** The first token of the label; earlier ones are left out. */
	labelFrom: number;
}

const MAX_ID_SOURCE = 160;
const ROWS: Record<Section, [number, string, string]> = {
	find: [1, "Filter", "Which emails get it. Each condition looks in one part of the email; all of a set must match, and any set will do."],
	tag: [1, "Tag", "The tag this task follows: every email with the tag is on the task. Build or change tags under Tag."],
	id: [2, "Task ID", "Optional: one task per ID, picked from text such as “ExampleDesk: 10482”."],
	progress: [3, "Progress", "What an email has to say to move the task from Open to Done. A status field (Status = Resolved) beats any phrase. Fields are read when an email is imported."],
	cats: [2, "Categories", "The categories the tag is in. A category is a named, coloured group of tags."],
	requires: [3, "Only when also tagged", "Optional: tag an email only when it also has one of these tags."],
};
const SECTIONS: Record<Kind, Section[]> = { task: ["tag", "id", "progress"], tag: ["find", "cats"] };
const WHERE_NAME: Record<IdSpec["field"], string> = { subject: "Subject", body: "Body", any: "Subject or body" };

/** The step a phrase dropped on Progress most likely means. */
function guessStatus(text: string): TaskStatus {
	if (/resolv|closed|complete|\bdone\b|fixed/i.test(text)) return "done";
	if (/wait|pending|on hold/i.test(text)) return "waiting";
	return "open";
}

const STATUS_STEPS: { status: TaskStatus; name: string; help: string }[] = [
	{ status: "open", name: "Open", help: "Opens the task, or reopens it after Done" },
	{ status: "waiting", name: "Waiting", help: "Optional: waiting on someone else" },
	{ status: "done", name: "Done", help: "Closes the task" },
];
/** Labels that describe a task's progress, not which emails belong to it. */
const PROGRESS_LABEL = /^(status|state|stage|progress|ticket status|job status)$/i;

function tokenize(text: string): Token[] {
	return [...text.matchAll(/[\p{L}\p{N}]+|[^\p{L}\p{N}\s]+/gu)].map((m) => ({ text: m[0], start: m.index, word: /[\p{L}\p{N}]/u.test(m[0]) }));
}

function shapeText(spec: IdSpec): string {
	const kind = spec.shape === "digits" ? "digit" : "letter-or-digit";
	return spec.length ? `${spec.length}-${kind} ID` : `${spec.shape === "digits" ? "number" : "ID"}`;
}

/** A name from a condition's text: "[EXTERNAL] ExampleDesk:" → "ExampleDesk". */
function suggestName(text: string): string {
	return cleanSelection(threadSubjectTitle(text)) ?? "";
}

const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

/**
 * The "Build a task" panel in the import window: drag highlighted text into its sections to say
 * which emails a task finds (each condition looks in one part of the email, as strictly as you
 * choose), for one task per ID which part of the subject is the ID, and what moves the task from
 * Open to Done. Nothing is saved until Create or Save.
 */
export class TaskBuilder {
	private kind: Kind = "tag";
	private draft: Task = this.blank();
	private tagDraft: TagDraft = this.blankTag();
	private taskIsNew = true;
	private tagIsNew = true;
	private dirty = false;
	/** The one section showing its contents; the others are a line each. */
	private openSection: Section | null = null;
	private idSource: IdSource | null = null;
	private typedField: ConditionField = "subject";
	/** A picker waiting for the next highlight in the email. */
	private picking: PickTarget | null = null;
	/** The set of conditions the Filter input adds to. */
	private activeGroup = 0;
	/** Steps whose inherited phrases are unfolded. */
	private showDefaults = new Set<TaskStatus>();
	/** The step the progress box adds to. */
	private progressKind: ProgressKind = "done";
	/** States to go back to, newest last; and the ones undone, to redo. */
	private undoStack: Snapshot[] = [];
	private redoStack: Snapshot[] = [];
	/** The state after the last recorded change. */
	private base: Snapshot = this.snapshot("");
	/** Which emails the draft takes, worked out once per drawing. */
	private reachCache: Reach | null = null;
	private reachPop: Popover | null = null;

	constructor(private host: BuilderHost) {}

	/** Whether the task or tag being built is new (not saved yet). */
	private get isNew(): boolean {
		return this.kind === "tag" ? this.tagIsNew : this.taskIsNew;
	}

	private set isNew(v: boolean) {
		if (this.kind === "tag") this.tagIsNew = v;
		else this.taskIsNew = v;
	}

	// ── Undo ─────────────────────────────────────────────────────────────────

	private snapshot(label: string): Snapshot {
		return { kind: this.kind, draft: structuredClone(this.draft), tag: structuredClone(this.tagDraft), idSource: structuredClone(this.idSource), dirty: this.dirty, label };
	}

	private restore(s: Snapshot): void {
		this.kind = s.kind;
		this.draft = structuredClone(s.draft);
		this.tagDraft = structuredClone(s.tag);
		this.idSource = structuredClone(s.idSource);
		this.dirty = s.dirty;
	}

	get undoLabel(): string | null {
		return this.undoStack[this.undoStack.length - 1]?.label ?? null;
	}

	get redoLabel(): string | null {
		return this.redoStack[this.redoStack.length - 1]?.label ?? null;
	}

	/** The builder's items for the window's ⋯ menu. */
	addMenuItems(menu: Menu): void {
		if (this.kind === "task") menu.addItem((i) => i.setTitle("Tags, due date and more…").setIcon("settings").onClick(() => this.openEditor()));
		if (this.dirty) {
			const id = this.kind === "tag" ? this.tagDraft.tag.id : this.draft.id;
			menu.addItem((i) => i.setTitle(this.isNew ? "Clear the builder" : "Discard changes").setIcon("trash").onClick(() => this.choose(this.isNew ? null : id)));
		}
	}

	closePopover(): void {
		this.reachPop?.close();
	}

	/** Forget the history, e.g. on switching task or after a save. */
	private resetHistory(): void {
		this.undoStack = [];
		this.redoStack = [];
		this.base = this.snapshot("");
	}

	get canUndo(): boolean {
		return this.undoStack.length > 0;
	}

	get canRedo(): boolean {
		return this.redoStack.length > 0;
	}

	undo(): void {
		const prev = this.undoStack.pop();
		if (!prev) return;
		this.redoStack.push(this.snapshot(prev.label));
		this.restore(prev);
		this.base = this.snapshot("");
		new Notice(`Undid: ${prev.label}`, 2500);
		this.host.changed();
	}

	redo(): void {
		const next = this.redoStack.pop();
		if (!next) return;
		this.undoStack.push(this.snapshot(next.label));
		this.restore(next);
		this.base = this.snapshot("");
		new Notice(`Redid: ${next.label}`, 2500);
		this.host.changed();
	}

	/** The task being built, for highlighting what it picks up; null when there's nothing to show. */
	draftTask(): Task | null {
		if (this.kind !== "task") return null;
		return hasConditions(this.draft.rule) || this.draft.template?.idSpec ? this.draft : null;
	}

	/** The tag being built, for highlighting; null when there's nothing to show. */
	draftTag(): Tag | null {
		return this.kind === "tag" && hasConditions(this.tagDraft.tag.rule) ? this.tagDraft.tag : null;
	}

	/** A new task, or one that follows a tag, follows a tag you choose; an older task has its own filter. */
	private taskOnTag(): boolean {
		return this.taskIsNew || onlyTags(this.draft.rule);
	}

	/** The sections for what's being built. */
	private sections(): Section[] {
		if (this.kind === "task" && !this.taskOnTag()) return ["find", "id", "progress"];
		return SECTIONS[this.kind];
	}

	/** The tag the task follows, once chosen. */
	private chosenTag(): Tag | undefined {
		const id = this.draft.rule.tagIds?.[0];
		return id ? this.host.plugin.store.tags.find((t) => t.id === id) : undefined;
	}

	/** Tags the emails here have, this email's first: the ones a task here can follow. */
	private applicableTags(): Tag[] {
		const { store } = this.host.plugin;
		const current = new Set(this.host.current().record.tags);
		const here = new Set(this.host.emails().flatMap((e) => e.record.tags));
		const chosen = this.draft.rule.tagIds?.[0];
		const list = byName(store.tags.filter((t) => here.has(t.id) || t.id === chosen));
		return [...list.filter((t) => current.has(t.id)), ...list.filter((t) => !current.has(t.id))];
	}

	/** Label/value pairs the draft looks for, so their table cells can be outlined. */
	fieldMarks(): FieldMark[] {
		const conds = this.allConditions()
			.filter((c) => c.strict === "field")
			.map((c) => ({ label: c.label ?? "", value: c.value ?? "", role: "cond" as const }));
		const status = this.kind === "task" ? this.fields().map((f) => ({ label: f.label, value: f.value, role: f.status })) : [];
		return [...conds, ...status];
	}

	/** The task being built, with what it takes from its template, for explaining its progress here. */
	draftProgress(): { task: Task; name: string } | null {
		if (this.kind !== "task") return null;
		const parent = this.parent();
		return { task: parent ? effectiveTask(this.draft, parent) : this.draft, name: this.draft.title.trim() || "New task" };
	}

	/** The marks (and table cells) a Filter condition found. */
	private conditionSpec(c: Condition): FocusSpec {
		const role = c.strict === "field" ? "field" : "cond";
		const spec: FocusSpec = { keys: [`draft:${this.findSourceId()}|${role}|${conditionLabel(c)}`] };
		if (c.strict === "field") spec.fieldKeys = [fieldKey(c.label ?? "", c.value ?? "")];
		return spec;
	}

	/** The marks of the task ID in this email, for the ID spec being built. */
	private idSpecFocus(): FocusSpec {
		const spec = this.draft.template?.idSpec;
		if (!spec) return { suffixes: [] };
		const e = this.host.current();
		return { suffixes: extractTaskIds(e.parsed.subject, e.parsed.body, [spec]).map((k) => `|id|${displayKey([spec], k)}`) };
	}

	/** The marks of a status field (and its table cells), phrase or milestone of the task being built. */
	private progressSpec(role: ProgressKind, text: string, field?: StatusField): FocusSpec {
		const spec: FocusSpec = { suffixes: [`|${role}|${field ? fieldText(field) : text.trim().toLowerCase()}`] };
		if (field) spec.fieldKeys = [fieldKey(field.label, field.value)];
		return spec;
	}

	/** All of the task being built's progress marks. */
	private allProgressSpec(): FocusSpec {
		const rules = this.rules();
		const out: FocusSpec = { suffixes: [], fieldKeys: [] };
		for (const f of this.fields()) {
			const one = this.progressSpec(f.status, "", f);
			out.suffixes!.push(...(one.suffixes ?? []));
			out.fieldKeys!.push(...(one.fieldKeys ?? []));
		}
		for (const st of STATUS_STEPS) for (const ph of rules[st.status]) out.suffixes!.push(`|${st.status}|${ph.trim().toLowerCase()}`);
		const parent = this.parent();
		for (const m of [...(parent?.milestones ?? []), ...this.draft.milestones]) out.suffixes!.push(`|milestone|${m.trim().toLowerCase()}`);
		return out;
	}

	/** Pointing at it makes its marks in the email stand out; clicking flashes them. */
	private linkMarks(el: HTMLElement, spec: () => FocusSpec, click = true): void {
		el.addEventListener("mouseenter", () => this.host.hoverTerms(spec()));
		el.addEventListener("mouseleave", () => this.host.hoverTerms(null));
		if (click) {
			el.addClass("is-linked");
			el.addEventListener("click", () => this.host.focusTerms(spec()));
		}
	}

	/** Is a picker waiting for a highlight? */
	isPicking(): boolean {
		return !!this.picking;
	}

	/** A highlight in the email, for an armed picker; false when none is armed. */
	consumePick(p: Picked): boolean {
		const target = this.picking;
		if (!target) return false;
		this.picking = null;
		if (target.section === "find") {
			this.openSection = "find";
			this.addCondition(p, Math.min(target.group, this.groups().length - 1));
		} else if (target.section === "id") this.take(p, "id");
		else this.takeProgress(p, this.progressKind);
		return true;
	}

	private togglePicker(target: PickTarget): void {
		const same = JSON.stringify(this.picking) === JSON.stringify(target);
		this.picking = same ? null : target;
		if (!same) new Notice("Highlight text in the email to use it.", 2500);
		this.host.changed();
	}

	/** A pipette that takes the next highlight in the email for this box. */
	private pickerButton(parent: HTMLElement, target: PickTarget): void {
		const on = JSON.stringify(this.picking) === JSON.stringify(target);
		const b = parent.createEl("button", {
			cls: ["clickable-icon", "ett-picker", ...(on ? ["is-active"] : [])],
			attr: { type: "button", "aria-pressed": String(on), "aria-label": on ? "Waiting for a highlight: click to stop" : "Pick from the email: the next text you highlight goes here" },
		});
		setIcon(b, "pipette");
		b.addEventListener("click", () => this.togglePicker(target));
	}

	private blank(): Task {
		return newTask("", new Date(), { rule: { ...emptyRule(), conditions: [] } });
	}

	private blankTag(): TagDraft {
		const tag = newTag();
		tag.rule.conditions = [];
		return { tag, memberOf: [], newCategories: [] };
	}

	/** The filter being built: the tag's (also under a task built on it), or an older task's own. */
	private activeRule(): Rule {
		if (this.kind === "tag") return this.tagDraft.tag.rule;
		if (!this.taskOnTag()) return this.draft.rule;
		// Read only: a copy of the chosen tag's filter, for outlines and reasons.
		const tag = this.chosenTag();
		return tag ? structuredClone(tag.rule) : { ...emptyRule(), conditions: [] };
	}

	/** The rule's sets of conditions, the first always there: all of a set must match; one set is enough. */
	private groups(): Condition[][] {
		const rule = this.activeRule();
		rule.conditions ??= [];
		return [rule.conditions, ...(rule.orGroups ?? [])];
	}

	private allConditions(): Condition[] {
		return this.groups().flat();
	}

	/** The id of what the Find emails conditions belong to, as the highlights name it. */
	private findSourceId(): string {
		return this.kind === "tag" ? this.tagDraft.tag.id : this.draft.id;
	}

	private get name(): string {
		return this.kind === "tag" ? this.tagDraft.tag.name : this.draft.title;
	}

	private set name(v: string) {
		if (this.kind === "tag") this.tagDraft.tag.name = v;
		else this.draft.title = v;
	}

	/** Build a tag, or a task on top of it: Find emails is the tag either way. */
	private setKind(kind: Kind): void {
		if (kind === this.kind) return;
		this.undoStack.push({ ...this.base, label: kind === "tag" ? "Tag" : "Task" });
		this.redoStack = [];
		this.kind = kind;
		if (!this.sections().includes(this.openSection ?? "find")) this.openSection = null;
		// A tag just built is the obvious one for a new task.
		if (kind === "task" && this.taskIsNew && !this.draft.rule.tagIds?.length && !this.tagIsNew) this.draft.rule.tagIds = [this.tagDraft.tag.id];
		this.picking = null;
		this.base = this.snapshot("");
		this.host.changed();
	}

	/** A change was made: remember the state before it (for undo), then draw again. */
	private touch(label = "Change"): void {
		this.undoStack.push({ ...this.base, label });
		if (this.undoStack.length > 100) this.undoStack.shift();
		this.redoStack = [];
		this.dirty = true;
		this.base = this.snapshot("");
		this.host.changed();
	}

	private conditions(): Condition[] {
		return this.groups()[0];
	}

	private get settings() {
		return this.host.plugin.store.taskSettings;
	}

	private parent(): Task | undefined {
		return parentOf(this.draft, this.host.plugin.store.tasks);
	}

	/** The phrases the task would fall back on: its template's, or the defaults. */
	private baseRules(): StatusRules {
		return this.parent()?.statusRules ?? this.settings.statusRules;
	}

	private rules(): StatusRules {
		return this.draft.statusRules ?? this.baseRules();
	}

	/** Its status fields, or its template's when it has none. */
	private fields(): StatusField[] {
		const own = this.draft.statusFields ?? [];
		return own.length ? own : (this.parent()?.statusFields ?? []);
	}

	// ── Taking in text ───────────────────────────────────────────────────────

	/** Highlighted text into a section: a condition under Find emails, or the text the ID is picked from. */
	take(p: Picked, section: "find" | "id"): void {
		if (section === "id" && this.kind !== "task") this.setKind("task");
		this.openSection = section;
		if (section === "id") this.setIdSource(p);
		else this.addCondition(p);
	}

	/**
	 * Highlighted text into Progress: a label and value (a table row or "Status: Resolved") becomes
	 * a status field, anything else a phrase. With nothing built yet, it goes to the task the email
	 * is on (its template, if it has one), so a phrase can be added straight after an import.
	 */
	takeProgress(p: Picked, kind: ProgressKind): void {
		if (this.kind !== "task") this.setKind("task");
		const target = this.host.target();
		if (this.isNew && !this.dirty && !hasConditions(this.draft.rule) && target) {
			this.load((target.parent ?? target.task).id);
		}
		this.openSection = "progress";
		this.progressKind = kind;
		const text = cleanSelection(p.text);
		if (!text) {
			new Notice("Highlight up to 100 characters of the email.");
			return;
		}
		if (kind === "milestone") {
			if (!addMilestone(this.draft, text)) new Notice("That milestone is there already.");
			this.touch("Add milestone");
			return;
		}
		const pair = p.cells ?? (/[:|=]/.test(text) ? splitField(text) : null);
		if (pair && pair.label.trim() && pair.value.trim()) this.addField(kind, pair.label, pair.value);
		else this.addPhrase(kind, text);
	}

	private addCondition(p: Picked, group = 0): void {
		// A task's filter is its tag's: new conditions go to a tag.
		if (this.kind === "task" && this.taskOnTag()) this.setKind("tag");
		if (p.field === "date") {
			new Notice("Dates can't be a filter. Drag the subject, sender or a phrase from the body.");
			return;
		}
		const c = this.conditionFrom(p);
		if (!c) return;
		const list = this.groups()[group] ?? this.conditions();
		if (list.some((x) => x.field === c.field && x.strict === c.strict && x.text.toLowerCase() === c.text.toLowerCase())) {
			new Notice("That condition is there already.");
			return;
		}
		if (this.allConditions().length >= 20) {
			new Notice("Up to 20 conditions.");
			return;
		}
		list.push(c);
		if (!this.name.trim()) this.name = suggestName(c.strict === "field" ? (c.value ?? "") : (addressIn(c.text) ?? c.text));
		this.touch("Add condition");
	}

	/** A new set of conditions, as an alternative ("or"). */
	private addGroup(): number {
		const rule = this.activeRule();
		rule.orGroups = [...(rule.orGroups ?? []), []];
		this.activeGroup = rule.orGroups.length;
		this.touch("Or another set");
		return rule.orGroups.length;
	}

	/** Highlighted text as a tag condition: into the tag being built, or (as another set) into one of this email's tags. */
	takeTag(p: Picked, tagId: string | null): void {
		if (this.kind !== "tag") this.setKind("tag");
		if (tagId && (this.tagIsNew || this.tagDraft.tag.id !== tagId)) {
			this.loadTag(tagId);
			this.openSection = "find";
			// Adding to an existing tag widens it: the text becomes another set of its own.
			const at = this.groups()[0].length ? this.addGroup() : 0;
			this.addCondition(p, at);
			return;
		}
		this.openSection = "find";
		this.addCondition(p);
	}

	/** What a highlight becomes: scoped to the part it came from, as strict as that part usually needs. */
	private conditionFrom(p: Picked): Condition | null {
		const text = cleanSelection(p.text);
		if (!text) {
			new Notice("Highlight up to 100 characters of the email.");
			return null;
		}
		if (p.field === "from") return { field: "from", strict: "exact", text };
		if (p.field === "subject" || p.field === "to") return { field: p.field, strict: "loose", text };
		if (p.field === "body") {
			const pair = p.cells ?? (/[:|=]/.test(text) ? splitField(text) : null);
			if (pair && pair.label && pair.value) {
				const label = cleanFieldLabel(pair.label).slice(0, 100);
				const value = pair.value.replace(/\s+/g, " ").trim().slice(0, 100);
				if (label && value) return { field: "body", strict: "field", text: `${label}: ${value}`, label, value };
			}
			return { field: "body", strict: "exact", text };
		}
		return { field: "any", strict: "loose", text };
	}

	private setIdSource(p: Picked): void {
		const text = p.text.replace(/\s+/g, " ").trim().slice(0, MAX_ID_SOURCE);
		const tokens = tokenize(text);
		if (!tokens.some((t) => /\p{N}/u.test(t.text))) {
			new Notice("Highlight text that includes the ID itself, e.g. “ExampleDesk: 10482”.");
			return;
		}
		const field: IdSpec["field"] = p.field === "subject" ? "subject" : p.field === "body" ? "body" : "any";
		this.idSource = { text, field, tokens, idAt: -1, labelFrom: 0 };
		// A lone number is almost always the ID: pick it, so a drop is all it takes.
		const numbers = tokens.map((t, i) => [t, i] as const).filter(([t]) => /^\p{N}+$/u.test(t.text));
		if (numbers.length === 1 && numbers[0][1] > 0) this.pickId(numbers[0][1]);
		else this.touch("Task ID text");
	}

	private pickId(at: number): void {
		const src = this.idSource;
		if (!src) return;
		const token = src.tokens[at];
		if (!token.word || !/\p{N}/u.test(token.text)) {
			new Notice("An ID needs at least one digit.");
			return;
		}
		if (at === 0) {
			new Notice("Pick an ID with some text before it, such as “ExampleDesk: 10482”.");
			return;
		}
		src.idAt = at;
		if (src.labelFrom >= at) src.labelFrom = 0;
		this.applyIdSource();
	}

	/** The ID spec from the picked pieces; it makes the task one task per ID. */
	private applyIdSource(): void {
		const src = this.idSource;
		if (!src || src.idAt < 0) return;
		const id = src.tokens[src.idAt].text;
		const label = src.text.slice(src.tokens[src.labelFrom].start, src.tokens[src.idAt].start).trim();
		const old = this.draft.template?.idSpec;
		const spec: IdSpec = {
			label,
			field: old?.field ?? src.field,
			shape: /^\p{N}+$/u.test(id) ? "digits" : "alnum",
			length: id.length,
		};
		if (old && old.shape === spec.shape && !old.length) delete spec.length;
		this.draft.template = { idLabels: [], skipped: this.draft.template?.skipped ?? [], idSpec: spec };
		if (!this.draft.title.trim()) this.draft.title = labelAnchor(label);
		this.touch("Task ID");
	}

	// ── Progress ─────────────────────────────────────────────────────────────

	/** A task inheriting its template's fields gets its own copy before changing them. */
	private ownFields(): StatusField[] {
		const d = this.draft;
		if (!d.statusFields?.length) d.statusFields = structuredClone(this.parent()?.statusFields ?? []);
		return d.statusFields;
	}

	private addField(status: TaskStatus, label: string, value: string): void {
		const l = cleanFieldLabel(label).slice(0, 100);
		const v = value.replace(/\s+/g, " ").trim().slice(0, 100);
		if (!l || !v) {
			new Notice("A status field needs both a label and a value.");
			return;
		}
		this.ownFields();
		const dropped = addStatusField(this.draft, this.baseRules(), status, l, v);
		if (dropped.length) {
			new Notice(`${STATUS_LABEL[status]} now follows “${l} = ${v}” instead of the default phrases ${dropped.map((x) => `“${x}”`).join(", ")}, which can fire on a comment. Undo to keep them.`, 10000);
		}
		this.touch(`${STATUS_LABEL[status]}: ${l} = ${v}`);
	}

	private removeField(f: StatusField): void {
		const key = fieldKey(f.label, f.value);
		this.draft.statusFields = this.ownFields().filter((x) => fieldKey(x.label, x.value) !== key);
		this.touch(`Remove ${fieldText(f)}`);
	}

	private addPhrase(status: TaskStatus, phrase: string): void {
		const dropped = addStatusPhrase(this.draft, { ...this.settings, statusRules: this.baseRules() }, status, phrase);
		if (dropped.length) new Notice(`${STATUS_LABEL[status]} now follows “${phrase.toLowerCase()}” instead of the default phrases ${dropped.map((x) => `“${x}”`).join(", ")}. Undo to keep them.`, 8000);
		this.touch(`${STATUS_LABEL[status]}: “${phrase.toLowerCase()}”`);
	}

	/** Empty a step: its status fields and phrases (the defaults too). */
	private clearStep(status: TaskStatus): void {
		const d = this.draft;
		d.statusRules ??= structuredClone(this.baseRules());
		d.statusRules[status] = [];
		d.statusFields = this.ownFields().filter((f) => f.status !== status);
		this.touch(`Clear ${STATUS_LABEL[status]}`);
	}

	private removePhrase(status: TaskStatus, phrase: string): void {
		const d = this.draft;
		d.statusRules ??= structuredClone(this.baseRules());
		d.statusRules[status] = d.statusRules[status].filter((p) => p !== phrase);
		this.touch(`Remove “${phrase}”`);
	}

	// ── Which task ───────────────────────────────────────────────────────────

	private load(id: string | null): void {
		const task = id ? this.host.plugin.store.tasks.find((t) => t.id === id) : null;
		this.draft = task ? structuredClone(task) : this.blank();
		this.draft.rule.conditions ??= [];
		this.taskIsNew = !task;
		this.dirty = false;
		this.idSource = null;
		this.picking = null;
		this.resetHistory();
	}

	private loadTag(id: string | null): void {
		const { store } = this.host.plugin;
		const tag = id ? store.tags.find((t) => t.id === id) : null;
		if (tag) {
			const copy = structuredClone(tag);
			copy.rule.conditions ??= [];
			this.tagDraft = { tag: copy, memberOf: store.categories.filter((c) => c.tagIds.includes(tag.id)).map((c) => c.id), newCategories: [] };
		} else this.tagDraft = this.blankTag();
		this.tagIsNew = !tag;
		this.dirty = false;
		this.resetHistory();
	}

	/**
	 * Open a tag or task here, e.g. from a click on its words in the email. An ID of a per-ID task
	 * opens that task. Unsaved changes are only dropped once you say so.
	 */
	edit(kind: "tag" | "task", id: string | null): void {
		const { store } = this.host.plugin;
		let target = id;
		if (kind === "task" && id) {
			const parentId = store.tasks.find((t) => t.id === id)?.parentId;
			if (parentId && store.tasks.some((t) => t.id === parentId)) target = parentId;
		}
		const open = !target ? false : kind === "tag" ? !this.tagIsNew && this.tagDraft.tag.id === target : !this.taskIsNew && this.draft.id === target;
		const go = () => {
			if (!open) {
				if (kind === "tag") this.loadTag(target);
				else this.load(target);
			}
			this.kind = kind;
			this.picking = null;
			this.openSection = kind === "tag" ? "find" : null;
			this.host.changed();
		};
		if (this.kind === kind && open) return go();
		if (!this.dirty) return go();
		const what = !target ? `a new ${kind}` : `“${(kind === "tag" ? store.tags.find((t) => t.id === target)?.name : store.tasks.find((t) => t.id === target)?.title) || "Untitled"}”`;
		new ConfirmModal(
			this.host.plugin.app,
			"Discard unsaved changes?",
			`The ${this.kind} you're building has changes that aren't saved. Open ${what} anyway?`,
			"Discard and open",
			go,
		).open();
	}

	/** Start over with a new task (or tag), or edit one the email is on. */
	private choose(id: string | null): void {
		if (this.kind === "tag") this.loadTag(id);
		else this.load(id);
		this.host.changed();
	}

	/** Keep editing the saved task after a save; forget it if it went. */
	private resync(): void {
		if (this.kind === "tag") {
			if (!this.tagIsNew && !this.host.plugin.store.tags.some((t) => t.id === this.tagDraft.tag.id)) this.loadTag(null);
			return;
		}
		if (this.isNew) return;
		const task = this.host.plugin.store.tasks.find((t) => t.id === this.draft.id);
		if (!task) this.load(null);
		else if (!this.dirty) {
			this.draft = structuredClone(task);
			this.draft.rule.conditions ??= [];
			this.base = this.snapshot("");
		}
	}

	// ── Drawing ──────────────────────────────────────────────────────────────

	/**
	 * A header row (task, name, one task per ID), one line per section that opens one at a time,
	 * and a footer (more, counts, save). A closed line says what's in its section.
	 */
	render(parent: HTMLElement): void {
		this.resync();
		this.reachPop?.close();
		this.reachCache = this.kind === "tag" ? (hasConditions(this.tagDraft.tag.rule) ? this.tagCounts() : null) : this.taskOnTag() ? (this.chosenTag() ? this.counts() : null) : hasConditions(this.draft.rule) ? this.counts() : null;
		const box = parent.createDiv({ cls: "ett-builder" });
		this.renderHeader(box);
		this.renderIdLine(box);
		for (const key of this.sections()) this.renderRow(box, key);
		this.renderFooter(box);
	}

	private renderHeader(box: HTMLElement): void {
		const top = box.createDiv({ cls: "ett-builder-top" });
		const seg = top.createDiv({ cls: "ett-seg ett-builder-kind", attr: { role: "group", "aria-label": "Build a tag or a task" } });
		for (const [k, label, title] of [
			["tag", "Tag", "A label emails get when they match its filter, grouped into categories"],
			["task", "Task", "Follow the emails of a tag: a task ID and progress on top of it"],
		] as [Kind, string, string][]) {
			const b = seg.createEl("button", { text: label, attr: { type: "button", title, "aria-pressed": String(this.kind === k) } });
			b.toggleClass("is-active", this.kind === k);
			b.addEventListener("click", () => this.setKind(k));
		}

		// The name, to rename it; ▾ to pick another or start a new one.
		const combo = top.createDiv({ cls: "ett-combo" });
		setIcon(combo.createSpan({ cls: "ett-combo-icon" }), this.kind === "tag" ? "tag" : "list-checks");
		this.renderName(combo);
		const arrow = combo.createEl("button", { cls: "ett-combo-arrow", attr: { type: "button", "aria-label": this.kind === "tag" ? "Choose a tag, or start a new one" : "Choose a task, or start a new one" } });
		setIcon(arrow, "chevron-down");
		arrow.addEventListener("click", () => {
			const r = combo.getBoundingClientRect();
			(this.kind === "tag" ? this.tagMenu() : this.taskMenu()).showAtPosition({ x: r.left, y: r.bottom + 2 }, combo.doc);
		});

		const d = this.draft;
		// A task that already has emails of its own, or is one ID of a per-ID task, can't be split by ID.
		if (this.kind === "task" && !this.parent() && (this.isNew || d.template)) {
			const per = top.createEl("button", {
				cls: "ett-builder-perid",
				text: "Per ID",
				attr: {
					type: "button",
					"aria-pressed": String(!!d.template),
					title: "One task per ID: each ID, such as ExampleDesk 10482, gets a task of its own. The tag decides which emails start a task; after that, every email with the same ID joins it, whatever else it says.",
				},
			});
			per.toggleClass("is-active", !!d.template);
			per.addEventListener("click", () => {
				const on = !d.template;
				if (!on) {
					delete d.template;
					this.idSource = null;
				} else {
					d.template = { idLabels: [], skipped: [] };
					this.openSection = "id";
				}
				this.touch(on ? "Per ID on" : "Per ID off");
			});
		}
	}

	/** The name box, for the task or tag. Recorded for undo when it's left (see commitOnLeave), not per key. */
	private renderName(parent: HTMLElement): void {
		const placeholder = this.kind === "tag" ? (this.tagIsNew ? "Name the new tag" : "Tag name") : this.isNew ? "Name the new task" : "Task name";
		const name = parent.createEl("input", { type: "text", cls: "ett-builder-name", value: this.name, attr: { placeholder, "aria-label": "Name, click to rename" } });
		name.addEventListener("input", () => (this.name = name.value));
		commitOnLeave(name, () => this.touch("Name"));
	}

	/** New tag, the tags these emails have, then every other tag. */
	private tagMenu(): Menu {
		const menu = new Menu();
		menu.addItem((i) => i.setTitle("New tag").setIcon("plus").setChecked(this.tagIsNew).onClick(() => this.choose(null)));
		const here = this.applicableTags();
		const others = byName(this.host.plugin.store.tags.filter((t) => !here.includes(t)));
		const add = (t: Tag) => menu.addItem((i) => i.setTitle(t.name).setChecked(!this.tagIsNew && this.tagDraft.tag.id === t.id).onClick(() => this.choose(t.id)));
		if (here.length) {
			menu.addSeparator();
			menu.addItem((i) => i.setTitle("On these emails").setIsLabel(true));
			here.forEach(add);
		}
		if (others.length) {
			menu.addSeparator();
			menu.addItem((i) => i.setTitle("Other tags").setIsLabel(true));
			others.forEach(add);
		}
		return menu;
	}

	/** New task, then the tasks this email is on, then the others. A per-ID task is one entry; its IDs aren't. */
	private taskMenu(): Menu {
		const menu = new Menu();
		const d = this.draft;
		const tasks = this.host.plugin.store.tasks;
		menu.addItem((i) => i.setTitle("New task").setIcon("plus").setChecked(this.taskIsNew).onClick(() => this.choose(null)));
		const label = (t: Task) => (t.template ? `${t.title || "Untitled"} · per ID (${tasks.filter((x) => x.parentId === t.id).length})` : t.title || "Untitled");
		const seen = new Set<string>();
		const here: Task[] = [];
		for (const info of this.host.tasksHere()) {
			const t = info.parent ?? info.task;
			if (seen.has(t.id)) continue;
			seen.add(t.id);
			here.push(t);
		}
		if (!this.taskIsNew && !seen.has(d.id)) {
			seen.add(d.id);
			here.push(d);
		}
		const others = tasks.filter((t) => !t.parentId && !seen.has(t.id)).sort((a, b) => a.title.localeCompare(b.title));
		const add = (t: Task) => menu.addItem((i) => i.setTitle(label(t)).setChecked(!this.taskIsNew && d.id === t.id).onClick(() => this.choose(t.id)));
		if (here.length) {
			menu.addSeparator();
			menu.addItem((i) => i.setTitle("This email's tasks").setIsLabel(true));
			here.forEach(add);
		}
		if (others.length) {
			menu.addSeparator();
			menu.addItem((i) => i.setTitle("Other tasks").setIsLabel(true));
			others.slice(0, 30).forEach(add);
		}
		return menu;
	}

	/** A per-ID task: which of its IDs this email went to (or would start), under the name. */
	private renderIdLine(box: HTMLElement): void {
		const d = this.draft;
		if (this.kind !== "task" || !d.template) return;
		const e = this.host.current();
		const mine = this.host.tasksHere().find((i) => i.parent?.id === d.id);
		let text: string;
		if (mine) text = `This email: ${idTitle(mine.task, d)} · ${STATUS_LABEL[mine.state.status]}`;
		else {
			const labels = templateLabels(d, this.settings);
			const key = labels.length ? extractTaskIds(e.parsed.subject, e.parsed.body, labels)[0] : undefined;
			const n = this.host.plugin.store.tasks.filter((t) => t.parentId === d.id).length;
			text = key ? `This email ${this.reachCache?.here.has(e.record.id) ? "starts" : "would have"} ${templateChild(d, labels, key, e.parsed.subject).match}` : "No ID found in this email yet";
			if (n) text += ` · ${plural(n, "ID")} so far`;
		}
		box.createDiv({ cls: "ett-builder-idline", text });
	}

	private renderRow(box: HTMLElement, key: Section): void {
		const [n, title, help] = ROWS[key];
		const open = this.openSection === key;
		const row = box.createDiv({ cls: ["ett-brow", `ett-brow-${key}`, ...(open ? ["is-open"] : [])] });
		if (key !== "tag") this.dropTarget(row, (p) => (key === "progress" ? this.takeProgress(p, guessStatus(p.text)) : this.take(p, key === "id" ? "id" : "find")));
		const head = row.createEl("button", { cls: "ett-brow-head", attr: { type: "button", "aria-expanded": String(open), title: help } });
		head.createSpan({ cls: "ett-builder-step", text: String(n) });
		head.createSpan({ cls: "ett-brow-title", text: title });
		// Closed, the line says what's inside; open, the contents say it.
		if (!open) {
			const sum = head.createSpan({ cls: "ett-brow-sum" });
			this.renderSummary(sum, key);
			if (key === "id") this.linkMarks(sum, () => this.idSpecFocus(), false);
			if (key === "progress") this.linkMarks(sum, () => this.allProgressSpec(), false);
		}
		else head.createSpan({ cls: "ett-brow-sum" });
		setIcon(head.createSpan({ cls: "ett-brow-chev" }), open ? "chevron-down" : "chevron-right");
		head.addEventListener("click", () => {
			this.openSection = open ? null : key;
			this.host.changed();
		});
		if (!open) return;
		const body = row.createDiv({ cls: "ett-brow-body" });
		if (key === "find") this.renderFindBody(body);
		else if (key === "tag") this.renderTagChoiceBody(body);
		else if (key === "id") this.renderIdBody(body);
		else if (key === "progress") this.renderProgressBody(body);
		else if (key === "cats") this.renderCategoriesBody(body);
		else this.renderRequiresBody(body);
	}

	/** What a closed section holds, in a line. */
	private renderSummary(el: HTMLElement, key: Section): void {
		const d = this.draft;
		const muted = (text: string) => el.createSpan({ cls: "ett-muted", text });
		if (key === "find") {
			const groups = this.groups().filter((g) => g.length);
			groups.forEach((g, i) => {
				if (i) el.createSpan({ cls: "ett-sum-or", text: "or" });
				for (const c of g) {
					const part = el.createSpan({ cls: `ett-sum-part ett-cond-${c.strict === "field" ? "field" : c.field}` });
					part.createSpan({ cls: "ett-sum-where", text: c.strict === "field" ? "Body" : FIELD_NAMES[c.field] });
					part.createSpan({ text: conditionShort(c) });
				}
			});
			const conds = groups.flat();
			const rule = this.activeRule();
			const legacy = rule.anyOf.length + rule.senders.length + rule.domains.length;
			if (legacy) muted(`${conds.length ? "+ " : ""}${plural(legacy, "other filter")}`);
			if (!conds.length && !legacy) muted("Drop text here");
			return;
		}
		if (key === "tag") {
			const tag = this.chosenTag();
			if (!tag) {
				muted("Choose a tag");
				return;
			}
			const part = el.createSpan({ cls: "ett-sum-part" });
			setIcon(part.createSpan({ cls: "ett-sum-icon" }), "tag");
			part.createSpan({ text: tag.name });
			return;
		}
		if (key === "id") {
			const spec = d.template?.idSpec;
			if (spec) {
				el.createSpan({ text: `${shapeText(spec)} after “${spec.label}” in` });
				const where = el.createSpan({ cls: `ett-sum-part ett-cond-${spec.field === "any" ? "any" : spec.field}` });
				where.createSpan({ cls: "ett-sum-where", text: WHERE_NAME[spec.field] });
			} else muted(d.template ? "Pick the ID" : "Optional: one task per ID");
			return;
		}
		if (key === "cats") {
			const cats = this.tagCategories().filter((c) => this.tagDraft.memberOf.includes(c.id));
			for (const c of cats) {
				const part = el.createSpan({ cls: "ett-sum-part" });
				categoryIcon(part, c.color);
				part.createSpan({ text: c.name });
			}
			if (!cats.length) muted("No category");
			return;
		}
		if (key === "requires") {
			const req = this.host.plugin.store.tags.filter((t) => this.tagDraft.tag.requires.includes(t.id));
			if (req.length) el.createSpan({ text: req.map((t) => t.name).join(" or ") });
			else muted("Optional");
			return;
		}
		const fields = this.fields();
		for (const step of STATUS_STEPS) {
			const mine = fields.filter((f) => f.status === step.status);
			if (!mine.length) continue;
			const part = el.createSpan({ cls: "ett-sum-part" });
			part.createSpan({ cls: `ett-dot is-${step.status}` });
			part.createSpan({ text: mine.map(fieldText).join(", ") });
		}
		if (!fields.length) muted(d.statusRules ? "Own phrases" : this.parent()?.statusRules ? "Its task's phrases" : "Default phrases");
		const preview = this.previewStatuses();
		if (!preview.length) return;
		const strip = el.createSpan({ cls: "ett-sum-strip" });
		for (const p of preview) strip.createSpan({ cls: `ett-dot is-${p.status}${p.quiet ? " is-quiet" : ""}`, attr: { title: p.title } });
		strip.createSpan({ cls: "ett-sum-end", text: `→ ${STATUS_LABEL[preview[preview.length - 1].status]}` });
	}

	private renderFindBody(body: HTMLElement): void {
		const rule = this.activeRule();
		const groups = this.groups();
		const several = groups.length > 1;
		this.activeGroup = Math.min(this.activeGroup, groups.length - 1);
		groups.forEach((group, i) => {
			if (i) body.createDiv({ cls: "ett-cgroup-or", text: "or" });
			const active = several && i === this.activeGroup;
			const box = body.createDiv({ cls: ["ett-cgroup", ...(several ? ["is-boxed"] : []), ...(active ? ["is-active"] : [])] });
			if (several) {
				const head = box.createDiv({ cls: "ett-cgroup-head" });
				head.createSpan({ text: active ? `Set ${i + 1}: all of · adding here` : `Set ${i + 1}: all of` });
				if (i > 0) {
					this.clearButton(head, "Remove this set", () => {
						rule.orGroups = (rule.orGroups ?? []).filter((_, j) => j !== i - 1);
						this.activeGroup = Math.min(this.activeGroup, (rule.orGroups ?? []).length);
						this.touch("Remove a set");
					});
				}
				// Click a set to add to it.
				box.addEventListener("click", (e) => {
					if (this.activeGroup === i || (e.target as HTMLElement).closest("button, input, select")) return;
					this.activeGroup = i;
					this.host.changed();
				});
			}
			renderConditionTokens(
				box,
				group,
				() => this.touch("Change condition"),
				(c) => this.host.focusTerms(this.conditionSpec(c)),
				(c) => this.host.hoverTerms(c ? this.conditionSpec(c) : null),
			);
		});
		this.renderConditionInput(body, this.activeGroup, several);

		const links = body.createDiv({ cls: "ett-plinks" });
		const more = links.createEl("button", { cls: "ett-link-btn is-quiet", text: "Add another set (or)", attr: { type: "button", title: "Emails that match another set of conditions instead" } });
		more.addEventListener("click", () => this.addGroup());
		if (this.allConditions().length > 1) {
			this.clearLink(links, "Clear all", () => {
				rule.conditions = [];
				delete rule.orGroups;
				this.touch("Clear conditions");
			});
		}

		// "Status = Active" decides which emails belong, which is rarely what's meant (for a task).
		const conds = this.allConditions();
		const progressLike = this.kind === "task" ? conds.find((x) => x.strict === "field" && PROGRESS_LABEL.test(x.label ?? "")) : undefined;
		if (progressLike) {
			const hint = body.createDiv({ cls: "ett-builder-hint" });
			setIcon(hint.createSpan({ cls: "ett-builder-hint-icon" }), "lightbulb");
			hint.createSpan({ text: `“${conditionShort(progressLike)}” looks like progress. ` });
			const move = hint.createEl("button", { cls: "ett-link-btn is-accent", text: "Use it to mark the task open", attr: { type: "button" } });
			move.addEventListener("click", () => {
				this.undoStack.push({ ...this.base, label: "Move to Progress" });
				for (const g of this.groups()) {
					const at = g.indexOf(progressLike);
					if (at >= 0) g.splice(at, 1);
				}
				this.base = this.snapshot("");
				this.openSection = "progress";
				this.addField("open", progressLike.label ?? "", progressLike.value ?? "");
			});
		}

		const legacy = [...rule.anyOf.map((x) => `mentions “${x}”`), ...rule.senders.map((x) => `from ${x}`), ...rule.domains.map((x) => `from @${x}`), ...rule.noneOf.map((x) => `never “${x}”`)];
		if (legacy.length) body.createDiv({ cls: "ett-muted ett-builder-small", text: `Also: ${legacy.join(", ")} (change in the ${this.kind === "tag" ? "tag" : "task"} editor).` });
	}

	/** [Subject ▾] [text to find] [pipette]: type and press Enter, or pick from the email. */
	private renderConditionInput(box: HTMLElement, group: number, several = false): void {
		const row = box.createDiv({ cls: "ett-builder-type" });
		const where = row.createEl("select", { cls: "dropdown", attr: { "aria-label": "Where to look" } });
		for (const f of ["subject", "from", "to", "body", "any"] as ConditionField[]) where.createEl("option", { value: f, text: FIELD_NAMES[f] });
		where.value = this.typedField;
		where.addEventListener("change", () => (this.typedField = where.value as ConditionField));
		const input = row.createEl("input", { type: "text", attr: { placeholder: several ? `Text to find (set ${group + 1})` : "Text to find", "aria-label": "Text to find" } });
		input.addEventListener("keydown", (e) => {
			if (e.key !== "Enter" || !input.value.trim()) return;
			e.preventDefault();
			this.addCondition({ text: input.value, field: this.typedField }, group);
		});
		this.pickerButton(row, { section: "find", group });
	}

	/** The tags these emails have, to pick the one the task follows; its filter, to change it under Tag. */
	private renderTagChoiceBody(body: HTMLElement): void {
		const tags = this.applicableTags();
		const chosen = this.chosenTag();
		if (!tags.length) {
			body.createSpan({ cls: "ett-muted ett-builder-small", text: "None of these emails has a tag yet. " });
			const go = body.createEl("button", { cls: "ett-link-btn is-accent", text: "Build a tag first", attr: { type: "button" } });
			go.addEventListener("click", () => this.setKind("tag"));
			return;
		}
		const here = this.host.emails();
		const list = body.createDiv({ cls: "ett-tag-choices" });
		for (const t of tags) {
			const on = chosen?.id === t.id;
			const chip = list.createEl("button", { cls: ["ett-tag-pill", "is-toggle", ...(on ? ["is-on"] : [])], attr: { type: "button", "aria-pressed": String(on) } });
			const tick = chip.createSpan({ cls: "ett-pill-check" });
			if (on) setIcon(tick, "check");
			chip.createSpan({ text: t.name });
			chip.createSpan({ cls: "ett-pill-count", text: String(here.filter((e) => e.record.tags.includes(t.id)).length), attr: { title: "Emails here with this tag" } });
			chip.addEventListener("click", () => {
				this.draft.rule = { ...this.draft.rule, tagIds: [t.id] };
				if (!this.draft.title.trim()) this.draft.title = t.name;
				this.touch(`Tag “${t.name}”`);
			});
		}
		if (chosen) {
			const line = body.createDiv({ cls: "ett-muted ett-builder-small ett-tag-filter" });
			const groups = [chosen.rule.conditions ?? [], ...(chosen.rule.orGroups ?? [])].filter((g) => g.length);
			line.appendText(groups.length ? `Its filter: ${groups.map((g) => g.map((c) => `${FIELD_NAMES[c.strict === "field" ? "body" : c.field]} ${conditionShort(c)}`).join(" and ")).join(" or ")}. ` : "");
			const edit = line.createEl("button", { cls: "ett-link-btn is-accent", text: "Change the filter", attr: { type: "button" } });
			edit.addEventListener("click", () => {
				this.loadTag(chosen.id);
				this.setKind("tag");
				this.openSection = "find";
				this.host.changed();
			});
		}
	}

	private renderIdBody(body: HTMLElement): void {
		const d = this.draft;
		const src = this.idSource;
		const spec = d.template?.idSpec;
		// [Subject ▾] [text with the ID] [pipette]: then click the ID among its pieces.
		const row = body.createDiv({ cls: "ett-builder-type" });
		const where = row.createEl("select", { cls: "dropdown", attr: { "aria-label": "Where the ID is" } });
		for (const [v, t] of Object.entries(WHERE_NAME)) where.createEl("option", { value: v, text: t });
		where.value = spec?.field ?? src?.field ?? "subject";
		where.addEventListener("change", () => {
			const field = where.value as IdSpec["field"];
			if (src) src.field = field;
			if (spec) spec.field = field;
			this.touch("Where the ID is");
		});
		const input = row.createEl("input", { type: "text", value: src?.text ?? "", attr: { placeholder: "Text with the ID, e.g. ExampleDesk: 10482", "aria-label": "Text with the ID" } });
		input.addEventListener("keydown", (e) => {
			if (e.key !== "Enter" || !input.value.trim()) return;
			e.preventDefault();
			this.setIdSource({ text: input.value, field: where.value === "body" ? "body" : where.value === "any" ? "any" : "subject" });
		});
		this.pickerButton(row, { section: "id" });
		if (!src && !spec) return;
		const picker = body.createDiv({ cls: "ett-id-picker", attr: { role: "group", "aria-label": "Click the ID" } });
		if (src) {
			src.tokens.forEach((t, i) => {
				const role = i === src.idAt ? "is-id" : i < src.labelFrom ? "is-dropped" : src.idAt >= 0 && i < src.idAt ? "is-label" : src.idAt >= 0 ? "is-after" : "";
				const b = picker.createEl("button", { cls: ["ett-id-token", ...(role ? [role] : [])], text: t.text, attr: { type: "button" } });
				if (role === "is-id" || role === "is-label") this.linkMarks(b, () => this.idSpecFocus(), false);
				if (i > 0 && src.tokens[i - 1].start + src.tokens[i - 1].text.length < t.start) b.addClass("has-gap");
				b.title =
					i === src.idAt
						? "The ID"
						: src.idAt >= 0 && i < src.idAt
							? i < src.labelFrom
								? "Left out: click to put it back in the label"
								: "Label: click to start the label here instead"
							: "Click if this is the ID";
				b.addEventListener("click", () => {
					if (src.idAt >= 0 && i < src.idAt) {
						src.labelFrom = i === src.labelFrom && i + 1 < src.idAt ? i + 1 : i;
						this.applyIdSource();
					} else this.pickId(i);
				});
			});
			if (src.idAt < 0) picker.createSpan({ cls: "ett-muted ett-builder-small", text: "← click the ID" });
		} else if (spec) {
			picker.createSpan({ cls: "ett-id-token is-label", text: spec.label });
			picker.createSpan({ cls: "ett-id-token is-id", text: spec.shape === "digits" ? "#".repeat(spec.length ?? 3) : "A1".padEnd(spec.length ?? 3, "…") });
		}
		if (spec) this.renderIdOptions(body, spec);
	}

	/** In [Subject ▾] · [exactly 5 digits ▾] · finds ExampleDesk 10482, ExampleDesk 30551 */
	private renderIdOptions(body: HTMLElement, spec: IdSpec): void {
		const row = body.createDiv({ cls: "ett-id-options" });
		row.createSpan({ cls: "ett-muted", text: "ID is" });
		const shape = row.createEl("select", { cls: "dropdown", attr: { "aria-label": "What the ID looks like" } });
		const n = spec.length ?? (this.idSource && this.idSource.idAt >= 0 ? this.idSource.tokens[this.idSource.idAt].text.length : 0);
		const choices: [string, string][] = [];
		if (n) choices.push([`digits:${n}`, `exactly ${n} digits`]);
		choices.push(["digits:", "any digits"]);
		if (n) choices.push([`alnum:${n}`, `exactly ${n} letters or digits`]);
		choices.push(["alnum:", "letters and digits"]);
		for (const [v, t] of choices) shape.createEl("option", { value: v, text: t });
		shape.value = `${spec.shape}:${spec.length ?? ""}`;
		shape.addEventListener("change", () => {
			const [s, len] = shape.value.split(":");
			spec.shape = s as IdSpec["shape"];
			if (len) spec.length = Number(len);
			else delete spec.length;
			this.touch("What the ID looks like");
		});
		const examples = this.idExamples(spec);
		const ex = row.createSpan({ cls: "ett-id-examples", attr: { title: examples.length ? "IDs this finds in these emails and stored subjects" : "No IDs like this in these emails or stored subjects yet" } });
		ex.createSpan({ cls: "ett-muted", text: examples.length ? "finds" : "finds none yet" });
		for (const e of examples.slice(0, 3)) this.linkMarks(ex.createSpan({ cls: "ett-id-example", text: e, attr: { title: "Click to see it in the email" } }), () => this.idSpecFocus());
		if (examples.length > 3) ex.createSpan({ cls: "ett-muted", text: `+${examples.length - 3}` });
	}

	/**
	 * Open, Waiting and Done, each a line of what moves the task there: status fields (bold), its
	 * own phrases, and the inherited or default phrases folded away. Then one line to add more.
	 */
	private renderProgressBody(body: HTMLElement): void {
		const d = this.draft;
		const fields = this.fields();
		const rules = this.rules();
		const inherited = !d.statusRules;
		const parent = this.parent();
		for (const step of STATUS_STEPS) {
			const mine = fields.filter((f) => f.status === step.status);
			const phrases = rules[step.status];
			// Waiting is rare: shown only when this task says something about it.
			if (step.status === "waiting" && !mine.length && (inherited || !phrases.length)) continue;
			const line = body.createDiv({ cls: `ett-pline is-${step.status}` });
			const name = line.createSpan({ cls: "ett-pline-name", attr: { title: step.help } });
			name.createSpan({ cls: `ett-dot is-${step.status}` });
			name.createSpan({ text: step.name });
			const chips = line.createDiv({ cls: "ett-pline-chips" });
			for (const f of mine) {
				const chip = chips.createSpan({ cls: "ett-pchip is-field", attr: { title: "Only when this label has this whole value. Read when an email is imported. Click to see it in the email." } });
				chip.createSpan({ text: fieldText(f) });
				this.linkMarks(chip, () => this.progressSpec(f.status, "", f));
				this.chipRemove(chip, `Remove ${fieldText(f)}`, () => this.removeField(f));
			}
			if (!inherited) {
				for (const p of phrases) {
					const chip = chips.createSpan({ cls: "ett-pchip", text: `“${p}”`, attr: { title: "A phrase: counts anywhere in an email's new text. Click to see it in the email." } });
					this.linkMarks(chip, () => this.progressSpec(step.status, p));
					this.chipRemove(chip, `Remove “${p}”`, () => this.removePhrase(step.status, p));
				}
			} else if (phrases.length) {
				const showing = this.showDefaults.has(step.status);
				const toggle = chips.createEl("button", {
					cls: "ett-link-btn is-quiet",
					text: `${plural(phrases.length, parent?.statusRules ? "inherited phrase" : "default phrase")} ${showing ? "▾" : "▸"}`,
					attr: { type: "button", title: phrases.map((p) => `“${p}”`).join(", ") },
				});
				toggle.addEventListener("click", () => {
					if (showing) this.showDefaults.delete(step.status);
					else this.showDefaults.add(step.status);
					this.host.changed();
				});
				if (showing) {
					for (const p of phrases) {
						const chip = chips.createSpan({ cls: "ett-pchip is-inherited", text: `“${p}”` });
						this.linkMarks(chip, () => this.progressSpec(step.status, p));
						this.chipRemove(chip, `Stop using “${p}”`, () => this.removePhrase(step.status, p));
					}
				}
			}
			if (!mine.length && !phrases.length) chips.createSpan({ cls: "ett-muted", text: "Nothing yet" });
			else this.clearButton(line, `Clear ${step.name}`, () => this.clearStep(step.status));
		}
		const milestones = [...(parent?.milestones ?? []), ...d.milestones];
		if (milestones.length) {
			const line = body.createDiv({ cls: "ett-pline is-milestone" });
			const name = line.createSpan({ cls: "ett-pline-name", attr: { title: "Ticked off the first time an email says them" } });
			name.createSpan({ cls: "ett-dot is-milestone" });
			name.createSpan({ text: "Milestones" });
			const chips = line.createDiv({ cls: "ett-pline-chips" });
			for (const m of parent?.milestones ?? []) this.linkMarks(chips.createSpan({ cls: "ett-pchip is-inherited", text: `“${m}”`, attr: { title: "From its per-ID task" } }), () => this.progressSpec("milestone", m));
			for (const m of d.milestones) {
				const chip = chips.createSpan({ cls: "ett-pchip", text: `“${m}”` });
				this.linkMarks(chip, () => this.progressSpec("milestone", m));
				this.chipRemove(chip, `Remove “${m}”`, () => {
					d.milestones = d.milestones.filter((x) => x !== m);
					this.touch(`Remove “${m}”`);
				});
			}
			if (d.milestones.length) {
				this.clearButton(line, "Clear milestones", () => {
					d.milestones = [];
					this.touch("Clear milestones");
				});
			}
		}
		this.renderProgressInput(body, fields[0]?.label ?? "");
		const links = body.createDiv({ cls: "ett-plinks" });
		if (!inherited) {
			const reset = links.createEl("button", { cls: "ett-link-btn is-quiet", text: parent?.statusRules ? "Use its task's phrases again" : "Use the default phrases again", attr: { type: "button" } });
			reset.addEventListener("click", () => {
				d.statusRules = null;
				this.touch("Default phrases");
			});
		}
	}

	/** An eraser at the end of a line, emptying it. */
	private clearButton(parent: HTMLElement, label: string, onClick: () => void): void {
		const b = parent.createEl("button", { cls: "clickable-icon ett-clear-btn", attr: { type: "button", "aria-label": label, title: label } });
		setIcon(b, "eraser");
		b.addEventListener("click", onClick);
	}

	private clearLink(parent: HTMLElement, label: string, onClick: () => void): void {
		const b = parent.createEl("button", { cls: "ett-link-btn is-quiet", attr: { type: "button" } });
		setIcon(b.createSpan({ cls: "ett-clear-icon" }), "eraser");
		b.appendText(label);
		b.addEventListener("click", onClick);
	}

	// ── Tag sections ─────────────────────────────────────────────────────────

	/** Every category, with the ones made here. */
	private tagCategories(): Category[] {
		return byName([...this.host.plugin.store.categories, ...this.tagDraft.newCategories]);
	}

	/** Category chips to tick, and a box to make a new one. */
	private renderCategoriesBody(body: HTMLElement): void {
		const td = this.tagDraft;
		const all = this.tagCategories();
		const made = new Set(td.newCategories.map((c) => c.id));
		if (all.length) {
			const chips = tagChoices(body, all, td.memberOf, (ids) => {
				td.memberOf = ids;
				// Unticking a category made here drops it.
				td.newCategories = td.newCategories.filter((c) => ids.includes(c.id));
				this.touch("Categories");
			});
			chips.querySelectorAll<HTMLElement>(".ett-tag-pill").forEach((chip, i) => {
				const c = all[i];
				chip.insertBefore(categoryIcon(chip, c.color), chip.children[1] ?? null);
				if (made.has(c.id)) chip.createSpan({ cls: "ett-new-tag", text: "new" });
			});
		} else body.createDiv({ cls: "ett-muted ett-builder-small", text: "No categories yet." });
		const row = body.createDiv({ cls: "ett-builder-type" });
		const input = row.createEl("input", { type: "text", attr: { placeholder: "New category", "aria-label": "New category" } });
		const add = () => {
			const name = input.value.trim();
			if (!name) return;
			const existing = findNameClash(this.tagCategories(), "", name);
			if (existing) {
				if (!td.memberOf.includes(existing.id)) td.memberOf.push(existing.id);
			} else {
				const cat = { ...newCategory(this.tagCategories()), name };
				td.newCategories.push(cat);
				td.memberOf.push(cat.id);
			}
			this.touch(`Category ${name}`);
		};
		input.addEventListener("keydown", (e) => {
			if (e.key !== "Enter") return;
			e.preventDefault();
			add();
		});
		const b = row.createEl("button", { text: "Add", attr: { type: "button" } });
		b.addEventListener("click", add);
	}

	/** Tags the email must also have; none ticked tags every email the filter matches. */
	private renderRequiresBody(body: HTMLElement): void {
		const tag = this.tagDraft.tag;
		const others = byName(this.host.plugin.store.tags.filter((t) => t.id !== tag.id));
		if (!others.length) {
			body.createDiv({ cls: "ett-muted ett-builder-small", text: "No other tags yet." });
			return;
		}
		body.createDiv({ cls: "ett-muted ett-builder-small", text: "Tick tags to only tag emails that also have one of them." });
		tagChoices(body, others, tag.requires, (ids) => {
			tag.requires = ids;
			this.touch("Only when also tagged");
		});
	}

	private chipRemove(chip: HTMLElement, label: string, onClick: () => void): void {
		const x = chip.createEl("button", { cls: "ett-pchip-x", attr: { type: "button", "aria-label": label } });
		setIcon(x, "x");
		x.addEventListener("click", (e) => {
			e.stopPropagation();
			onClick();
		});
	}

	/** [Done ▾] [Status] = [Resolved] [Add]: a field with a label, a phrase without one. */
	private renderProgressInput(body: HTMLElement, labelInUse: string): void {
		const row = body.createDiv({ cls: "ett-padd" });
		const kind = row.createEl("select", { cls: "dropdown", attr: { "aria-label": "Which step" } });
		for (const [v, t] of [["open", "Open"], ["waiting", "Waiting"], ["done", "Done"], ["milestone", "Milestone"]] as const) kind.createEl("option", { value: v, text: t });
		kind.value = this.progressKind;
		const label = row.createEl("input", { type: "text", cls: "ett-padd-label", value: labelInUse, attr: { placeholder: "Label", "aria-label": "Label (leave empty for a phrase)" } });
		const eq = row.createSpan({ cls: "ett-padd-eq", text: "=" });
		const value = row.createEl("input", { type: "text", cls: "ett-padd-value", attr: { "aria-label": "Value or phrase" } });
		const sync = () => {
			const milestone = kind.value === "milestone";
			label.toggleClass("ett-hidden", milestone);
			eq.toggleClass("ett-hidden", milestone || !label.value.trim());
			value.placeholder = milestone ? "Milestone phrase" : label.value.trim() ? (kind.value === "done" ? "Resolved" : kind.value === "open" ? "Active" : "Waiting") : "Phrase, e.g. status resolved";
		};
		sync();
		kind.addEventListener("change", () => {
			this.progressKind = kind.value as ProgressKind;
			sync();
		});
		label.addEventListener("input", sync);
		const submit = () => {
			const v = value.value.trim();
			if (!v) return;
			const k = kind.value as ProgressKind;
			if (k === "milestone") {
				if (!addMilestone(this.draft, v)) new Notice("That milestone is there already.");
				this.touch("Add milestone");
			} else if (label.value.trim()) this.addField(k, label.value, v);
			else if (/[:|=]/.test(v)) {
				const pair = splitField(v);
				this.addField(k, pair.label, pair.value);
			} else this.addPhrase(k, v);
		};
		value.addEventListener("keydown", (e) => {
			if (e.key !== "Enter") return;
			e.preventDefault();
			submit();
		});
		const add = row.createEl("button", { text: "Add", attr: { type: "button" } });
		add.addEventListener("click", submit);
		this.pickerButton(row, { section: "progress" });
	}

	/** How the emails here move the task, oldest first: the status after each, and why. */
	private previewStatuses(): { status: TaskStatus; quiet: boolean; title: string }[] {
		const emails = [...this.host.emails()].sort((a, b) => a.record.date.localeCompare(b.record.date));
		const fields = this.fields();
		const rules = this.rules();
		const keys = new Set(fields.map((f) => fieldKey(f.label, f.value)));
		const phrases = [...rules.open, ...rules.waiting, ...rules.done];
		let status: TaskStatus = "open";
		return emails.map((e) => {
			const record = { ...e.record, fieldHits: detectFieldHits(parsedInput(e.parsed).fields ?? [], keys), statusPhrases: detectPhrases(e.parsed.subject, e.parsed.body, phrases) };
			const signal = signalFor(record, rules, fields);
			if (signal) status = signal.status;
			const when = formatDateTime(new Date(e.record.date));
			return { status, quiet: !signal, title: `${when}: ${signal ? `${STATUS_LABEL[status]} via “${signal.phrase}”` : `still ${STATUS_LABEL[status]}`}` };
		});
	}

	/** Lights up while highlighted text is dragged over it, and takes it on drop. */
	private dropTarget(el: HTMLElement, onTake: (p: Picked) => void): void {
		el.addClass("ett-drop-target");
		el.addEventListener("dragover", (e) => {
			if (!this.host.dragging() && !e.dataTransfer?.types.includes("text/plain")) return;
			e.preventDefault();
			if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
			el.addClass("is-over");
		});
		el.addEventListener("dragleave", (e) => {
			if (!el.contains(e.relatedTarget as Node | null)) el.removeClass("is-over");
		});
		el.addEventListener("drop", (e) => {
			e.preventDefault();
			el.removeClass("is-over");
			const p = this.host.dragging() ?? (e.dataTransfer?.getData("text/plain") ? { text: e.dataTransfer.getData("text/plain"), field: "any" as const } : null);
			if (p) onTake(p);
		});
	}

	/** The full task editor, for tags, due date and the rest. */
	private openEditor(): void {
		new TaskModal(this.host.plugin, this.draft, {
			isNew: this.isNew,
			onSaved: (id) => {
				this.isNew = false;
				this.dirty = false;
				this.draft.id = id;
				void this.afterSave();
			},
		}).open();
	}

	private renderFooter(box: HTMLElement): void {
		const row = box.createDiv({ cls: "ett-builder-buttons" });
		// What it takes, and why this email matched: one list.
		const reach = this.reachCache;
		const verb = this.kind === "tag" ? "Tags" : "Takes";
		const pill = row.createEl("button", { cls: "ett-builder-counts", attr: { type: "button", title: reach ? "Which emails it takes, and why this email matched" : "Why this email matched" } });
		pill.setText(
			reach
				? `${verb} ${reach.here.size} here · ${reach.earlier.length} earlier${reach.unknown.length ? ` · ${reach.unknown.length} unchecked` : ""} ▾`
				: `This email: ${plural(this.host.whyCount(), "match", "matches")} ▾`,
		);
		pill.addEventListener("click", () => this.toggleReach(pill));
		row.createDiv({ cls: "ett-builder-spacer" });
		const noun = this.kind === "tag" ? "tag" : "task";
		// A new tag with no conditions is one you put on by hand: creating it puts it on this email.
		const byHand = this.kind === "tag" && this.tagIsNew && !hasConditions(this.tagDraft.tag.rule);
		const save = row.createEl("button", {
			cls: "mod-cta",
			text: byHand ? "Create and tag this email" : this.isNew ? `Create ${noun}` : "Save",
			attr: { type: "button", title: byHand ? "No conditions: the tag goes on this email by hand. Add conditions to tag emails on their own." : this.dirty ? "Not saved yet" : "" },
		});
		save.toggleClass("is-dirty", this.dirty);
		save.addEventListener("click", () => void (this.kind === "tag" ? this.saveTag() : this.save()));
	}

	/** Which emails the draft takes, worked out at the last drawing. */
	reach(): Reach | null {
		return this.reachCache;
	}

	/** Emails here and earlier ones the draft would find; for one task per ID, the tasks saving would start. */
	private counts(): Reach {
		if (this.taskOnTag()) return this.withStarts(this.tagMembers());
		const d = this.draft;
		const { store } = this.host.plugin;
		const emails = this.host.emails();
		const hereIds = new Set(emails.map((e) => e.record.id));
		const labels = d.template ? templateLabels(d, store.taskSettings) : [];
		const here = emails.filter((e) => taskMatches(d, parsedInput(e.parsed)));
		const earlier: EmailRecord[] = [];
		const unknown: EmailRecord[] = [];
		for (const r of store.records) {
			if (hereIds.has(r.id) || !hasConditions(d.rule)) continue;
			const res = evaluateRule(d.rule, storedTaskInput(r), matchesFlexibly);
			if (!res.matched) continue;
			if (!res.unknown || r.taskHits.includes(d.id)) earlier.push(r);
			else unknown.push(r);
		}
		let starts: string[] = [];
		if (d.template && labels.length) {
			const matched = new Set([...here.map((e) => e.record.id), ...earlier.map((r) => r.id)]);
			const parsedById = new Map(emails.map((e) => [e.record.id, e.parsed]));
			const records = store.records.map((r) => {
				const p = parsedById.get(r.id);
				const found = p ? extractTaskIds(p.subject, p.body, labels) : r.subject ? extractTaskIds(r.subject, "", labels) : [];
				return { ...r, taskIds: mergeIds(r.taskIds, found), taskHits: matched.has(r.id) ? [d.id] : [] };
			});
			const others = store.tasks.filter((t) => t.id !== d.id);
			starts = spawnTemplateTasks([...others, d], records, store.taskSettings, new Date(), [d]).created.map((t) => t.title);
		}
		return { here: new Set(here.map((e) => e.record.id)), earlier, unknown, starts };
	}

	/** For one task per ID on a tag: the tasks saving would start, from the emails the tag takes. */
	private withStarts(reach: Reach): Reach {
		const d = this.draft;
		const { store } = this.host.plugin;
		const labels = d.template ? templateLabels(d, store.taskSettings) : [];
		if (!d.template || !labels.length) return reach;
		const matched = new Set([...reach.here, ...reach.earlier.map((r) => r.id)]);
		const parsedById = new Map(this.host.emails().map((e) => [e.record.id, e.parsed]));
		const records = store.records.map((r) => {
			const p = parsedById.get(r.id);
			const found = p ? extractTaskIds(p.subject, p.body, labels) : r.subject ? extractTaskIds(r.subject, "", labels) : [];
			return { ...r, taskIds: mergeIds(r.taskIds, found), taskHits: matched.has(r.id) ? [d.id] : [] };
		});
		const draft = { ...d, rule: { ...emptyRule(), tagIds: [this.chosenTag()?.id ?? ""] } };
		const others = store.tasks.filter((t) => t.id !== d.id);
		const starts = spawnTemplateTasks([...others, draft], records, store.taskSettings, new Date(), [draft]).created.map((t) => t.title);
		return { ...reach, starts };
	}

	/** The emails that have the chosen tag: here, and earlier. */
	private tagMembers(): Reach {
		const id = this.chosenTag()?.id ?? "";
		const emails = this.host.emails();
		const hereIds = new Set(emails.map((e) => e.record.id));
		const here = new Set(emails.filter((e) => e.record.tags.includes(id)).map((e) => e.record.id));
		const earlier = this.host.plugin.store.records.filter((r) => !hereIds.has(r.id) && r.tags.includes(id));
		return { here, earlier, unknown: [], starts: [] };
	}

	/** What the tag being built would tag: here (from the whole email), and earlier emails, with tags put on or taken off by hand. */
	private tagCounts(): Reach {
		const tag = this.tagDraft.tag;
		const { store } = this.host.plugin;
		const tags = [...store.tags.filter((t) => t.id !== tag.id), tag];
		const emails = this.host.emails();
		const hereIds = new Set(emails.map((e) => e.record.id));
		const here = new Set(emails.filter((e) => withHandTags(e.record, classify(tags, parsedInput(e.parsed)).tags).includes(tag.id)).map((e) => e.record.id));
		const earlier: EmailRecord[] = [];
		const unknown: EmailRecord[] = [];
		for (const r of store.records) {
			if (hereIds.has(r.id)) continue;
			if (withHandTags(r, classify(tags, inputFromRecord(r), filterTagsOf(r)).tags).includes(tag.id)) earlier.push(r);
			else if (handTag(r, tag.id) !== "removed") {
				const res = evaluateRule(tag.rule, inputFromRecord(r));
				if (res.matched && res.unknown) unknown.push(r);
			}
		}
		return { here, earlier, unknown, starts: [] };
	}

	/** The list behind the count: each email here (taken or not, and why), earlier ones, and tasks it starts. */
	private toggleReach(anchor: HTMLElement): void {
		if (this.reachPop?.isOpen) {
			this.reachPop.close();
			return;
		}
		const reach = this.reachCache;
		const pop = new Popover(anchor, "ett-reach-pop", () => {
			if (this.reachPop === pop) this.reachPop = null;
		});
		this.reachPop = pop;
		const el = pop.el;
		if (reach) this.renderReach(el, reach, pop);
		this.host.renderWhy(el.createDiv({ cls: "ett-reach-why-section" }));
		pop.place(anchor);
	}

	private renderReach(el: HTMLElement, reach: Reach, pop: Popover): void {
		const heading = (text: string) => el.createDiv({ cls: "ett-pop-heading", text });
		const emails = [...this.host.emails()].sort((a, b) => b.record.date.localeCompare(a.record.date));
		heading(`In this window: ${this.kind === "tag" ? "tags" : "takes"} ${reach.here.size} of ${emails.length}`);
		const list = el.createDiv({ cls: "ett-reach-list" });
		for (const e of emails) {
			const taken = reach.here.has(e.record.id);
			const row = list.createEl("button", { cls: ["ett-reach-row", taken ? "is-taken" : "is-skipped"], attr: { type: "button", title: "Show this email" } });
			setIcon(row.createSpan({ cls: "ett-reach-mark" }), taken ? "check" : "x");
			row.createSpan({ cls: "ett-reach-date", text: formatDateTime(new Date(e.record.date)) });
			row.createSpan({ cls: "ett-reach-subject", text: e.parsed.subject || "(no subject)" });
			if (!taken) row.createSpan({ cls: "ett-reach-why", text: this.missing(e) });
			row.addEventListener("click", () => {
				pop.close();
				this.host.show(e.record.id);
			});
		}
		if (reach.earlier.length) {
			heading(`Earlier emails: ${reach.earlier.length}`);
			const earlier = el.createDiv({ cls: "ett-reach-list" });
			for (const r of reach.earlier.slice(0, 5)) {
				const row = earlier.createDiv({ cls: "ett-reach-row is-taken" });
				row.createSpan({ cls: "ett-reach-date", text: formatDateTime(new Date(r.date)) });
				row.createSpan({ cls: "ett-reach-subject", text: r.subject ?? r.from });
			}
			if (reach.earlier.length > 5) earlier.createDiv({ cls: "ett-muted", text: `…and ${reach.earlier.length - 5} more` });
		}
		if (reach.unknown.length) {
			heading(`Can't be checked: ${reach.unknown.length}`);
			el.createDiv({ cls: "ett-muted ett-builder-small", text: "Earlier emails that might match, but a Body or To condition needs their text, which isn't stored. Import them again to check them." });
		}
		if (reach.starts.length) {
			heading(`Saving starts ${plural(reach.starts.length, "task")}`);
			const starts = el.createDiv({ cls: "ett-reach-list" });
			for (const t of reach.starts.slice(0, 8)) starts.createDiv({ cls: "ett-reach-row", text: t });
		}
	}

	/** What the draft does with an email here, in a few words; null while it has no conditions. */
	verdict(e: ImportedEmail): { taken: boolean; text: string } | null {
		const reach = this.reachCache;
		if (!reach) return null;
		if (this.kind === "tag") {
			const noun = this.tagIsNew ? "The new tag" : `The tag “${this.tagDraft.tag.name || "Untitled"}”`;
			return reach.here.has(e.record.id) ? { taken: true, text: `${noun} tags this email` } : { taken: false, text: `${noun} skips this email: ${this.missing(e)}` };
		}
		const noun = this.isNew ? "The new task" : `“${this.draft.title || "Untitled"}”`;
		if (!reach.here.has(e.record.id)) return { taken: false, text: `${noun} skips this email: ${this.missing(e)}` };
		if (!this.draft.template) return { taken: true, text: `${noun} takes this email` };
		const labels = templateLabels(this.draft, this.settings);
		const key = labels.length ? extractTaskIds(e.parsed.subject, e.parsed.body, labels)[0] : undefined;
		if (!key) return { taken: true, text: `${noun} takes this email, but finds no ID in it` };
		return { taken: true, text: `${noun} takes this email, for ${templateChild(this.draft, labels, key, e.parsed.subject).match}` };
	}

	/** Why the draft skips an email here: the conditions it fails, e.g. "From: helpdesk@example.test". */
	missing(e: ImportedEmail): string {
		if (this.kind === "task" && this.taskOnTag()) return `it isn't tagged “${this.chosenTag()?.name ?? "?"}”`;
		const input = parsedInput(e.parsed);
		let failed: Condition[] = [];
		for (const g of this.groups().filter((x) => x.length)) {
			const f = g.filter((c) => conditionMatches(c, input) === false);
			if (!failed.length || f.length < failed.length) failed = f;
		}
		if (failed.length) return `needs ${failed.map((c) => `${FIELD_NAMES[c.strict === "field" ? "body" : c.field]} ${conditionShort(c)}`).join(", ")}`;
		if (this.kind === "task" && this.taskOnTag()) return `it isn't tagged “${this.chosenTag()?.name ?? "?"}”`;
		if (this.kind === "tag" && this.tagDraft.tag.requires.length) return "it doesn't have one of the tags it needs";
		return "its other filters don't match";
	}

	/** IDs the spec finds in the emails here and in stored subjects, as tasks would be named. */
	private idExamples(spec: IdSpec): string[] {
		const anchor = labelAnchor(spec.label);
		const out = new Set<string>();
		const add = (keys: string[]) => keys.forEach((k) => out.add(`${anchor} ${splitIdKey(k).value}`.trim()));
		for (const e of this.host.emails()) add(extractTaskIds(e.parsed.subject, e.parsed.body, [spec]));
		for (const r of this.host.plugin.store.records) {
			if (out.size >= 6) break;
			if (r.subject) add(extractTaskIds(r.subject, "", [spec]));
		}
		return [...out].slice(0, 6);
	}

	private async save(): Promise<void> {
		const d = this.draft;
		const noun = "task";
		if (!d.title.trim()) {
			new Notice(`Give the ${noun} a name.`);
			return;
		}
		const onTag = this.taskOnTag();
		const tag = onTag ? this.chosenTag() : undefined;
		if (onTag && !tag) {
			new Notice("Choose the tag this task follows (or build one first).");
			return;
		}
		if (!onTag && this.allConditions().some((c) => (c.strict === "field" ? !c.label || !c.value : !c.text))) {
			new Notice("A condition is empty: fill it in or remove it.");
			return;
		}
		if (d.template && !templateLabels(d, this.settings).length) {
			new Notice("Click the ID in the task ID section, or switch to one task for every email.");
			return;
		}
		const { plugin } = this.host;
		if (!(await plugin.ensureUnlocked())) return;
		const before = new Map(plugin.store.tasks.map((t) => [t.id, t.parentId]));
		try {
			if (tag) d.rule = { ...emptyRule(), tagIds: [tag.id] };
			await plugin.saveTask(d);
		} catch {
			new Notice(`Couldn't save the ${noun}. Try again.`);
			return;
		}
		const created = this.isNew;
		this.isNew = false;
		this.dirty = false;
		await this.afterSave();
		// One notice: what was saved, and the IDs a per-ID task started or took in.
		const mine = plugin.store.tasks.filter((t) => t.parentId === d.id);
		const started = mine.filter((t) => !before.has(t.id));
		const adopted = mine.filter((t) => before.has(t.id) && before.get(t.id) !== d.id);
		let text = `${created ? "Created" : "Saved"} ${noun} “${d.title.trim()}”`;
		if (tag) text += ` on the tag “${tag.name}”`;
		if (started.length) text += ` and started ${plural(started.length, "ID")}: ${started.slice(0, 4).map((t) => idTitle(t, d)).join(", ")}${started.length > 4 ? "…" : ""}`;
		if (adopted.length) text += `${started.length ? "; " : " and "}took in ${adopted.map((t) => `“${t.title}”`).join(", ")}`;
		new Notice(`${text}.`, started.length || adopted.length ? 8000 : 4000);
	}

	/** Is the tag being built fit to save? Says why not. */
	private checkTag(): boolean {
		const { store } = this.host.plugin;
		const tag = this.tagDraft.tag;
		const name = tag.name.trim();
		if (!name) {
			new Notice("Give the tag a name.");
			return false;
		}
		const clash = findNameClash(store.tags, tag.id, name);
		if (clash) {
			new Notice(`There's already a tag called “${clash.name}”: rename this one, or pick that tag under Tag.`);
			return false;
		}
		// No conditions is fine: a tag you only put on emails by hand.
		if (this.groups().flat().some((c) => (c.strict === "field" ? !c.label || !c.value : !c.text))) {
			new Notice("A condition is empty: fill it in or remove it.");
			return false;
		}
		return true;
	}

	/** Save the tag and its categories; empty sets of conditions are dropped. */
	private async persistTag(): Promise<Tag> {
		const { plugin } = this.host;
		const { store } = plugin;
		const td = this.tagDraft;
		const tag: Tag = { ...structuredClone(td.tag), name: td.tag.name.trim() };
		const groups = (tag.rule.orGroups ?? []).filter((g) => g.length);
		if (!tag.rule.conditions?.length && groups.length) tag.rule.conditions = groups.shift();
		if (groups.length) tag.rule.orGroups = groups;
		else delete tag.rule.orGroups;
		const exists = store.tags.some((t) => t.id === tag.id);
		const tags = exists ? store.tags.map((t) => (t.id === tag.id ? tag : t)) : [...store.tags, tag];
		const member = new Set(td.memberOf);
		const categories = [...store.categories, ...td.newCategories.filter((c) => member.has(c.id))].map((c) => {
			const want = member.has(c.id);
			if (want === c.tagIds.includes(tag.id)) return c;
			return { ...c, tagIds: want ? [...c.tagIds, tag.id] : c.tagIds.filter((x) => x !== tag.id) };
		});
		await plugin.saveTags(tags, categories);
		td.newCategories = [];
		return tag;
	}

	/** Save the tag and its categories, then tag the emails here from their full text. */
	private async saveTag(): Promise<void> {
		const { plugin } = this.host;
		if (!this.checkTag()) return;
		if (!(await plugin.ensureUnlocked())) return;
		let tag: Tag;
		try {
			tag = await this.persistTag();
			await plugin.retagImported(this.host.emails(), true);
		} catch {
			new Notice("Couldn't save the tag. Try again.");
			return;
		}
		const created = this.tagIsNew;
		const cats = plugin.store.categories.filter((c) => c.tagIds.includes(tag.id)).map((c) => c.name);
		const where = cats.length ? ` in ${cats.join(", ")}` : "";
		// A new tag with no conditions goes on this email by hand.
		if (created && !hasConditions(tag.rule)) {
			await plugin.setHandTag(this.host.current().record, tag.id, true);
			new Notice(`Created tag “${tag.name}”${where} and put it on this email by hand. Use + next to Tags to put it on others.`);
		} else {
			const count = plugin.store.records.filter((r) => r.tags.includes(tag.id)).length;
			new Notice(`${created ? "Created" : "Saved"} tag “${tag.name}”${where}: on ${plural(count, "email")}.`);
		}
		this.loadTag(tag.id);
		this.host.changed();
	}

	/** The emails here are checked again in full: body and To conditions and status fields can only be read now. */
	private async afterSave(): Promise<void> {
		await this.host.plugin.retagImported(this.host.emails(), true);
		const saved = this.host.plugin.store.tasks.find((t) => t.id === this.draft.id);
		if (saved) {
			this.draft = structuredClone(saved);
			this.draft.rule.conditions ??= [];
		}
		this.resetHistory();
		this.host.changed();
	}
}
