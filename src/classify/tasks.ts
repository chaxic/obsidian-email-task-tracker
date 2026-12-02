import { DEFAULT_STATUS_RULES, emptyRule, type EmailRecord, type FieldPair, type StatusField, type StatusRules, type Task, type TaskSettings, type TaskStatus, type TagNotes } from "../types";
import { cleanFieldLabel, containsPhrase, evaluateRule, hasConditions, matchesFlexibly, normFieldLabel, normFieldValue, onlyTags, unique, type MatchInput } from "./rules";
import { inputFromRecord } from "./engine";
import { stripQuoted } from "../ingest/text";
import { cleanLabels, displayKey, labelText, normLabel, splitIdKey, threadSubject, type IdLabel } from "./taskIds";

const MAX_STORED_PHRASES = 20;

export interface TaskSignal {
	status: TaskStatus;
	/** The phrase, or for a status field "Status = Resolved". */
	phrase: string;
	/** Set when a status field gave the signal. */
	field?: boolean;
}

export interface TaskEvent {
	record: EmailRecord;
	signal: TaskSignal | null;
	milestones: string[];
	/** Set when this email changed the task's status. */
	change?: { from: TaskStatus; to: TaskStatus };
}

export interface TaskState {
	status: TaskStatus;
	/** auto = set by an email; manual = set by you; default = no signal yet. */
	source: "auto" | "manual" | "default";
	emailCount: number;
	opened: Date | null;
	lastActivity: Date | null;
	/** The email signal currently deciding the status (when source is auto). */
	lastSignal: (TaskSignal & { at: Date; record: EmailRecord }) | null;
	history: { status: TaskStatus; at: Date; phrase?: string; manual?: boolean }[];
	milestones: { phrase: string; reachedAt: Date | null }[];
	/** Emails oldest first, with what each one contributed. */
	events: TaskEvent[];
	/** The first email's subject without RE:/FW:, if subjects are stored. */
	title: string | null;
	/** When the task last became Done; null unless it is Done now. */
	resolvedAt: Date | null;
	/** Milliseconds spent in each status, from the first email until resolved (or now). */
	timeInStatus: Record<TaskStatus, number>;
	/** How often it went from Done back to Open or Waiting. */
	reopenCount: number;
}

/** The status phrases a task follows: its own, or the defaults. */
export function rulesFor(task: Pick<Task, "statusRules">, settings: TaskSettings): StatusRules {
	return task.statusRules ?? settings.statusRules;
}

/** Every phrase worth looking for at import: default and per-task status phrases, milestones, and the built-in defaults. */
export function allPhrases(settings: TaskSettings, tasks: Task[] = []): string[] {
	const out: string[] = [];
	for (const r of [DEFAULT_STATUS_RULES, settings.statusRules, ...tasks.map((t) => t.statusRules).filter((r): r is StatusRules => !!r)]) {
		out.push(...r.done, ...r.waiting, ...r.open);
	}
	for (const t of tasks) out.push(...t.milestones);
	return unique(out.map((p) => p.trim().toLowerCase()).filter(Boolean));
}

/** The key a status field is stored and compared by: "status=resolved". */
export function fieldKey(label: string, value: string): string {
	return `${normFieldLabel(label)}=${normFieldValue(value)}`;
}

/** "Status = Resolved". */
export function fieldText(f: Pick<StatusField, "label" | "value">): string {
	return `${f.label} = ${f.value}`;
}

/** Every status field worth looking for at import, as keys. */
export function allFieldKeys(tasks: Task[] = []): Set<string> {
	return new Set(tasks.flatMap((t) => (t.statusFields ?? []).map((f) => fieldKey(f.label, f.value))));
}

/** The status fields an email's label/value pairs hold, of the ones asked for. */
export function detectFieldHits(fields: FieldPair[], keys: Set<string>): string[] {
	if (!keys.size) return [];
	return unique(fields.map((f) => fieldKey(f.label, f.value)).filter((k) => keys.has(k))).slice(0, MAX_STORED_PHRASES);
}

/** Phrases present in the new part of an email (quoted history removed). */
export function detectPhrases(subject: string, body: string, phrases: string[]): string[] {
	const text = `${subject}\n${stripQuoted(body)}`;
	return phrases.filter((p) => containsPhrase(text, p)).slice(0, MAX_STORED_PHRASES);
}

