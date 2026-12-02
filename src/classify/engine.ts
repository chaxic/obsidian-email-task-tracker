import type { Category, EmailRecord, Tag } from "../types";
import { evaluateRule, hasConditions, unique, type MatchInput } from "./rules";

export interface Classification {
	/** Ids of the tags whose filters matched. */
	tags: string[];
	matchedKeywords: string[];
}

export function byName<T extends { name: string }>(items: T[]): T[] {
	return [...items].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Every tag's filter is checked on its own; a tag with no conditions never matches by
 * itself (you add it by hand). Then tags whose "only when also tagged" isn't met are dropped.
 */
export function classify(tags: Tag[], input: MatchInput, previous: string[] = []): Classification {
	const hits = new Map<string, string[]>();
	for (const t of tags) {
		if (!hasConditions(t.rule)) continue;
		const r = evaluateRule(t.rule, input);
		// A condition on the body or recipients can't be checked on a stored email: it keeps the tag it had at import.
		if (r.matched && (!r.unknown || previous.includes(t.id))) hits.set(t.id, r.keywords);
	}
	const kept = applyRequires(tags, new Set(hits.keys()));
	const ids = tags.filter((t) => kept.has(t.id)).map((t) => t.id);
	return { tags: ids, matchedKeywords: unique(ids.flatMap((id) => hits.get(id) ?? [])) };
}

/** Drop tags that need another tag the email doesn't have, until nothing more drops. */
export function applyRequires(tags: Tag[], ids: Set<string>): Set<string> {
	const byId = new Map(tags.map((t) => [t.id, t]));
	const out = new Set(ids);
	let changed = true;
	while (changed) {
		changed = false;
		for (const id of out) {
			const req = byId.get(id)?.requires ?? [];
			if (req.length && !req.some((r) => r !== id && out.has(r))) {
				out.delete(id);
				changed = true;
			}
		}
	}
	return out;
}

/** An email's tags: what its filters give, less the ones you took off it by hand, plus the ones you put on it. */
export function withHandTags(record: Pick<EmailRecord, "tagsAdded" | "tagsRemoved">, auto: string[]): string[] {
	const removed = new Set(record.tagsRemoved ?? []);
	return unique([...auto.filter((t) => !removed.has(t)), ...(record.tagsAdded ?? [])]);
}

/**
 * The tags its filters gave a stored email, for checking them again: a body condition can't be
 * checked on a stored email, so it keeps what it had. Tags taken off by hand count, so they come
 * back if you change your mind.
 */
export function filterTagsOf(record: EmailRecord): string[] {
	const added = new Set(record.tagsAdded ?? []);
	return unique([...record.tags.filter((t) => !added.has(t)), ...(record.tagsRemoved ?? [])]);
}

/**
 * Put a tag on an email by hand (on) or take it off (off). A tag its filters give needs no change
 * by hand to be on, only to be off, and the other way round; so undoing one just clears it.
 */
export function changeHandTag(record: EmailRecord, tagId: string, on: boolean): void {
	const fromFilters = filterTagsOf(record).includes(tagId);
	const added = (record.tagsAdded ?? []).filter((t) => t !== tagId);
	const removed = (record.tagsRemoved ?? []).filter((t) => t !== tagId);
	if (on && !fromFilters) added.push(tagId);
	if (!on && fromFilters) removed.push(tagId);
	const auto = filterTagsOf(record);
	if (added.length) record.tagsAdded = added;
	else delete record.tagsAdded;
	if (removed.length) record.tagsRemoved = removed;
	else delete record.tagsRemoved;
	record.tags = withHandTags(record, auto);
}

/** Was this tag put on (or taken off) the email by hand? */
export function handTag(record: EmailRecord, tagId: string): "added" | "removed" | null {
	if (record.tagsAdded?.includes(tagId)) return "added";
	if (record.tagsRemoved?.includes(tagId)) return "removed";
	return null;
}

/** Does the email have changes to its tags by hand? */
export function hasHandTags(record: EmailRecord): boolean {
	return !!(record.tagsAdded?.length || record.tagsRemoved?.length);
}

/** The tags an email gets from its filters, now, from what was stored. */
export function storedFilterTags(tags: Tag[], record: EmailRecord): Classification {
	return classify(tags, inputFromRecord(record), filterTagsOf(record));
}

export function sameTags(a: string[], b: string[]): boolean {
	return a.length === b.length && [...a].sort().join("|") === [...b].sort().join("|");
}

/**
 * Matching input rebuilt from what a record stores (the body is long gone).
 * Matched keywords are included so a re-run keeps matches that came from the body.
 */
export function inputFromRecord(record: EmailRecord): MatchInput {
	return {
		subject: record.subject ?? "",
		body: [...record.keywords, ...record.matchedKeywords].join("\n"),
		fromAddress: record.from,
		fromName: "",
		stored: true,
	};
}

export function hasTag(record: EmailRecord, tagId: string): boolean {
	return record.tags.includes(tagId);
}

export function inCategory(record: EmailRecord, category: Category): boolean {
	return record.tags.some((id) => category.tagIds.includes(id));
}

export function isUntagged(record: EmailRecord): boolean {
	return record.tags.length === 0;
}

/** The category's tags, by name. */
export function tagsOfCategory(tags: Tag[], category: Category): Tag[] {
	return byName(tags.filter((t) => category.tagIds.includes(t.id)));
}

/** Categories the tag sits in, by name. */
export function categoriesOfTag(categories: Category[], tagId: string): Category[] {
	return byName(categories.filter((c) => c.tagIds.includes(tagId)));
}

/** Tags that aren't in any category: they show at the top level. */
export function ungroupedTags(tags: Tag[], categories: Category[]): Tag[] {
	const grouped = new Set(categories.flatMap((c) => c.tagIds));
	return byName(tags.filter((t) => !grouped.has(t.id)));
}

/** The record's tags, by name. */
export function tagsOfRecord(tags: Tag[], record: EmailRecord): Tag[] {
	return byName(tags.filter((t) => record.tags.includes(t.id)));
}

/** Categories the record is in through any of its tags, by name. */
export function categoriesOfRecord(categories: Category[], record: EmailRecord): Category[] {
	return byName(categories.filter((c) => inCategory(record, c)));
}

export function recordLabel(tags: Tag[], record: EmailRecord): string {
	const names = tagsOfRecord(tags, record).map((t) => t.name);
	return names.length ? names.join(", ") : "Untagged";
}

/** Another item of the same kind with this name (ignoring case), if any. */
export function findNameClash<T extends { id: string; name: string }>(items: T[], id: string, name: string): T | null {
	const n = name.trim().toLowerCase();
	return items.find((i) => i.id !== id && i.name.trim().toLowerCase() === n) ?? null;
}

// ── Sidebar and chart selection keys ────────────────────────────────────

export const ALL_KEY = "__all__";
export const UNTAGGED_KEY = "__uncategorized__";

export const tagKey = (id: string): string => `tag:${id}`;
export const catKey = (id: string): string => `cat:${id}`;

export type Selection = { kind: "all" } | { kind: "untagged" } | { kind: "tag"; id: string } | { kind: "cat"; id: string };

export function parseKey(key: string): Selection {
	if (key.startsWith("tag:")) return { kind: "tag", id: key.slice(4) };
	if (key.startsWith("cat:")) return { kind: "cat", id: key.slice(4) };
	return key === UNTAGGED_KEY ? { kind: "untagged" } : { kind: "all" };
}

/** Does the record belong to this sidebar selection? */
export function inSelectionKey(record: EmailRecord, key: string, categories: Category[]): boolean {
	const s = parseKey(key);
	if (s.kind === "all") return true;
	if (s.kind === "untagged") return isUntagged(record);
	if (s.kind === "tag") return hasTag(record, s.id);
	const cat = categories.find((c) => c.id === s.id);
	return !!cat && inCategory(record, cat);
}

/** Tag ids a selection covers; null = every tag. */
export function tagIdsOfKey(key: string, categories: Category[]): Set<string> | null {
	const s = parseKey(key);
	if (s.kind === "all") return null;
	if (s.kind === "untagged") return new Set();
	if (s.kind === "tag") return new Set([s.id]);
	return new Set(categories.find((c) => c.id === s.id)?.tagIds ?? []);
}

/** "Newsletters", "Acme" or "All emails": what the selection is called. */
export function keyLabel(key: string, tags: Tag[], categories: Category[]): string {
	const s = parseKey(key);
	if (s.kind === "all") return "All emails";
	if (s.kind === "untagged") return "Untagged";
	if (s.kind === "tag") return tags.find((t) => t.id === s.id)?.name ?? "?";
	return categories.find((c) => c.id === s.id)?.name ?? "?";
}

/** Does the selection still point at something that exists? */
export function keyExists(key: string, tags: Tag[], categories: Category[]): boolean {
	const s = parseKey(key);
	if (s.kind === "tag") return tags.some((t) => t.id === s.id);
	if (s.kind === "cat") return categories.some((c) => c.id === s.id);
	return true;
}
