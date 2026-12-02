/**
 * Bringing stored data up to the current shape. Each older format is converted one step
 * at a time: the 0.4 category tree to tags and categories, then tasks kept on tags to
 * tasks of their own.
 */
import { randomUUID } from "crypto";
import { DEFAULT_STATUS_RULES, defaultTaskSettings, emptyRule, type Category, type EmailRecord, type StatusRules, type Tag, type TagNotes, type Task, type TaskSettings } from "../types";
import { hasConditions, unique } from "../classify/rules";
import { classify, hasHandTags, inputFromRecord } from "../classify/engine";
import { cleanLabels, displayKey, normLabel, splitIdKey, threadKeyOf } from "../classify/taskIds";
import { newTask } from "../classify/tasks";
import { OTHER_COLOR } from "../ui/charts";
import {
	isHexColor,
	isId,
	isObject,
	normalizeCategories,
	normalizeDue,
	normalizeOverride,
	normalizeRecords,
	normalizeStatusRules,
	normalizeTag,
	normalizeTagNotes,
	normalizeTaskSettings,
	normalizeTags,
	normalizeTasks,
	notePaths,
	pruneTaskHits,
	stringList,
} from "./validate";

export interface Payload {
	records: EmailRecord[];
	tags: Tag[];
	categories: Category[];
	tasks: Task[];
	taskSettings: TaskSettings;
	tagNotes: TagNotes[];
}

export interface MigrationNotes {
	/** A pre-0.5 category tree was turned into tags and categories. */
	tree: boolean;
	/** Task tags that had no filter of their own (their child categories brought the emails in). */
	emptyTaskTags: string[];
	/** Tasks kept from task tags, or null if there were none to convert. */
	tasks: number | null;
	/** Tasks from a 0.5 development build that now have a filter of their own, or null. */
	filters: number | null;
}

export interface MigrationResult extends Payload {
	/** How many tags, categories and records couldn't be read and were skipped. */
	dropped: number;
	/** Set when an older format was converted. */
	migrated: MigrationNotes | null;
}

export function emptyPayload(): Payload {
	return { records: [], tags: [], categories: [], tasks: [], taskSettings: defaultTaskSettings(), tagNotes: [] };
}

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/**
 * Bring stored data up to the current shape. Files with `taskSettings` are current;
 * others are converted, from a 0.4 category tree or from the 0.5 development format
 * where tasks were a tag setting.
 */
export function migrate(raw: Record<string, unknown>): MigrationResult {
	let out: MigrationResult;
	if (Array.isArray(raw.tags) && isObject(raw.taskSettings)) out = readCurrent(raw);
	else out = toTasks(Array.isArray(raw.tags) ? readTagFormat(raw) : readTree(raw));
	handTagsFromManual(list(raw.records), out);
	return out;
}

/**
 * Before 0.5, tagging an email by hand froze all its tags (`manual: true`). Now each tag is put
 * on or taken off by hand on its own: the tags it has now stay exactly the same, and the filters
 * keep working for the rest.
 */
function handTagsFromManual(rawRecords: unknown[], out: MigrationResult): void {
	const manual = new Set(rawRecords.filter((r) => isObject(r) && r.manual === true && isId(r.id)).map((r) => (r as { id: string }).id));
	if (!manual.size) return;
	for (const r of out.records) {
		if (!manual.has(r.id) || hasHandTags(r)) continue;
		const auto = classify(out.tags, inputFromRecord(r)).tags;
		const added = r.tags.filter((t) => !auto.includes(t));
		const removed = auto.filter((t) => !r.tags.includes(t));
		if (added.length) r.tagsAdded = added;
		if (removed.length) r.tagsRemoved = removed;
	}
}

/** Tasks from a 0.5 development build matched by ID keys and kept their threads. */
const isIdKeyTask = (t: unknown) => isObject(t) && ("idKeys" in t || "threads" in t) && !("rule" in t);