/** Does a stored record contain this phrase? Checks phrases found at import, then stored text. */
function recordHas(record: EmailRecord, phrase: string, storedText: string): boolean {
	const p = phrase.trim().toLowerCase();
	return !!p && ((record.statusPhrases ?? []).includes(p) || containsPhrase(storedText, p));
}

/**
 * Does a stored email count as saying this phrase, as status and milestones see it? Phrases found
 * at import skip quoted history; the saved keywords come from the whole email.
 */
export function recordHasPhrase(record: EmailRecord, phrase: string): boolean {
	return recordHas(record, phrase, storedText(record));
}

function storedText(r: EmailRecord): string {
	return [r.subject ?? "", ...r.keywords, ...r.matchedKeywords].join("\n");
}

const TIE_ORDER: TaskStatus[] = ["open", "waiting", "done"];

/**
 * The status an email signals for a task. A status field (e.g. "Status" is "Resolved") wins over
 * any phrase. Otherwise the longest matching phrase wins, so "not resolved" beats "resolved"; on
 * a tie Open beats Waiting beats Done, so a task never closes by accident.
 */
export function signalFor(record: EmailRecord, rules: StatusRules, fields: StatusField[] = []): TaskSignal | null {
	const hits = record.fieldHits ?? [];
	if (hits.length) {
		for (const status of TIE_ORDER) {
			const f = fields.find((x) => x.status === status && hits.includes(fieldKey(x.label, x.value)));
			if (f) return { status, phrase: fieldText(f), field: true };
		}
	}
	const text = storedText(record);
	let best: TaskSignal | null = null;
	for (const status of TIE_ORDER) {
		for (const phrase of rules[status]) {
			if (!recordHas(record, phrase, text)) continue;
			if (!best || phrase.length > best.phrase.length) best = { status, phrase: phrase.trim().toLowerCase() };
		}
	}
	return best;
}

type StateSource = Partial<Pick<Task, "override" | "statusRules" | "statusFields" | "milestones">>;

/**
 * State of one task from its emails (any order). Status phrases come from the task, or the
 * defaults in the task settings; milestones and a status you set by hand come from the task.
 */
export function taskState(records: EmailRecord[], task: StateSource, settings: TaskSettings, now: Date = new Date()): TaskState {
	const rules = task.statusRules ?? settings.statusRules;
	const mine = [...records].sort((a, b) => a.date.localeCompare(b.date));
	const milestones = (task.milestones ?? []).map((phrase) => ({ phrase, reachedAt: null as Date | null }));

	let status: TaskStatus = "open";
	let lastSignal: TaskState["lastSignal"] = null;
	const history: TaskState["history"] = [];
	const events: TaskEvent[] = [];

	for (const r of mine) {
		const at = new Date(r.date);
		const text = storedText(r);
		const signal = signalFor(r, rules, task.statusFields);
		const reached: string[] = [];
		for (const m of milestones) {
			if (!m.reachedAt && recordHas(r, m.phrase, text)) {
				m.reachedAt = at;
				reached.push(m.phrase);
			}
		}
		const event: TaskEvent = { record: r, signal, milestones: reached };
		if (signal) {
			lastSignal = { ...signal, at, record: r };
			if (signal.status !== status) {
				history.push({ status: signal.status, at, phrase: signal.phrase });
				event.change = { from: status, to: signal.status };
			}
			status = signal.status;
		}
		events.push(event);
	}

	let source: TaskState["source"] = lastSignal ? "auto" : "default";
	const override = task.override;
	if (override) {
		const overrideAt = new Date(override.at);
		// A newer email signal takes over again; until then your choice holds.
		if (!lastSignal || lastSignal.at <= overrideAt) {
			history.push({ status: override.status, at: overrideAt, manual: true });
			history.sort((a, b) => a.at.getTime() - b.at.getTime());
			status = override.status;
			source = "manual";
		}
	}

	const opened = mine.length ? new Date(mine[0].date) : null;
	const timing = timingOf(opened, history, status, now);
	return {
		status,
		source,
		emailCount: mine.length,
		opened,
		lastActivity: mine.length ? new Date(mine[mine.length - 1].date) : null,
		lastSignal: source === "auto" ? lastSignal : null,
		history,
		milestones,
		events,
		title: mine[0]?.subject ? threadSubjectTitle(mine[0].subject) : null,
		...timing,
	};
}

