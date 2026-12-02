import type { Category, Condition, EmailRecord, MatchField, Rule, Tag, Task, TaskSettings, TaskStatus } from "../types";
import { stripQuoted } from "../ingest/text";
import { classify, handTag } from "./engine";
import { conditionGroups, conditionKind, conditionMatches, containsPhrase, evaluateRule, findSpans, hasConditions, matchesFlexibly, type MatchInput, type MatchKind } from "./rules";
import { displayKey, findIdSpans } from "./taskIds";
import { detectFieldHits, fieldKey, fieldText, idLabelsFor, recordHasPhrase, rulesFor, signalFor, templateLabels, type TaskInfo } from "./tasks";

const STATUS_ORDER: TaskStatus[] = ["open", "waiting", "done"];

/**
 * What a highlighted word did: a filter's any-of / all-of / none-of word, a sender, a condition
 * (text in one part of the email, or a label and its value), a task ID, or a status or milestone phrase.
 */
export type HitRole = "any" | "all" | "none" | "sender" | "cond" | "field" | "id" | TaskStatus | "milestone";

export interface ExplainTerm {
	term: string;
	role: HitRole;
	/** The parts of the email it was found in. */
	found: MatchField[];
	/** Where it is in a piece of text, as [start, end) offsets. */
	find: (text: string) => [number, number][];
	/** A status or milestone phrase found only in the quoted history. */
	quotedOnly?: boolean;
	/** For a status or milestone phrase: whether the email counts as saying it. */
	counted?: boolean;
	/** The status phrase that decided the email's signal. */
	decided?: boolean;
	/** For a condition: the part of the email it looks in, which sets its colour. */
	tone?: Condition["field"];
}

/** "draft" is the task being built in the import window, not saved yet. */
export type SourceKind = "tag" | "task" | "template" | "id" | "status" | "draft";

export interface ExplainSource {
	/** Unique within an explanation, e.g. "tag:<id>". */
	key: string;
	kind: SourceKind;
	/** The tag or task id, for opening its editor. */
	id: string | null;
	name: string;
	/** A tag's category colour. */
	color: string | null;
	/** matched: it applies; blocked: a none-of word stopped it; partial: some of it was found, not enough. */
	outcome: "matched" | "blocked" | "partial";
	/** What it did, or what it's missing, in a few words. */
	note: string;
	terms: ExplainTerm[];
}

export interface Explanation {
	sources: ExplainSource[];
}

export interface ExplainContext {
	tags: Tag[];
	categories: Category[];
	tasks: Task[];
	taskSettings: TaskSettings;
	record: EmailRecord;
	/** The tasks the email is on now. */
	onTasks: TaskInfo[];
}

/** Each part of the email as the filters see it. */
export function fieldTexts(input: MatchInput): Record<MatchField, string> {
	return { subject: input.subject, body: input.body, from: `${input.fromName}\n${input.fromAddress}` };
}

const quote = (s: string) => `“${s}”`;

function termFinder(term: string, kind: MatchKind): (text: string) => [number, number][] {
	return (text) => findSpans(text, term, kind);
}

const FIELD_NAME: Record<Condition["field"], string> = { subject: "Subject", from: "From", to: "To", body: "Body", any: "Anywhere" };

/** "Subject: “ExampleDesk”", or "Body: Status = Active". */
export function conditionLabel(c: Condition): string {
	return c.strict === "field" ? `${FIELD_NAME.body}: ${c.label ?? ""} = ${c.value ?? ""}` : `${FIELD_NAME[c.field]}: ${quote(c.text)}`;
}

/** The parts of the email a condition is highlighted in. To has no highlights. */
function conditionFields(c: Condition): MatchField[] {
	if (c.strict === "field" || c.field === "body") return ["body"];
	if (c.field === "subject" || c.field === "from") return [c.field];
	return c.field === "any" ? ["subject", "from", "body"] : [];
}

function conditionFinder(c: Condition): (text: string) => [number, number][] {
	if (c.strict === "field") return termFinder(`${c.label ?? ""} ${c.value ?? ""}`, "phrase");
	if (c.field === "from" && c.strict === "exact") return termFinder(c.text.replace(/^[^<]*<|>$/g, ""), "term");
	return termFinder(c.text, conditionKind(c));
}

