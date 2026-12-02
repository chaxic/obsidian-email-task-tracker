import type { Condition, FieldPair, MatchField, Rule } from "../types";

/** Text the rules are checked against. For stored records `body` is the saved keyword list. */
export interface MatchInput {
	subject: string;
	body: string;
	fromAddress: string;
	fromName: string;
	/** To and Cc, joined; only known at import. */
	to?: string;
	/** Label/value pairs in the body (see extractFields); only known at import. */
	fields?: FieldPair[];
	/** Rebuilt from a stored record: the body, recipients and fields are gone. */
	stored?: boolean;
	/** The email's tags, for rules that need a tag (see Rule.tagIds). */
	tags?: string[];
}

export interface RuleResult {
	matched: boolean;
	keywords: string[];
	/** It matched as far as can be told, but a condition needs text that isn't stored (see conditionMatches). */
	unknown?: boolean;
}

/**
 * How a term is matched: whole word, status phrase, loose ID, or loose text (only the letters
 * and digits, in order, with up to a few other characters between them).
 */
export type MatchKind = "term" | "phrase" | "flexible" | "loose";

const caches: Record<MatchKind, Map<string, RegExp | null>> = { term: new Map(), phrase: new Map(), flexible: new Map(), loose: new Map() };

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The cached pattern for a term; null when there's nothing to look for. */
export function termRegex(term: string, kind: MatchKind): RegExp | null {
	const key = term.toLowerCase().trim();
	if (!key) return null;
	const cache = caches[kind];
	let re = cache.get(key);
	if (re === undefined) {
		let body: string | null;
		if (kind === "term") body = escape(key).replace(/\s+/g, "\\s+");
		else if (kind === "phrase") body = key.split(/\s+/).map(escape).join("(?:\\s*[:|=\\-–—]\\s*|\\s+)");
		else {
			const runs = key.match(/[\p{L}\p{N}]+/gu) ?? [];
			const gap = kind === "loose" ? "[^\\p{L}\\p{N}]{0,8}" : "[\\s:#._/\\-]*";
			body = runs.length ? runs.join(gap) : null;
		}
		re = body === null ? null : new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, "iu");
		cache.set(key, re);
	}
	return re;
}

/** Case-insensitive, whole-word (or whole-phrase) match. */
export function containsTerm(text: string, term: string): boolean {
	return termRegex(term, "term")?.test(text) ?? false;
}

/**
 * Like containsTerm, but the words of a status phrase may also be split by a ":", "|", "="
 * or dash, so "status resolved" finds "Status: Resolved" and a table row "Status | Resolved".
 */
export function containsPhrase(text: string, phrase: string): boolean {
	return termRegex(phrase, "phrase")?.test(text) ?? false;
}

/**
 * Loose match for IDs and phrases: case, spacing and the punctuation between letters and
 * digits don't matter, so "ExampleDesk: 30551" matches "exampledesk 30551" and
 * "REQ-12AB3" matches "req 12ab3". The whole term must stand on its own.
 */
export function matchesFlexibly(text: string, term: string): boolean {
	return termRegex(term, "flexible")?.test(text) ?? false;
}

const MAX_SPANS = 50;

/** Where a term appears in the text, as [start, end) offsets, at most 50. */
export function findSpans(text: string, term: string, kind: MatchKind): [number, number][] {
	const re = termRegex(term, kind);
	if (!re) return [];
	const out: [number, number][] = [];
	for (const m of text.matchAll(new RegExp(re.source, "giu"))) {
		if (!m[0].length) continue;
		out.push([m.index, m.index + m[0].length]);
		if (out.length >= MAX_SPANS) break;
	}
	return out;
}

export type TermMatcher = (text: string, term: string) => boolean;

export function domainOf(address: string): string {
	return address.slice(address.lastIndexOf("@") + 1).toLowerCase();
}

export function hasConditions(rule: Rule): boolean {
	return rule.anyOf.length + rule.allOf.length + rule.senders.length + rule.domains.length + conditionGroups(rule).length + (rule.tagIds?.length ?? 0) > 0;
}

/** A rule's sets of conditions, each of which must match in full; the email needs one set. Empty sets are left out. */
export function conditionGroups(rule: Rule): Condition[][] {
	return [rule.conditions ?? [], ...(rule.orGroups ?? [])].filter((g) => g.length);
}

/** Does the rule only ask for a tag? Such a task follows its tag: emails with the tag are on it. */
export function onlyTags(rule: Rule): boolean {
	return !!rule.tagIds?.length && rule.anyOf.length + rule.allOf.length + rule.senders.length + rule.domains.length + conditionGroups(rule).length === 0;
}

// ── Conditions ───────────────────────────────────────────────────────────

/** A label as compared: lower case, spacing collapsed, without a trailing ":" or similar. */
export function normFieldLabel(label: string): string {
	return label
		.toLowerCase()
		.replace(/\s+/g, " ")
		.replace(/[\s:|=\-–—]+$/u, "")
		.trim();
}

/** A label as kept and shown: spacing collapsed, without a trailing ":" or similar. "Status:" → "Status". */
export function cleanFieldLabel(label: string): string {
	return label
		.replace(/\s+/g, " ")
		.replace(/[\s:|=\-–—]+$/u, "")
		.trim();
}