/** The subject without RE:/FW:, keeping its original casing. */
export function threadSubjectTitle(subject: string): string {
	const plain = threadSubject(subject);
	const i = subject.toLowerCase().indexOf(plain);
	return i >= 0 && plain ? subject.slice(i, i + plain.length).trim() : subject.trim();
}

/** Time spent in each status, and when the task was resolved, from its status history. */
function timingOf(
	opened: Date | null,
	history: TaskState["history"],
	finalStatus: TaskStatus,
	now: Date,
): Pick<TaskState, "resolvedAt" | "timeInStatus" | "reopenCount"> {
	const timeInStatus: Record<TaskStatus, number> = { open: 0, waiting: 0, done: 0 };
	let reopenCount = 0;
	let resolvedAt: Date | null = null;
	if (!opened) return { resolvedAt, timeInStatus, reopenCount };
	let cur: TaskStatus = "open";
	let since = opened.getTime();
	for (const h of history) {
		if (h.status === cur) continue;
		const at = Math.max(since, h.at.getTime());
		timeInStatus[cur] += at - since;
		if (cur === "done") reopenCount++;
		if (h.status === "done") resolvedAt = new Date(at);
		cur = h.status;
		since = at;
	}
	if (cur !== "done") timeInStatus[cur] += Math.max(0, now.getTime() - since);
	if (finalStatus !== "done") resolvedAt = null;
	return { resolvedAt, timeInStatus, reopenCount };
}

// ── Which emails belong to which task ────────────────────────────────────

/**
 * Does the email match the task's filter? Terms match IDs loosely (see matchesFlexibly). For a
 * stored email, a condition that needs its body or recipients can't be checked: `hadHit` (whether
 * it matched at import) decides it then.
 */
export function taskMatches(task: Task, input: MatchInput, hadHit = false): boolean {
	if (!hasConditions(task.rule)) return false;
	const r = evaluateRule(task.rule, input, matchesFlexibly);
	return r.matched && (!r.unknown || hadHit);
}

/** Ids of the tasks whose filter the email matches; `previous` are its earlier hits, for what can't be checked again. */
export function hitsFor(tasks: Task[], input: MatchInput, previous: string[] = []): string[] {
	return tasks.filter((t) => taskMatches(t, input, previous.includes(t.id))).map((t) => t.id);
}

/** An ID key as text a filter can match, e.g. "job#:20120" → "job# 20120". */
export function idText(key: string): string {
	const { label, value } = splitIdKey(key);
	return `${label} ${value}`;
}

/**
 * What a stored email offers a task filter: subject, sender and keywords, plus the task IDs
 * found at import, so an ID that was only in the body still counts.
 */
export function storedTaskInput(record: EmailRecord): MatchInput {
	const input = inputFromRecord(record);
	return { ...input, body: [input.body, ...record.taskIds.map(idText)].join("\n"), tags: record.tags };
}

/**
 * Did the task's filter take this email? Its stored hit, or, for a task built on a tag, whether
 * the email has the tag now: such a task follows its tag, also when you tag an email by hand.
 */
export function filterTakes(task: Task, record: EmailRecord): boolean {
	if (record.taskHits.includes(task.id)) return true;
	return onlyTags(task.rule) && record.tags.some((t) => task.rule.tagIds!.includes(t));
}

/**
 * Check these tasks' filters again against stored emails, replacing their earlier hits.
 * Other tasks' hits are left alone. A condition on the body or recipients can't be checked
 * again, so an email keeps the hit it had at import if the rest of the filter still matches.
 */
export function recheckTaskHits(records: EmailRecord[], tasks: Task[]): void {
	const ids = new Set(tasks.map((t) => t.id));
	for (const r of records) {
		const kept = r.taskHits.filter((id) => !ids.has(id));
		r.taskHits = [...kept, ...hitsFor(tasks, storedTaskInput(r), r.taskHits)];
	}
}

