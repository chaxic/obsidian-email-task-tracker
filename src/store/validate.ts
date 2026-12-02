/**
 * Checks for data read from disk. data.json and records.json can be edited by
 * hand, replaced by a sync conflict or written by another version of the plugin,
 * so nothing read from them is trusted as-is. Colours matter most: they end up
 * in CSS and SVG, where anything but a plain hex value could load a remote resource.
 */
import {
	DEFAULT_PANELS,
	DEFAULT_SETTINGS,
	DEFAULT_STATUS_RULES,
	PANEL_TYPE_IDS,
	defaultPresets,
	defaultTaskSettings,
	emptyRule,
	type Category,
	type ChartPreset,
	type Condition,
	type EmailRecord,
	type IdSpec,
	type MatchField,
	type PanelConfig,
	type PanelType,
	type Rule,
	type StatusField,
	type StatusRules,
	type Tag,
	type TagNotes,
	type Task,
	type TaskSettings,
	type TaskStatus,
	type TrackerSettings,
} from "../types";
import { OTHER_COLOR } from "../ui/charts";
import { cleanLabels } from "../classify/taskIds";
import { cleanFieldLabel, normFieldLabel, normFieldValue } from "../classify/rules";

const MATCH_FIELDS: MatchField[] = ["subject", "body", "from"];
const STATUSES: TaskStatus[] = ["open", "waiting", "done"];