function readCurrent(raw: Record<string, unknown>): MigrationResult {
	const rawTags = list(raw.tags);
	const rawCategories = list(raw.categories);
	const rawRecords = list(raw.records);
	const tags = normalizeTags(rawTags);
	const tagIds = new Set(tags.map((t) => t.id));
	const categories = normalizeCategories(rawCategories, tagIds);
	const records = normalizeRecords(rawRecords, tagIds);
	const rawTasks = list(raw.tasks);
	const settings = isObject(raw.taskSettings) ? raw.taskSettings : {};
	const legacy = rawTasks.filter(isIdKeyTask).length;
	const tasks = normalizeTasks(legacy ? rawTasks.map((t) => (isIdKeyTask(t) ? withFilter(t as Record<string, unknown>, settings, records) : t)) : rawTasks, tagIds);
	pruneTaskHits(records, tasks);
	return {
		tags,
		categories,
		records,
		tasks,
		taskSettings: normalizeTaskSettings(settings),
		tagNotes: normalizeTagNotes(list(raw.tagNotes), tagIds),
		dropped: rawTags.length - tags.length + rawCategories.length - categories.length + rawRecords.length - records.length,
		migrated: legacy ? { tree: false, emptyTaskTags: [], tasks: null, filters: legacy } : null,
	};
}

/**
 * A 0.5 development-build task (matched by ID keys) gets a filter of its own: it mentions
 * its IDs. Emails that had those IDs are marked as matching, and the old global milestones
 * move onto the task.
 */
function withFilter(t: Record<string, unknown>, settings: Record<string, unknown>, records: EmailRecord[]): Record<string, unknown> {
	const { idKeys, threads, ...rest } = t;
	void threads;
	const keys = stringList(idKeys);
	const labels = cleanLabels(stringList(settings.idLabels));
	if (typeof rest.id === "string") {
		for (const r of records) if (r.taskIds.some((k) => keys.includes(k)) && !r.taskHits.includes(rest.id)) r.taskHits.push(rest.id);
	}
	return {
		...rest,
		rule: { ...emptyRule(), anyOf: keys.map((k) => displayKey(labels, k)) },
		followReplies: true,
		statusRules: null,
		milestones: stringList(settings.milestones),
	};
}

// ── The 0.5 development format: tasks on tags ─────────────────────────────

/** A tag as stored before tasks had their own list. */
interface LegacyTag extends Tag {
	/** Before 0.5, tags had colours; categories made from them keep theirs. */
	color: string;
	trackAsTask: boolean;
	statusRules: StatusRules;
	milestones: string[];
	taskIdLabels: string[];
}

/** What was set on one task (a whole tag, key "", or one ID within it). */
interface LegacyMeta {
	tagId: string;
	key: string;
	override?: Task["override"];
	due?: string;
	labels: string[];
	notes: string[];
}

interface LegacyData {
	tags: LegacyTag[];
	categories: Category[];
	records: EmailRecord[];
	/** Hand-moved emails: record id → (tag id → task key). */
	assigned: Map<string, Map<string, string>>;
	metas: LegacyMeta[];
	/** "tag:<id>" or "label:<name>" → note paths. */
	issueNotes: { group: string; notes: string[] }[];
	dropped: number;
	tree: { emptyTaskTags: string[] } | null;
}

function legacyTag(v: unknown): LegacyTag | null {
	const tag = normalizeTag(v);
	if (!tag || !isObject(v)) return null;
	return {
		...tag,
		color: isHexColor(v.color) ? v.color : OTHER_COLOR,
		trackAsTask: v.trackAsTask === true,
		statusRules: normalizeStatusRules(v.statusRules),
		milestones: stringList(v.milestones),
		taskIdLabels: cleanLabels(stringList(v.taskIdLabels)),
	};
}

/** 0.4 stored `categoryId` on task settings and hand-moved emails; 0.5 called it `tagId`. */
function refTagId(v: Record<string, unknown>): unknown {
	return "tagId" in v ? v.tagId : v.categoryId;
}

function legacyMeta(v: unknown): LegacyMeta | null {
	if (!isObject(v)) return null;
	const tagId = refTagId(v);
	if (!isId(tagId) || typeof v.key !== "string") return null;
	return {
		tagId,
		key: v.key,
		override: normalizeOverride(v.override),
		due: normalizeDue(v.due),
		labels: unique(stringList(v.labels).map((l) => l.trim()).filter(Boolean)),
		notes: notePaths(v.notes),
	};
}

/** Hand-moved emails from raw records, before normalizing drops the field. */
function readAssigned(rawRecords: unknown[]): Map<string, Map<string, string>> {
	const out = new Map<string, Map<string, string>>();
	for (const r of rawRecords) {
		if (!isObject(r) || !isId(r.id)) continue;
		for (const a of list(r.taskAssign)) {
			if (!isObject(a)) continue;
			const tagId = refTagId(a);
			if (!isId(tagId) || typeof a.key !== "string") continue;
			const m = out.get(r.id) ?? new Map<string, string>();
			m.set(tagId, a.key);
			out.set(r.id, m);
		}
	}
	return out;
}