/** A value as compared: lower case, spacing collapsed. */
export function normFieldValue(value: string): string {
	return value.toLowerCase().replace(/\s+/g, " ").trim();
}

/** The email address in "Name <address>" or on its own; null if the text isn't one. */
export function addressIn(text: string): string | null {
	const t = text.trim();
	const m = /^[^<>]*<([^<>\s@]+@[^<>\s@]+\.[a-z]{2,})>?$/i.exec(t) ?? /^([^\s@<>,;]+@[^\s@<>,;]+\.[a-z]{2,})$/i.exec(t);
	return m ? m[1].toLowerCase() : null;
}

/** The text a condition looks in. */
export function conditionText(field: Condition["field"], input: MatchInput): string {
	const from = input.fromName ? `${input.fromName} <${input.fromAddress}>` : input.fromAddress;
	switch (field) {
		case "subject":
			return input.subject;
		case "from":
			return from;
		case "to":
			return input.to ?? "";
		case "body":
			return input.body;
		case "any":
			return [input.subject, from, input.to ?? "", input.body].join("\n");
	}
}

/** The match kind for a loose or exact condition. */
export function conditionKind(c: Pick<Condition, "strict">): MatchKind {
	return c.strict === "exact" ? "term" : "loose";
}

/**
 * Does the email meet the condition? "unknown" when it needs text a stored record doesn't
 * keep: the body, the recipients or the body's fields.
 */
export function conditionMatches(c: Condition, input: MatchInput): boolean | "unknown" {
	if (c.strict === "field") {
		if (input.stored) return "unknown";
		const label = normFieldLabel(c.label ?? "");
		const value = normFieldValue(c.value ?? "");
		if (!label || !value) return false;
		return (input.fields ?? []).some((f) => normFieldLabel(f.label) === label && normFieldValue(f.value) === value);
	}
	if (c.field === "from" && c.strict === "exact") {
		const address = addressIn(c.text);
		if (address) return input.fromAddress.toLowerCase() === address;
		return !!input.fromName && normFieldValue(input.fromName) === normFieldValue(c.text);
	}
	const re = termRegex(c.text, conditionKind(c));
	if (!re) return false;
	if (input.stored && (c.field === "body" || c.field === "to")) return "unknown";
	if (re.test(conditionText(c.field, input))) return true;
	// A stored record keeps the subject and sender, not the rest.
	return input.stored && c.field === "any" ? "unknown" : false;
}

/** All conditions together: false if any fails, "unknown" if one can't be told, else true. */
export function evaluateConditions(conditions: Condition[], input: MatchInput): boolean | "unknown" {
	let unknown = false;
	for (const c of conditions) {
		const r = conditionMatches(c, input);
		if (r === false) return false;
		if (r === "unknown") unknown = true;
	}
	return unknown ? "unknown" : true;
}

/**
 * Every condition group that has entries must pass (like an Outlook rule).
 * `noneOf` only excludes; a rule with nothing but `noneOf` never matches.
 */
export function evaluateRule(rule: Rule, input: MatchInput, match: TermMatcher = containsTerm): RuleResult {
	const none: RuleResult = { matched: false, keywords: [] };
	if (!hasConditions(rule)) return none;

	const from = input.fromAddress.toLowerCase();
	if (rule.senders.length && !rule.senders.some((s) => s.trim().toLowerCase() === from)) return none;
	if (rule.domains.length) {
		const domain = domainOf(from);
		const ok = rule.domains.some((d) => {
			const want = d.trim().toLowerCase().replace(/^@/, "");
			return domain === want || domain.endsWith("." + want);
		});
		if (!ok) return none;
	}

	if (rule.tagIds?.length && !(input.tags ?? []).some((t) => rule.tagIds!.includes(t))) return none;
	const groups = conditionGroups(rule);
	let conditions: boolean | "unknown" = true;
	if (groups.length) {
		// One set that matches in full is enough; otherwise one that can't be told leaves it open.
		const results = groups.map((g) => evaluateConditions(g, input));
		conditions = results.includes(true) ? true : results.includes("unknown") ? "unknown" : false;
	}
	if (conditions === false) return none;

	const haystack = buildHaystack(rule.fields, input);
	if (rule.noneOf.some((k) => match(haystack, k))) return none;
	if (!rule.allOf.every((k) => match(haystack, k))) return none;
	const anyHits = rule.anyOf.filter((k) => match(haystack, k));
	if (rule.anyOf.length && !anyHits.length) return none;

	const result: RuleResult = { matched: true, keywords: unique([...rule.allOf, ...anyHits].map((k) => k.trim())) };
	if (conditions === "unknown") result.unknown = true;
	return result;
}

function buildHaystack(fields: MatchField[], input: MatchInput): string {
	const parts: string[] = [];
	if (fields.includes("subject")) parts.push(input.subject);
	if (fields.includes("body")) parts.push(input.body);
	if (fields.includes("from")) parts.push(input.fromName, input.fromAddress);
	return parts.join("\n");
}

export function unique<T>(items: T[]): T[] {
	return [...new Set(items)];
}
