import type { Category, DateGranularity, EmailRecord } from "../types";
import { UNTAGGED_KEY, catKey, parseKey, tagKey } from "../classify/engine";

/** Start of the bucket (local time) a date falls in, as a sortable key. */
export function bucketKey(date: Date, granularity: DateGranularity): string {
	const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
	if (granularity === "week") {
		// Weeks start on Monday.
		d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
	} else if (granularity === "month") {
		d.setDate(1);
	}
	return localIsoDate(d);
}

export function localIsoDate(d: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Every bucket key from `from` to `to`, so empty periods still show. */
export function bucketRange(from: Date, to: Date, granularity: DateGranularity, max = 400): string[] {
	const keys: string[] = [];
	const cur = new Date(bucketKey(from, granularity) + "T00:00:00");
	const end = bucketKey(to, granularity);
	while (keys.length < max) {
		const key = localIsoDate(cur);
		keys.push(key);
		if (key >= end) break;
		if (granularity === "day") cur.setDate(cur.getDate() + 1);
		else if (granularity === "week") cur.setDate(cur.getDate() + 7);
		else cur.setMonth(cur.getMonth() + 1);
	}
	return keys;
}

export interface Series {
	key: string;
	label: string;
	color: string;
	values: number[];
}

export const UNCAT_KEY = UNTAGGED_KEY;

/**
 * Which series a record contributes to when looking at the selection `key`:
 * - everything: one series per category ("cat:<id>"), plus one per tag in no category ("tag:<id>");
 * - a category: one per tag in it;
 * - a tag: that tag.
 * Untagged records are UNCAT_KEY. A record with several tags can return several keys.
 */
export function seriesKeysFor(record: EmailRecord, key: string, categories: Category[]): string[] {
	const sel = parseKey(key);
	if (!record.tags.length) return sel.kind === "all" || sel.kind === "untagged" ? [UNCAT_KEY] : [];
	if (sel.kind === "untagged") return [];
	if (sel.kind === "tag") return record.tags.includes(sel.id) ? [tagKey(sel.id)] : [];
	if (sel.kind === "cat") {
		const cat = categories.find((c) => c.id === sel.id);
		return cat ? record.tags.filter((id) => cat.tagIds.includes(id)).map(tagKey) : [];
	}
	const keys = new Set<string>();
	for (const id of record.tags) {
		const cats = categories.filter((c) => c.tagIds.includes(id));
		if (cats.length) for (const c of cats) keys.add(catKey(c.id));
		else keys.add(tagKey(id));
	}
	return [...keys];
}

/** Count records per bucket, split into series by `seriesOf`. */
export function countByBucket<T extends { date: string }>(
	records: T[],
	buckets: string[],
	granularity: DateGranularity,
	seriesOf: (r: T) => string[],
): Map<string, number[]> {
	const index = new Map(buckets.map((b, i) => [b, i]));
	const out = new Map<string, number[]>();
	for (const r of records) {
		const i = index.get(bucketKey(new Date(r.date), granularity));
		if (i === undefined) continue;
		for (const s of seriesOf(r)) {
			let arr = out.get(s);
			if (!arr) out.set(s, (arr = new Array<number>(buckets.length).fill(0)));
			arr[i]++;
		}
	}
	return out;
}

export function countBy(records: EmailRecord[], keysOf: (r: EmailRecord) => string[]): Map<string, number> {
	const out = new Map<string, number>();
	for (const r of records) for (const k of keysOf(r)) out.set(k, (out.get(k) ?? 0) + 1);
	return out;
}

/** True if any record would be counted in more than one series. */
export function hasOverlap(records: EmailRecord[], keysOf: (r: EmailRecord) => string[]): boolean {
	return records.some((r) => keysOf(r).length > 1);
}

/** 7 rows (Monday first) × 24 hours, local time. */
export function countByWeekdayHour(records: EmailRecord[]): number[][] {
	const grid = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
	for (const r of records) {
		const d = new Date(r.date);
		grid[(d.getDay() + 6) % 7][d.getHours()]++;
	}
	return grid;
}

export function countByDay(records: EmailRecord[]): Map<string, number> {
	const out = new Map<string, number>();
	for (const r of records) {
		const k = localIsoDate(new Date(r.date));
		out.set(k, (out.get(k) ?? 0) + 1);
	}
	return out;
}

export function topSenders(records: EmailRecord[], by: "address" | "domain", limit = 10): { label: string; count: number }[] {
	const counts = countBy(records, (r) => [by === "domain" ? r.fromDomain || "(unknown)" : r.from || "(unknown)"]);
	return [...counts.entries()]
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.slice(0, limit)
		.map(([label, count]) => ({ label, count }));
}

export function daysBetween(a: Date, b: Date): number {
	return Math.max(0, (b.getTime() - a.getTime()) / 86_400_000);
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** "45m", "3h", "1d 4h", "12d": short enough for a table cell. */
export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "–";
	if (ms < HOUR) return `${Math.max(1, Math.round(ms / 60_000))}m`;
	if (ms < DAY) return `${Math.round(ms / HOUR)}h`;
	const days = Math.floor(ms / DAY);
	const hours = Math.round((ms - days * DAY) / HOUR);
	if (days >= 10 || hours === 0) return `${Math.round(ms / DAY)}d`;
	return hours === 24 ? `${days + 1}d` : `${days}d ${hours}h`;
}

export function median(values: number[]): number | null {
	if (!values.length) return null;
	const s = [...values].sort((a, b) => a - b);
	const mid = Math.floor(s.length / 2);
	return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function mean(values: number[]): number | null {
	return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

/** Date and time in the reader's locale, e.g. "22 Nov 2026, 2:05 pm". */
export function formatDateTime(d: Date): string {
	return d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}