function readIssueNotes(raw: unknown[]): { group: string; notes: string[] }[] {
	const out: { group: string; notes: string[] }[] = [];
	for (const v of raw) {
		if (!isObject(v) || typeof v.group !== "string") continue;
		const group = v.group.startsWith("cat:") ? `tag:${v.group.slice(4)}` : v.group;
		const notes = notePaths(v.notes);
		if (/^(tag|label):./.test(group) && notes.length) out.push({ group, notes });
	}
	return out;
}

/** Record fields older versions didn't have. */
function upgradeRecord(r: Record<string, unknown>, tags: string[] | null): Record<string, unknown> {
	const { categoryId, paths, status, due, statusChangedAt, taskAssign, ...rest } = r;
	void categoryId;
	void paths;
	void status;
	void due;
	void statusChangedAt;
	void taskAssign;
	return {
		...rest,
		...(tags ? { tags } : {}),
		threadKey: typeof rest.threadKey === "string" ? rest.threadKey : threadKeyOf(typeof rest.subject === "string" ? rest.subject : ""),
	};
}

function readTagFormat(raw: Record<string, unknown>): LegacyData {
	const rawTags = list(raw.tags);
	const rawCategories = list(raw.categories);
	const rawRecords = list(raw.records);
	const tags = uniqueTags(rawTags.map(legacyTag));
	const tagIds = new Set(tags.map((t) => t.id));
	const categories = normalizeCategories(rawCategories, tagIds);
	const records = normalizeRecords(
		rawRecords.map((r) => (isObject(r) ? upgradeRecord(r, null) : r)),
		tagIds,
	);
	return {
		tags,
		categories,
		records,
		assigned: readAssigned(rawRecords),
		metas: list(raw.tasks)
			.map(legacyMeta)
			.filter((m): m is LegacyMeta => m !== null && tagIds.has(m.tagId)),
		issueNotes: readIssueNotes(list(raw.issueNotes)),
		dropped: rawTags.length - tags.length + rawCategories.length - categories.length + rawRecords.length - records.length,
		tree: null,
	};
}

function uniqueTags(items: (LegacyTag | null)[]): LegacyTag[] {
	const normal = normalizeTags(items.filter((t): t is LegacyTag => t !== null));
	const byId = new Map(items.filter((t): t is LegacyTag => t !== null).map((t) => [t.id, t]));
	// normalizeTags drops duplicates and repairs `requires`; keep the legacy fields alongside.
	return normal.map((t) => ({ ...byId.get(t.id)!, requires: t.requires }));
}

// ── The 0.4 category tree ──────────────────────────────────────────────────

/**
 * A category tree (no `tags`) becomes tags and categories:
 * - a category with its own filter, a task, or no child categories becomes a tag (same id);
 * - a category with child categories becomes a category (same id) holding every tag below it,
 *   and itself if it also became a tag;
 * - a child under a parent with a filter gets "only when also tagged" with that parent, so the
 *   parent's filter still gates it;
 * - emails get every tag on their old routes; "cat:" issue groups become "tag:".
 * Older steps still run first: v1 parentId/categoryId, per-email status (dropped), and
 * 0.5.0-dev task status and due date on the category (moved to the task's settings).
 */