/** The words of a filter that the email has, in the parts the filter looks at. */
function ruleTerms(
	rule: Rule,
	texts: Record<MatchField, string>,
	kind: MatchKind,
	input?: MatchInput,
): { terms: ExplainTerm[]; missing: string[]; blockedBy: string[]; senderOk: boolean } {
	const terms: ExplainTerm[] = [];
	const missing: string[] = [];
	const blockedBy: string[] = [];
	let closest: string[] | null = null;
	for (const group of conditionGroups(rule)) {
		const failed: string[] = [];
		for (const c of group) {
			const ok = input ? conditionMatches(c, input) : false;
			if (ok === false) {
				failed.push(conditionLabel(c));
				continue;
			}
			const find = conditionFinder(c);
			const found = conditionFields(c).filter((f) => find(texts[f]).length);
			terms.push({ term: conditionLabel(c), role: c.strict === "field" ? "field" : "cond", found, find, tone: c.strict === "field" ? "body" : c.field });
		}
		if (!closest || failed.length < closest.length) closest = failed;
	}
	// A set that matches needs nothing; otherwise say what the closest set lacks.
	if (closest) missing.push(...closest);
	const look = (term: string, role: HitRole, fields: MatchField[]) => {
		const find = termFinder(term, kind);
		const found = fields.filter((f) => find(texts[f]).length);
		if (found.length) terms.push({ term: term.trim(), role, found, find });
		return found.length > 0;
	};
	for (const t of rule.anyOf) look(t, "any", rule.fields);
	for (const t of rule.allOf) if (!look(t, "all", rule.fields)) missing.push(t.trim());
	for (const t of rule.noneOf) if (look(t, "none", rule.fields)) blockedBy.push(t.trim());
	let senderOk = true;
	for (const list of [rule.senders, rule.domains]) {
		if (!list.length) continue;
		const hit = list.find((s) => look(s.trim().replace(/^@/, ""), "sender", ["from"]));
		if (!hit) senderOk = false;
	}
	return { terms, missing, blockedBy, senderOk };
}

export function categoryColor(categories: Category[], tagId: string): string | null {
	return categories.find((c) => c.tagIds.includes(tagId))?.color ?? null;
}

/** Why a partly matching filter didn't apply. */
function shortfall(rule: Rule, r: ReturnType<typeof ruleTerms>): string {
	if (r.blockedBy.length) return `Blocked by ${r.blockedBy.map(quote).join(", ")}`;
	const conds = new Set(conditionGroups(rule).flat().map(conditionLabel));
	const missingConds = r.missing.filter((m) => conds.has(m));
	if (missingConds.length) return `Needs ${missingConds.join(", ")}`;
	if (r.missing.length) return `Needs ${r.missing.map(quote).join(", ")} too`;
	if (!r.senderOk) return `Only from ${[...rule.senders, ...rule.domains].join(", ")}`;
	if (rule.anyOf.length && !r.terms.some((t) => t.role === "any")) return `Needs one of ${rule.anyOf.map(quote).join(", ")}`;
	return "Doesn't match";
}

/**
 * The status fields, phrases and milestones of a task (with its template's) that an email has, and
 * the status it signals; null when it has none of them. With `live`, the email's own text decides
 * what counts, as for a task that isn't saved yet; otherwise what was stored at import does.
 */
export function progressSource(
	task: Task,
	record: EmailRecord,
	input: MatchInput,
	settings: TaskSettings,
	key: string,
	name: string,
	id: string | null,
	live = false,
): ExplainSource | null {
	const texts = fieldTexts(input);
	const fresh = `${input.subject}\n${stripQuoted(input.body)}`;
	const rules = rulesFor(task, settings);
	const statusFields = task.statusFields ?? [];
	// The email is here in full: its fields are read now, not only as stored at import.
	const keys = new Set(statusFields.map((f) => fieldKey(f.label, f.value)));
	const liveHits = input.fields ? detectFieldHits(input.fields, keys) : (record.fieldHits ?? []);
	const phrases = [...rules.open, ...rules.waiting, ...rules.done, ...task.milestones].map((p) => p.trim().toLowerCase());
	const seen = live ? { ...record, fieldHits: liveHits, statusPhrases: phrases.filter((p) => containsPhrase(fresh, p)) } : { ...record, fieldHits: liveHits };
	const signal = signalFor(seen, rules, statusFields);
	const terms: ExplainTerm[] = [];
	for (const f of statusFields) {
		const find = termFinder(`${f.label} ${f.value}`, "phrase");
		const counted = liveHits.includes(fieldKey(f.label, f.value));
		const found = (["body"] as MatchField[]).filter((x) => counted || find(texts[x]).length);
		if (!found.length) continue;
		const text = fieldText(f);
		terms.push({ term: text, role: f.status, found, find, quotedOnly: !counted, counted, decided: !!signal?.field && signal.phrase === text });
	}
	const look = (phrase: string, role: HitRole) => {
		const find = termFinder(phrase, "phrase");
		const found = (["subject", "body"] as MatchField[]).filter((f) => find(texts[f]).length);
		if (!found.length) return;
		const p = phrase.trim().toLowerCase();
		const counted = live ? containsPhrase(fresh, p) : recordHasPhrase(record, p);
		terms.push({ term: p, role, found, find, quotedOnly: !containsPhrase(fresh, p), counted, decided: !!signal && role === signal.status && p === signal.phrase });
	};
	for (const status of STATUS_ORDER) for (const p of rules[status]) look(p, status);
	for (const m of task.milestones) look(m, "milestone");
	if (!terms.length) return null;
	const label = { open: "Reopens", waiting: "Marks waiting", done: "Marks done" } as const;
	const ignored = terms.filter((t) => !t.counted && t.role !== "milestone");
	let note = signal ? `${label[signal.status]} via ${quote(signal.phrase)}` : "No status change";
	// The saved keywords come from the whole email, so a phrase only in the quoted reply can still count.
	if (terms.some((t) => t.decided && t.quotedOnly)) note += ", though it's only in the quoted reply";
	if (!signal && ignored.length) note += `: ${ignored.map((t) => quote(t.term)).join(", ")} only in the quoted reply`;
	return { key, kind: "status", id, name, color: null, outcome: signal ? "matched" : "partial", note, terms };
}