/**
 * Each email's tasks; an email can be on several. A task has an email when you added it by
 * hand, or its filter matched and you haven't removed it. With replies on, an email also joins
 * the one task its subject thread belongs to; a thread shared by several tasks isn't guessed.
 */
export function assignTasks(all: Task[], records: EmailRecord[]): Map<string, Task[]> {
	// Templates own no emails: they only start tasks.
	const tasks = all.filter((t) => !t.template);
	const replies = new Map(tasks.map((t) => [t, effectiveTask(t, parentOf(t, all)).followReplies]));
	const out = new Map<string, Task[]>();
	const add = (id: string, t: Task) => {
		const list = out.get(id);
		if (!list) out.set(id, [t]);
		else if (!list.includes(t)) list.push(t);
	};
	const owners = new Map<string, Set<Task>>();
	const excluded = new Map(tasks.map((t) => [t, new Set(t.exclude)]));
	for (const t of tasks) {
		const include = new Set(t.include);
		for (const r of records) {
			if (!include.has(r.id) && (excluded.get(t)!.has(r.id) || !filterTakes(t, r))) continue;
			add(r.id, t);
			if (replies.get(t) && r.threadKey) {
				const set = owners.get(r.threadKey) ?? new Set<Task>();
				set.add(t);
				owners.set(r.threadKey, set);
			}
		}
	}
	for (const r of records) {
		const set = r.threadKey ? owners.get(r.threadKey) : undefined;
		if (set?.size !== 1) continue;
		const [t] = set;
		if (!excluded.get(t)!.has(r.id)) add(r.id, t);
	}
	return out;
}

/** The ID keys an email has for the labels in use. */
export function currentKeys(record: EmailRecord, labels: IdLabel[]): string[] {
	const norm = new Set(labels.map((l) => normLabel(labelText(l))));
	return record.taskIds.filter((k) => norm.has(splitIdKey(k).label));
}

/**
 * Tasks to start for emails with a task ID no task tracks yet (one per email: its first ID).
 * Emails already on a task start nothing.
 */
export function newIdTasks(tasks: Task[], records: EmailRecord[], settings: TaskSettings, now: Date = new Date()): Task[] {
	const labels = cleanLabels(settings.idLabels);
	if (!labels.length) return [];
	const all = [...tasks];
	const tracked = new Set(tasks.flatMap((t) => t.include));
	const out: Task[] = [];
	for (const r of records) {
		const keys = currentKeys(r, labels);
		if (!keys.length || tracked.has(r.id) || r.taskHits.some((id) => all.some((t) => t.id === id))) continue;
		const key = keys[0];
		const text = idText(key);
		if (all.some((t) => t.rule.anyOf.some((term) => matchesFlexibly(text, term)))) continue;
		const task = newTask(displayKey(labels, key), now, { rule: { ...emptyRule(), anyOf: [displayKey(labels, key)] } });
		all.push(task);
		out.push(task);
	}
	return out;
}