function readTree(raw: Record<string, unknown>): LegacyData {
	const rawRecords = list(raw.records);
	const rawCategories = list(raw.categories);
	const metas = list(raw.tasks)
		.map(legacyMeta)
		.filter((m): m is LegacyMeta => m !== null);
	const nodes: { tag: LegacyTag; parentIds: string[]; v1Parent: string | null }[] = [];
	const seen = new Set<string>();
	for (const c of rawCategories) {
		const tag = legacyTag(c);
		if (!tag || !isObject(c) || seen.has(tag.id)) continue;
		seen.add(tag.id);
		const v1Parent = typeof c.parentId === "string" && c.parentId ? c.parentId : null;
		const parentIds = Array.isArray(c.parentIds) ? stringList(c.parentIds) : v1Parent ? [v1Parent] : [];
		if ((c.due || c.override) && !metas.some((m) => m.tagId === tag.id && m.key === "")) {
			metas.push({ tagId: tag.id, key: "", due: normalizeDue(c.due), override: normalizeOverride(c.override), labels: [], notes: [] });
		}
		nodes.push({ tag, parentIds, v1Parent });
	}
	for (const n of nodes) n.parentIds = unique(n.parentIds).filter((p) => p !== n.tag.id && seen.has(p));

	const byId = new Map(nodes.map((n) => [n.tag.id, n]));
	const childrenOf = (id: string) => nodes.filter((n) => n.parentIds.includes(id));
	const gates = (n: (typeof nodes)[number]) => hasConditions(n.tag.rule);
	const isTag = (n: (typeof nodes)[number]) => gates(n) || n.tag.trackAsTask || childrenOf(n.tag.id).length === 0;

	/** The nearest ancestor with a filter on each route; null if some route has none (nothing gates it there). */
	const nearestGates = (id: string, chain: string[]): string[] | null => {
		const n = byId.get(id);
		if (!n || !n.parentIds.length) return null;
		const out: string[] = [];
		let routes = 0;
		for (const p of n.parentIds) {
			const parent = byId.get(p);
			if (!parent || chain.includes(p)) continue;
			routes++;
			if (gates(parent)) out.push(p);
			else {
				const up = nearestGates(p, [...chain, id]);
				if (up === null) return null;
				out.push(...up);
			}
		}
		return routes ? unique(out) : null;
	};
	const below = (id: string): Set<string> => {
		const out = new Set<string>();
		const stack = [id];
		while (stack.length) {
			for (const c of childrenOf(stack.pop()!)) {
				if (c.tag.id === id || out.has(c.tag.id)) continue;
				out.add(c.tag.id);
				stack.push(c.tag.id);
			}
		}
		return out;
	};

	const tags: LegacyTag[] = nodes.filter(isTag).map((n) => ({ ...n.tag, requires: nearestGates(n.tag.id, []) ?? [] }));
	const tagIds = new Set(tags.map((t) => t.id));
	const categories: Category[] = nodes
		.filter((n) => childrenOf(n.tag.id).length > 0)
		.map((n) => ({
			id: n.tag.id,
			name: n.tag.name,
			color: n.tag.color,
			tagIds: [...(tagIds.has(n.tag.id) ? [n.tag.id] : []), ...[...below(n.tag.id)].filter((id) => tagIds.has(id))],
		}));
	const emptyTaskTags = nodes.filter((n) => n.tag.trackAsTask && !gates(n) && childrenOf(n.tag.id).length > 0).map((n) => n.tag.name);

	const chainTo = (id: string): string[] => {
		const path: string[] = [];
		let cur: string | null | undefined = id;
		while (cur && !path.includes(cur) && path.length < 16) {
			path.unshift(cur);
			cur = byId.get(cur)?.v1Parent;
		}
		return path;
	};
	const records = normalizeRecords(
		rawRecords.map((r) => {
			if (!isObject(r)) return r;
			const paths: unknown[] = Array.isArray(r.paths) ? r.paths : typeof r.categoryId === "string" && r.categoryId ? [chainTo(r.categoryId)] : [];
			const ids = unique(paths.flatMap((p) => stringList(p)).filter((id) => tagIds.has(id)));
			return upgradeRecord(r, ids);
		}),
		tagIds,
	);

	return {
		tags,
		categories: normalizeCategories(categories, tagIds),
		records,
		assigned: readAssigned(rawRecords),
		metas: metas.filter((m) => tagIds.has(m.tagId)),
		issueNotes: readIssueNotes(list(raw.issueNotes)).filter((n) => !n.group.startsWith("tag:") || tagIds.has(n.group.slice(4))),
		dropped: rawCategories.length - nodes.length + rawRecords.length - records.length,
		tree: nodes.length || rawRecords.length ? { emptyTaskTags } : null,
	};
}

// ── Tasks of their own ─────────────────────────────────────────────────────

/**
 * Tasks kept on tags become tasks of their own:
 * - a task tag with no ID labels becomes one task holding its emails (replies keep joining);
 * - a task tag split by ID becomes one task per ID, whose filter mentions that ID; emails you
 *   moved by hand go with it, and emails with no ID simply keep their tags;
 * - status phrases and ID labels from task tags become the defaults in the task settings;
 *   each tag's milestones go to its tasks;
 * - issue labels become tags (or the tag of the same name), and notes on issues become notes on tags.
 */