/**
 * Why an email got its tags and tasks, word by word: every filter, task ID and status phrase that
 * found something in it, with where. Filters see the whole email, as at import; status phrases
 * only count outside quoted history.
 */
export function explainEmail(input: MatchInput, ctx: ExplainContext): Explanation {
	const texts = fieldTexts(input);
	const sources: ExplainSource[] = [];
	const tagged = new Set(classify(ctx.tags, input).tags);

	for (const tag of ctx.tags) {
		// A tag put on or taken off by hand wins over its filter; one put on by hand shows even with no words here.
		const hand = handTag(ctx.record, tag.id);
		if (!hasConditions(tag.rule)) {
			if (hand === "added") sources.push({ key: `tag:${tag.id}`, kind: "tag", id: tag.id, name: tag.name, color: categoryColor(ctx.categories, tag.id), outcome: "matched", note: "Tagged by hand", terms: [] });
			continue;
		}
		const r = ruleTerms(tag.rule, texts, "term", input);
		if (!r.terms.length && hand !== "added") continue;
		const matched = evaluateRule(tag.rule, input).matched;
		let outcome: ExplainSource["outcome"] = matched && tagged.has(tag.id) ? "matched" : r.blockedBy.length ? "blocked" : "partial";
		let note = outcome === "matched" ? "Tagged" : matched ? "Matches, but needs its “only when also tagged” tag" : shortfall(tag.rule, r);
		if (hand === "added") {
			outcome = "matched";
			note = "Tagged by hand";
		} else if (hand === "removed") {
			note = `${outcome === "matched" ? "Matches" : note}, but you took this tag off by hand`;
			outcome = "partial";
		}
		sources.push({ key: `tag:${tag.id}`, kind: "tag", id: tag.id, name: tag.name, color: categoryColor(ctx.categories, tag.id), outcome, note, terms: r.terms });
	}

	const on = new Map(ctx.onTasks.map((t) => [t.id, t]));
	for (const task of ctx.tasks) {
		const kind: SourceKind = task.template ? "template" : "task";
		const r = hasConditions(task.rule) ? ruleTerms(task.rule, texts, "flexible", input) : null;
		const matched = !!r && evaluateRule(task.rule, input, matchesFlexibly).matched;
		const info = on.get(task.id);
		if (!r?.terms.length && !info) continue;
		let outcome: ExplainSource["outcome"] = matched ? "matched" : r?.blockedBy.length ? "blocked" : "partial";
		let note: string;
		if (task.template) {
			note = matched ? "Takes it, under its ID" : shortfall(task.rule, r!);
		} else if (info && !matched) {
			outcome = "matched";
			note = task.include.includes(ctx.record.id) ? "On this task: you added it by hand" : "On this task: a reply in its thread";
		} else if (matched && task.exclude.includes(ctx.record.id)) {
			outcome = "partial";
			note = "Matches, but you took it off this task";
		} else note = matched ? "On this task" : shortfall(task.rule, r!);
		sources.push({ key: `${kind}:${task.id}`, kind, id: task.id, name: task.title || "Untitled task", color: null, outcome, note, terms: r?.terms ?? [] });
	}

	const labels = idLabelsFor(ctx.taskSettings, ctx.tasks);
	if (labels.length) {
		const byKey = new Map<string, ExplainTerm>();
		for (const field of ["subject", "body"] as MatchField[]) {
			for (const span of findIdSpans(texts[field], labels, field === "subject" ? "subject" : "body")) {
				let term = byKey.get(span.key);
				if (!term) {
					const key = span.key;
					term = { term: displayKey(labels, key), role: "id", found: [], find: (text) => findIdSpans(text, labels).filter((s) => s.key === key).map((s) => [s.start, s.end]) };
					byKey.set(key, term);
				}
				if (!term.found.includes(field)) term.found.push(field);
			}
		}
		if (byKey.size) {
			const templates = ctx.tasks.filter((t) => t.template && templateLabels(t, ctx.taskSettings).length);
			const note = templates.length ? "A per-ID task gives each ID its own status" : "A new ID starts a task of its own";
			sources.push({ key: "ids", kind: "id", id: null, name: "Task IDs", color: null, outcome: "matched", note, terms: [...byKey.values()] });
		}
	}

	// Status phrases and milestones, for each task the email is on.
	for (const info of ctx.onTasks) {
		const src = progressSource(info.effective, ctx.record, input, ctx.taskSettings, `status:${info.id}`, `${info.title}: status`, info.id);
		if (src) sources.push(src);
	}
	return { sources };
}