export function newTask(title: string, now: Date = new Date(), fields: Partial<Task> = {}): Task {
	return {
		id: `t-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
		title,
		createdAt: now.toISOString(),
		rule: emptyRule(),
		followReplies: true,
		include: [],
		exclude: [],
		tags: [],
		statusRules: null,
		milestones: [],
		notes: [],
		...fields,
	};
}

// ── Templates ────────────────────────────────────────────────────────────

/** The template a task belongs to, if it still exists. */
export function parentOf(task: Task, tasks: Task[]): Task | undefined {
	return task.parentId ? tasks.find((t) => t.id === task.parentId && t.template) : undefined;
}

/**
 * A task with what it takes from its template: its own status phrases or else the template's,
 * the template's milestones before its own, both sets of tags, and the template's replies setting.
 */
export function effectiveTask(task: Task, parent: Task | undefined): Task {
	if (!parent) return task;
	return {
		...task,
		statusRules: task.statusRules ?? parent.statusRules,
		statusFields: task.statusFields?.length ? task.statusFields : parent.statusFields,
		milestones: unique([...parent.milestones, ...task.milestones].map((m) => m.trim().toLowerCase())),
		tags: unique([...parent.tags, ...task.tags]),
		followReplies: parent.followReplies,
	};
}

/** The ID labels a template splits by: its ID spec, else its own labels, else the ones in the task settings. */
export function templateLabels(template: Task, settings: TaskSettings): IdLabel[] {
	const spec = template.template?.idSpec;
	if (spec) return cleanLabels([spec]);
	const own = template.template?.idLabels ?? [];
	return cleanLabels(own.length ? own : settings.idLabels);
}

/** Every ID label worth looking for at import: the task settings' and every template's. */
export function idLabelsFor(settings: TaskSettings, tasks: Task[] = []): IdLabel[] {
	const own = tasks.flatMap((t): IdLabel[] => (t.template?.idSpec ? [t.template.idSpec] : (t.template?.idLabels ?? [])));
	return cleanLabels<IdLabel>([...settings.idLabels, ...own]);
}

/** A new task drafted from one email: its IDs are what it looks for, and it holds the email. */
export function taskFromRecord(record: EmailRecord, settings: TaskSettings, now: Date = new Date()): Task {
	const labels = cleanLabels(settings.idLabels);
	const ids = currentKeys(record, labels).map((k) => displayKey(labels, k));
	const title = record.subject ? threadSubjectTitle(record.subject) : (ids[0] ?? "");
	return newTask(title || "New task", now, {
		rule: { ...emptyRule(), anyOf: ids },
		include: [record.id],
	});
}

export const MAX_SELECTION = 100;

/** Selected email text as a filter term or phrase: spacing collapsed, edge punctuation dropped. Null if empty or too long. */
export function cleanSelection(text: string): string | null {
	const t = text
		.replace(/\s+/g, " ")
		.replace(/^[\s"'“”‘’()[\]{}<>.,;:!?*•|-]+|[\s"'“”‘’()[\]{}<>.,;:!?*•|-]+$/gu, "")
		.trim();
	return t && t.length <= MAX_SELECTION ? t : null;
}

export type SelectionKind = "address" | "domain" | "text";

/**
 * What highlighted text is, for the right-click menu: an email address (also inside
 * "Name <address>"), a domain ("@example.com" or "mail.example.com"), or text. Returns the
 * address or domain on its own.
 */
export function selectionKind(term: string): { kind: SelectionKind; value: string } {
	const t = term.trim();
	// cleanSelection drops a trailing ">", so the closing bracket is optional.
	const inBrackets = /^[^<>]*<([^<>\s@]+@[^<>\s@]+\.[a-z]{2,})>?$/i.exec(t);
	if (inBrackets) return { kind: "address", value: inBrackets[1].toLowerCase() };
	if (/^[^\s@<>,;]+@[^\s@<>,;]+\.[a-z]{2,}$/i.test(t)) return { kind: "address", value: t.toLowerCase() };
	if (/^@?(?:[a-z0-9-]+\.)+[a-z]{2,}$/i.test(t)) return { kind: "domain", value: t.toLowerCase().replace(/^@/, "") };
	return { kind: "text", value: t };
}

/** An existing task whose filter already finds this term. */
export function taskTracking(tasks: Task[], term: string): Task | undefined {
	return tasks.find((t) => t.rule.anyOf.some((x) => matchesFlexibly(term, x) && matchesFlexibly(x, term)));
}

/**
 * Make the task move to `status` when an email says `phrase`. A task on the default phrases
 * gets its own copy, and that status then listens only to the new phrase: the defaults (e.g.
 * "completed") are what fired too early. The phrase leaves the task's other status lists.
 * Returns the default phrases it stopped using, if any.
 */
export function addStatusPhrase(task: Task, settings: TaskSettings, status: TaskStatus, phrase: string): string[] {
	const p = phrase.trim().toLowerCase();
	let dropped: string[] = [];
	if (!task.statusRules) {
		dropped = settings.statusRules[status].filter((x) => x.trim().toLowerCase() !== p);
		task.statusRules = { ...structuredClone(settings.statusRules), [status]: [] };
	}
	const rules = task.statusRules;
	for (const s of TIE_ORDER) rules[s] = rules[s].filter((x) => x.trim().toLowerCase() !== p);
	rules[status].push(p);
	return dropped;
}

/**
 * Make the task move to `status` when an email's `label` field says `value`. A task on the
 * default phrases gets its own copy with that status's phrases emptied, as with addStatusPhrase:
 * the defaults are what fired too early. The field leaves the task's other statuses. Returns the
 * default phrases it stopped using, if any.
 */
export function addStatusField(task: Task, base: StatusRules, status: TaskStatus, label: string, value: string): string[] {
	const key = fieldKey(label, value);
	let dropped: string[] = [];
	if (!task.statusRules) {
		dropped = [...base[status]];
		task.statusRules = { ...structuredClone(base), [status]: [] };
	}
	const others = (task.statusFields ?? []).filter((f) => fieldKey(f.label, f.value) !== key);
	task.statusFields = [...others, { status, label: cleanFieldLabel(label), value: value.trim() }].slice(0, 20);
	return dropped;
}

export function addMilestone(task: Task, phrase: string): boolean {
	const p = phrase.trim().toLowerCase();
	if (task.milestones.some((m) => m.trim().toLowerCase() === p)) return false;
	task.milestones.push(p);
	return true;
}

export interface TaskInfo {
	id: string;
	task: Task;
	/** The task with what it takes from its template (see effectiveTask); the task itself if it has none. */
	effective: Task;
	/** The template that started it. */
	parent?: Task;
	title: string;
	records: EmailRecord[];
	state: TaskState;
	/** Tag ids: every tag its emails have, plus the ones you gave the task. */
	tags: string[];
}

export interface TemplateInfo {
	id: string;
	task: Task;
	title: string;
	/** The tasks it started or adopted. */
	children: TaskInfo[];
	counts: Record<TaskStatus, number>;
}

export interface TaskIndex {
	/** Tasks that track emails (templates aren't among them). */
	tasks: TaskInfo[];
	templates: TemplateInfo[];
	byId: Map<string, TaskInfo>;
	/** The tasks each record is on. */
	ofRecord: Map<string, TaskInfo[]>;
}

/** Every task, worked out once per render. */
export function buildTaskIndex(tasks: Task[], records: EmailRecord[], settings: TaskSettings, now: Date = new Date()): TaskIndex {
	const assigned = assignTasks(tasks, records);
	const recordsOf = new Map<Task, EmailRecord[]>(tasks.map((t) => [t, []]));
	for (const r of records) for (const t of assigned.get(r.id) ?? []) recordsOf.get(t)!.push(r);
	const infos: TaskInfo[] = tasks
		.filter((task) => !task.template)
		.map((task) => {
			const recs = recordsOf.get(task)!;
			const parent = parentOf(task, tasks);
			const effective = effectiveTask(task, parent);
			const state = taskState(recs, effective, settings, now);
			const info: TaskInfo = {
				id: task.id,
				task,
				effective,
				title: task.title || state.title || "Untitled task",
				records: recs,
				state,
				tags: unique([...recs.flatMap((r) => r.tags), ...effective.tags]),
			};
			if (parent) info.parent = parent;
			return info;
		});
	const templates: TemplateInfo[] = tasks
		.filter((task) => task.template)
		.map((task) => {
			const children = infos.filter((i) => i.parent === task);
			const counts: Record<TaskStatus, number> = { open: 0, waiting: 0, done: 0 };
			for (const c of children) counts[c.state.status]++;
			return { id: task.id, task, title: task.title || "Untitled task", children, counts };
		});
	const byId = new Map(infos.map((t) => [t.id, t]));
	const ofRecord = new Map<string, TaskInfo[]>();
	for (const t of infos) {
		for (const r of t.records) {
			const list = ofRecord.get(r.id);
			if (list) list.push(t);
			else ofRecord.set(r.id, [t]);
		}
	}
	return { tasks: infos, templates, byId, ofRecord };
}

/** Notes on the task itself, then notes on its tags (each with the tag it came from). */
export function notesOf(task: TaskInfo, tagNotes: TagNotes[]): { path: string; tagId: string | null }[] {
	const out: { path: string; tagId: string | null }[] = task.task.notes.map((path) => ({ path, tagId: null }));
	for (const id of task.tags) {
		for (const path of tagNotes.find((n) => n.tagId === id)?.notes ?? []) out.push({ path, tagId: id });
	}
	return out;
}