export function isObject(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function stringList(v: unknown): string[] {
	return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

export function isHexColor(v: unknown): v is string {
	return typeof v === "string" && /^#(?:[0-9a-f]{3}){1,2}$/i.test(v);
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const bool = (v: unknown, fallback: boolean): boolean => (typeof v === "boolean" ? v : fallback);
/** Ids were joined with "/" to key category paths before 0.5.0, so they can't contain one. */
export const isId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && !v.includes("/");

function normalizeRule(v: unknown): Rule {
	const r = isObject(v) ? v : {};
	return {
		anyOf: stringList(r.anyOf),
		allOf: stringList(r.allOf),
		noneOf: stringList(r.noneOf),
		senders: stringList(r.senders),
		domains: stringList(r.domains),
		fields: Array.isArray(r.fields)
			? stringList(r.fields).filter((f): f is MatchField => MATCH_FIELDS.includes(f as MatchField))
			: emptyRule().fields,
		...(Array.isArray(r.conditions) ? { conditions: normalizeConditions(r.conditions) } : {}),
		...orGroupsOf(r.orGroups),
		...(Array.isArray(r.tagIds) ? { tagIds: [...new Set(stringList(r.tagIds).filter(isId))].slice(0, 10) } : {}),
	};
}

/** Alternative sets of conditions: well-formed, not empty, at most 5. */
function orGroupsOf(v: unknown): { orGroups?: Condition[][] } {
	if (!Array.isArray(v)) return {};
	const groups = v.filter(Array.isArray).map((g: unknown[]) => normalizeConditions(g)).filter((g) => g.length).slice(0, 5);
	return groups.length ? { orGroups: groups } : {};
}

const CONDITION_FIELDS: Condition["field"][] = ["subject", "from", "to", "body", "any"];
const STRICTNESS: Condition["strict"][] = ["loose", "exact", "field"];
const MAX_CONDITION_TEXT = 100;

const shortText = (v: unknown): string | null => {
	const t = str(v)?.trim();
	return t && t.length <= MAX_CONDITION_TEXT ? t : null;
};

/** Well-formed conditions, at most 20. A field condition needs a label and a value, and only looks in the body. */
export function normalizeConditions(raw: unknown[]): Condition[] {
	const out: Condition[] = [];
	for (const v of raw) {
		if (!isObject(v) || out.length >= 20) continue;
		const field = CONDITION_FIELDS.find((f) => f === v.field);
		const strict = STRICTNESS.find((s) => s === v.strict);
		if (!field || !strict) continue;
		if (strict === "field") {
			const label = shortText(cleanFieldLabel(str(v.label) ?? ""));
			const value = shortText(v.value);
			if (!label || !value || field !== "body") continue;
			out.push({ field, strict, text: `${label}: ${value}`, label, value });
			continue;
		}
		const text = shortText(v.text);
		if (text) out.push({ field, strict, text });
	}
	return out;
}

/** A template's ID spec, or undefined if it isn't usable. */
export function normalizeIdSpec(v: unknown): IdSpec | undefined {
	if (!isObject(v)) return undefined;
	const label = shortText(v.label);
	const field = (["subject", "body", "any"] as const).find((f) => f === v.field);
	const shape = (["digits", "alnum"] as const).find((s) => s === v.shape);
	if (!label || !field || !shape) return undefined;
	const spec: IdSpec = { label, field, shape };
	if (typeof v.length === "number" && Number.isInteger(v.length) && v.length >= 1 && v.length <= 30) spec.length = v.length;
	return spec;
}

const phrases = (v: unknown): string[] => [...new Set(stringList(v).map((p) => p.trim()).filter(Boolean))].slice(0, 50);

export function normalizeStatusRules(v: unknown): StatusRules {
	if (!isObject(v)) return structuredClone(DEFAULT_STATUS_RULES);
	return { done: phrases(v.done), waiting: phrases(v.waiting), open: phrases(v.open) };
}

/** A tag, or a pre-0.5.0 category read as one (its parentIds and task fields are ignored here). */
export function normalizeTag(v: unknown): Tag | null {
	if (!isObject(v) || !isId(v.id) || typeof v.name !== "string" || !v.name.trim()) return null;
	return {
		id: v.id,
		name: v.name.trim(),
		rule: normalizeRule(v.rule),
		requires: stringList(v.requires),
	};
}

function uniqueById<T extends { id: string }>(items: (T | null)[]): T[] {
	const out: T[] = [];
	const seen = new Set<string>();
	for (const i of items) {
		if (i && !seen.has(i.id)) {
			seen.add(i.id);
			out.push(i);
		}
	}
	return out;
}

/** Well-formed tags only, without duplicate ids or "only when also tagged" links to tags that don't exist. */
export function normalizeTags(raw: unknown[]): Tag[] {
	const out = uniqueById(raw.map(normalizeTag));
	const ids = new Set(out.map((t) => t.id));
	for (const t of out) t.requires = [...new Set(t.requires)].filter((r) => r !== t.id && ids.has(r));
	return out;
}

function normalizeCategory(v: unknown): Category | null {
	if (!isObject(v) || !isId(v.id) || typeof v.name !== "string" || !v.name.trim()) return null;
	return { id: v.id, name: v.name.trim(), color: isHexColor(v.color) ? v.color : OTHER_COLOR, tagIds: stringList(v.tagIds) };
}

/** Well-formed categories only, without duplicate ids or tags that don't exist. */
export function normalizeCategories(raw: unknown[], tagIds: Set<string>): Category[] {
	const out = uniqueById(raw.map(normalizeCategory));
	for (const c of out) c.tagIds = [...new Set(c.tagIds)].filter((id) => tagIds.has(id));
	return out;
}

function normalizeRecord(v: unknown): EmailRecord | null {
	if (!isObject(v) || !isId(v.id) || typeof v.date !== "string" || isNaN(Date.parse(v.date))) return null;
	const from = str(v.from) ?? "";
	return {
		id: v.id,
		fingerprint: str(v.fingerprint) ?? "",
		messageId: str(v.messageId),
		subject: str(v.subject),
		from,
		fromDomain: str(v.fromDomain) ?? from.slice(from.lastIndexOf("@") + 1).toLowerCase(),
		date: v.date,
		importedAt: str(v.importedAt) ?? v.date,
		source: v.source === "msg" ? "msg" : "eml",
		tags: [...new Set(stringList(v.tags).filter(isId))],
		...handTagsOf(v),
		matchedKeywords: stringList(v.matchedKeywords),
		keywords: stringList(v.keywords),
		statusPhrases: stringList(v.statusPhrases),
		taskIds: stringList(v.taskIds).filter((k) => k.length <= 80).slice(0, 5),
		threadKey: /^[0-9a-f]{0,64}$/.test(str(v.threadKey) ?? "") ? (v.threadKey as string) : "",
		taskHits: [...new Set(stringList(v.taskHits).filter(isId))],
		...fieldHitsOf(v.fieldHits),
	};
}

/** Tags put on or taken off by hand: ids only, each once, never in both lists. */
function handTagsOf(v: Record<string, unknown>): { tagsAdded?: string[]; tagsRemoved?: string[] } {
	const added = [...new Set(stringList(v.tagsAdded).filter(isId))];
	const removed = [...new Set(stringList(v.tagsRemoved).filter(isId))].filter((id) => !added.includes(id));
	return { ...(added.length ? { tagsAdded: added } : {}), ...(removed.length ? { tagsRemoved: removed } : {}) };
}

function fieldHitsOf(v: unknown): { fieldHits?: string[] } {
	const hits = [...new Set(stringList(v).filter((k) => k.includes("=") && k.length <= 210))].slice(0, 20);
	return hits.length ? { fieldHits: hits } : {};
}

const TASK_STATUSES: TaskStatus[] = ["open", "waiting", "done"];

/** Well-formed status fields, each label and value once, at most 20. */
export function normalizeStatusFields(v: unknown): StatusField[] {
	if (!Array.isArray(v)) return [];
	const out: StatusField[] = [];
	const seen = new Set<string>();
	for (const f of v) {
		if (!isObject(f) || out.length >= 20) continue;
		const status = TASK_STATUSES.find((s) => s === f.status);
		const label = shortText(cleanFieldLabel(str(f.label) ?? ""));
		const value = shortText(f.value);
		if (!status || !label || !value) continue;
		const key = `${normFieldLabel(label)}=${normFieldValue(value)}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({ status, label, value });
	}
	return out;
}

/** A vault path to a note: relative, Markdown, no ".." segments. */
export function isNotePath(v: unknown): v is string {
	return typeof v === "string" && /\.md$/i.test(v) && !v.startsWith("/") && !v.split("/").includes("..") && v.length <= 1024;
}

export function notePaths(v: unknown): string[] {
	return [...new Set(stringList(v).filter(isNotePath))];
}

const ids = (v: unknown): string[] => [...new Set(stringList(v).filter(isId))];

/** A status you set by hand, if well-formed. */
export function normalizeOverride(o: unknown): Task["override"] {
	return isObject(o) && STATUSES.includes(o.status as TaskStatus) && typeof o.at === "string" && !isNaN(Date.parse(o.at))
		? { status: o.status as TaskStatus, at: o.at }
		: undefined;
}

/** A due date as YYYY-MM-DD, if well-formed. */
export function normalizeDue(v: unknown): string | undefined {
	const due = str(v);
	return due && /^\d{4}-\d{2}-\d{2}$/.test(due) ? due : undefined;
}

function normalizeTask(v: unknown): Task | null {
	if (!isObject(v) || !isId(v.id)) return null;
	const createdAt = str(v.createdAt);
	const task: Task = {
		id: v.id,
		title: (str(v.title) ?? "").trim().slice(0, 200),
		createdAt: createdAt && !isNaN(Date.parse(createdAt)) ? createdAt : new Date(0).toISOString(),
		rule: normalizeRule(v.rule),
		followReplies: bool(v.followReplies, true),
		include: ids(v.include),
		exclude: ids(v.exclude),
		tags: ids(v.tags),
		statusRules: isObject(v.statusRules) ? normalizeStatusRules(v.statusRules) : null,
		milestones: phrases(v.milestones).slice(0, 20),
		notes: notePaths(v.notes),
	};
	const fields = normalizeStatusFields(v.statusFields);
	if (fields.length) task.statusFields = fields;
	const override = normalizeOverride(v.override);
	if (override) task.override = override;
	const due = normalizeDue(v.due);
	if (due) task.due = due;
	if (isObject(v.template)) {
		task.template = {
			idLabels: cleanLabels(stringList(v.template.idLabels)).slice(0, 10),
			skipped: [...new Set(stringList(v.template.skipped).map((x) => x.trim()).filter((x) => x && x.length <= 100))].slice(0, 500),
		};
		const spec = normalizeIdSpec(v.template.idSpec);
		if (spec) task.template.idSpec = spec;
	}
	else if (isId(v.parentId)) task.parentId = v.parentId;
	return task;
}

/** Well-formed tasks, each once, with tags that exist. A task's template must exist and be a template. */
export function normalizeTasks(raw: unknown[], tagIds: Set<string>): Task[] {
	const out = uniqueById(raw.map(normalizeTask));
	const templates = new Set(out.filter((t) => t.template).map((t) => t.id));
	for (const t of out) {
		t.tags = t.tags.filter((id) => tagIds.has(id));
		if (t.rule.tagIds) t.rule.tagIds = t.rule.tagIds.filter((id) => tagIds.has(id));
		if (t.parentId && !templates.has(t.parentId)) delete t.parentId;
	}
	return out;
}

/** Hits only for tasks that exist. */
export function pruneTaskHits(records: EmailRecord[], tasks: Task[]): void {
	const ids = new Set(tasks.map((t) => t.id));
	for (const r of records) r.taskHits = r.taskHits.filter((id) => ids.has(id));
}

export function normalizeTaskSettings(v: unknown): TaskSettings {
	if (!isObject(v)) return defaultTaskSettings();
	return {
		idLabels: cleanLabels(stringList(v.idLabels)).slice(0, 10),
		statusRules: normalizeStatusRules(v.statusRules),
	};
}

/** Notes on tags that exist, merged per tag. */
export function normalizeTagNotes(raw: unknown[], tagIds: Set<string>): TagNotes[] {
	const out = new Map<string, TagNotes>();
	for (const v of raw) {
		if (!isObject(v) || !isId(v.tagId) || !tagIds.has(v.tagId)) continue;
		const notes = notePaths(v.notes);
		if (!notes.length) continue;
		const prev = out.get(v.tagId);
		out.set(v.tagId, { tagId: v.tagId, notes: [...new Set([...(prev?.notes ?? []), ...notes])] });
	}
	return [...out.values()];
}

/**
 * Records that can be read, with missing or wrongly typed fields repaired. Ones with no id or date are dropped.
 * Given the tag ids that exist, tags pointing elsewhere are dropped too.
 */
export function normalizeRecords(raw: unknown[], tagIds?: Set<string>): EmailRecord[] {
	const out = raw.map(normalizeRecord).filter((r): r is EmailRecord => r !== null);
	if (tagIds) {
		for (const r of out) {
			r.tags = r.tags.filter((id) => tagIds.has(id));
			if (r.tagsAdded) r.tagsAdded = r.tagsAdded.filter((id) => tagIds.has(id));
			if (r.tagsRemoved) r.tagsRemoved = r.tagsRemoved.filter((id) => tagIds.has(id));
			if (!r.tagsAdded?.length) delete r.tagsAdded;
			if (!r.tagsRemoved?.length) delete r.tagsRemoved;
		}
	}
	return out;
}

function normalizePanels(v: unknown): PanelConfig[] {
	if (!Array.isArray(v)) return structuredClone(DEFAULT_PANELS);
	const out: PanelConfig[] = [];
	for (const p of v) {
		if (!isObject(p) || typeof p.id !== "string" || !PANEL_TYPE_IDS.includes(p.type as PanelType)) continue;
		const panel: PanelConfig = { id: p.id, type: p.type as PanelType, width: p.width === "full" ? "full" : "half" };
		if (typeof p.style === "string") panel.style = p.style;
		if (p.hidden === true) panel.hidden = true;
		out.push(panel);
	}
	return out;
}

const GRANULARITY_CHOICES: ChartPreset["granularity"][] = ["auto", "day", "week", "month"];

/** Saved chart sets; 0.4's single chart list becomes the "Overview" preset. There's always at least one. */
function normalizePresets(v: unknown, legacyPanels: unknown): ChartPreset[] {
	if (!Array.isArray(v)) return defaultPresets(Array.isArray(legacyPanels) ? normalizePanels(legacyPanels) : DEFAULT_PANELS);
	const out: ChartPreset[] = [];
	for (const p of v) {
		if (!isObject(p) || !isId(p.id) || typeof p.name !== "string" || !p.name.trim() || out.some((x) => x.id === p.id)) continue;
		const g = p.granularity as ChartPreset["granularity"];
		const preset: ChartPreset = { id: p.id, name: p.name.trim().slice(0, 60), panels: normalizePanels(p.panels), granularity: GRANULARITY_CHOICES.includes(g) ? g : "auto" };
		if (p.hideSummary === true) preset.hideSummary = true;
		const hiddenEmails = [...new Set(stringList(p.hiddenEmails).filter(isId))].slice(0, 20_000);
		const hiddenTasks = [...new Set(stringList(p.hiddenTasks).filter(isId))].slice(0, 20_000);
		if (hiddenEmails.length) preset.hiddenEmails = hiddenEmails;
		if (hiddenTasks.length) preset.hiddenTasks = hiddenTasks;
		out.push(preset);
	}
	return out.length ? out : defaultPresets();
}

/** A vault folder: relative, no ".." segments. "" means the vault root. */
function folderPath(v: unknown, fallback: string): string {
	if (typeof v !== "string") return fallback;
	const p = v.trim().replace(/^\/+|\/+$/g, "");
	return p.split("/").includes("..") || p.length > 512 ? fallback : p;
}

function notePathOrEmpty(v: unknown): string {
	return typeof v === "string" && (v === "" || isNotePath(v)) ? v : "";
}

/** Settings as loaded from data.json, with anything malformed replaced by its default. Unknown keys are dropped. */
export function normalizeSettings(raw: unknown): TrackerSettings {
	const d = isObject(raw) ? raw : {};
	const num = (v: unknown, fallback: number, max: number) =>
		typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(0, Math.round(v))) : fallback;
	const presets = normalizePresets(d.chartPresets, d.dashboardPanels);
	return {
		storeSubject: bool(d.storeSubject, DEFAULT_SETTINGS.storeSubject),
		keywordCount: num(d.keywordCount, DEFAULT_SETTINGS.keywordCount, 50),
		gmailLinks: bool(d.gmailLinks, DEFAULT_SETTINGS.gmailLinks),
		dropDiagnostics: bool(d.dropDiagnostics, DEFAULT_SETTINGS.dropDiagnostics),
		previewOnImport: bool(d.previewOnImport, DEFAULT_SETTINGS.previewOnImport),
		previewDark: bool(d.previewDark, DEFAULT_SETTINGS.previewDark),
		previewHighlights: bool(d.previewHighlights, DEFAULT_SETTINGS.previewHighlights),
		chartPresets: presets,
		activePreset: presets.some((p) => p.id === d.activePreset) ? (d.activePreset as string) : presets[0].id,
		chartsOpen: bool(d.chartsOpen, DEFAULT_SETTINGS.chartsOpen),
		autoLockMinutes: num(d.autoLockMinutes, DEFAULT_SETTINGS.autoLockMinutes, 24 * 60),
		encryptionExpected: bool(d.encryptionExpected, DEFAULT_SETTINGS.encryptionExpected),
		// 0.5.0 renamed solutionFolder/solutionTemplate; older settings carry over.
		noteFolder: folderPath(d.noteFolder ?? d.solutionFolder, DEFAULT_SETTINGS.noteFolder),
		noteTemplate: notePathOrEmpty(d.noteTemplate ?? d.solutionTemplate),
		noteFrontmatter: bool(d.noteFrontmatter, DEFAULT_SETTINGS.noteFrontmatter),
	};
}