function toTasks(d: LegacyData): MigrationResult {
	const tracked = d.tags.filter((t) => t.trackAsTask);
	const tags: Tag[] = d.tags.map(({ id, name, rule, requires }) => ({ id, name, rule, requires }));
	const settings = mergedSettings(tracked);
	const now = new Date();

	// Issue labels → tags, created where no tag has the name.
	const byName = new Map(tags.map((t) => [t.name.toLowerCase(), t.id]));
	const tagFor = (label: string): string => {
		const key = label.toLowerCase();
		let id = byName.get(key);
		if (!id) {
			id = randomUUID();
			tags.push({ id, name: label, rule: emptyRule(), requires: [] });
			byName.set(key, id);
		}
		return id;
	};
	const metaOf = (tagId: string, key: string) => d.metas.find((m) => m.tagId === tagId && m.key === key);
	const withMeta = (task: Task, meta: LegacyMeta | undefined): Task => {
		if (!meta) return task;
		if (meta.override) task.override = meta.override;
		if (meta.due) task.due = meta.due;
		task.notes = [...meta.notes];
		task.tags = unique(meta.labels.map(tagFor));
		return task;
	};

	const tasks: Task[] = [];
	for (const tag of tracked) {
		const mine = d.records.filter((r) => r.tags.includes(tag.id));
		const labels = new Set(tag.taskIdLabels.map(normLabel));
		const milestones = unique(tag.milestones.map((m) => m.trim()).filter(Boolean));
		if (!labels.size) {
			const task = newTask(tag.name, now, { include: mine.map((r) => r.id), milestones });
			tasks.push(withMeta(task, metaOf(tag.id, "")));
			continue;
		}
		const keyOf = (r: EmailRecord): string | null => d.assigned.get(r.id)?.get(tag.id) ?? r.taskIds.find((k) => labels.has(splitIdKey(k).label)) ?? null;
		const byKey = new Map<string, string[]>();
		for (const r of mine) {
			const key = keyOf(r);
			if (!key) continue;
			const ids = byKey.get(key) ?? [];
			// Only emails moved by hand need listing: the rest join by their ID.
			if (d.assigned.get(r.id)?.get(tag.id) === key) ids.push(r.id);
			byKey.set(key, ids);
		}
		const taskOfKey = new Map<string, Task>();
		for (const [key, include] of byKey) {
			const name = displayKey(tag.taskIdLabels, key);
			const task = newTask(name, now, { rule: { ...emptyRule(), anyOf: [name] }, include, milestones });
			for (const r of d.records) if (r.taskIds.includes(key)) r.taskHits.push(task.id);
			taskOfKey.set(key, task);
			tasks.push(withMeta(task, metaOf(tag.id, key)));
		}
		// An email you moved to another ID stays off the task its own ID would put it on.
		for (const r of mine) {
			const moved = d.assigned.get(r.id)?.get(tag.id);
			const own = r.taskIds.find((k) => labels.has(splitIdKey(k).label));
			const ownTask = own ? taskOfKey.get(own) : undefined;
			if (moved !== undefined && own && own !== moved && ownTask) ownTask.exclude.push(r.id);
		}
	}

	const notes = new Map<string, string[]>();
	for (const n of d.issueNotes) {
		const tagId = n.group.startsWith("tag:") ? n.group.slice(4) : tagFor(n.group.slice(6));
		notes.set(tagId, unique([...(notes.get(tagId) ?? []), ...n.notes]));
	}
	const tagIds = new Set(tags.map((t) => t.id));
	const converted = tracked.length > 0 || d.metas.length > 0 || d.issueNotes.length > 0;
	return {
		tags,
		categories: d.categories,
		records: d.records,
		tasks: normalizeTasks(tasks, tagIds),
		taskSettings: settings,
		tagNotes: normalizeTagNotes(
			[...notes].map(([tagId, paths]) => ({ tagId, notes: paths })),
			tagIds,
		),
		dropped: d.dropped,
		migrated:
			d.tree || converted
				? { tree: d.tree !== null, emptyTaskTags: d.tree?.emptyTaskTags ?? [], tasks: converted ? tasks.length : null, filters: null }
				: null,
	};
}

/** One set of task settings from every task tag's own. */
function mergedSettings(tracked: LegacyTag[]): TaskSettings {
	if (!tracked.length) return defaultTaskSettings();
	const merge = (pick: (r: StatusRules) => string[]) => {
		const seen = new Set<string>();
		const out: string[] = [];
		for (const t of tracked) {
			for (const p of pick(t.statusRules)) {
				const k = p.trim().toLowerCase();
				if (k && !seen.has(k)) {
					seen.add(k);
					out.push(p.trim());
				}
			}
		}
		return out;
	};
	const rules = { done: merge((r) => r.done), waiting: merge((r) => r.waiting), open: merge((r) => r.open) };
	const empty = !rules.done.length && !rules.waiting.length && !rules.open.length;
	return {
		idLabels: cleanLabels(tracked.flatMap((t) => t.taskIdLabels)).slice(0, 10),
		statusRules: empty ? structuredClone(DEFAULT_STATUS_RULES) : rules,
	};
}
