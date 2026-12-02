import { createHash } from "crypto";
import type { IdSpec } from "../types";
import { stripQuoted } from "../ingest/text";
import { unique } from "./rules";

/**
 * An ID label: just its text (the ID follows it anywhere, made of letters, digits and dashes),
 * or a template's ID spec, which also says where to look and what the ID looks like.
 */
export type IdLabel = string | IdSpec;

/** The label's text. */
export function labelText(label: IdLabel): string {
	return typeof label === "string" ? label : label.label;
}

/** Does this label look for IDs in the subject (or the body)? */
function looksIn(label: IdLabel, where: "subject" | "body"): boolean {
	return typeof label === "string" || label.field === "any" || label.field === where;
}

function labelPattern(label: IdLabel): RegExp | null {
	return typeof label === "string" ? idPattern(label) : idPattern(label.label, label.shape, label.length);
}

const MAX_IDS = 5;
const MAX_ID_LENGTH = 30;

/** "Job #" and "job#" are the same label: lower case, no spaces. */
export function normLabel(label: string): string {
	return label.toLowerCase().replace(/\s+/g, "");
}

const patternCache = new Map<string, RegExp>();

/**
 * The label (spaces optional, case ignored), an optional ":", "#", "." or "-",
 * then an ID made of letters, digits and dashes. Matches "Job# 20117", "Job#20117",
 * "job #: 20117" and "JOB# A-20117". Callers check that the ID has a digit.
 *
 * With a shape the ID is narrower: only digits, or only letters and digits; with a length,
 * exactly that many.
 */
export function idPattern(label: string, shape?: IdSpec["shape"], length?: number): RegExp | null {
	const norm = normLabel(label);
	if (!norm) return null;
	const cacheKey = `${norm}|${shape ?? ""}|${length ?? ""}`;
	let re = patternCache.get(cacheKey);
	if (!re) {
		const body = [...norm].map((ch) => ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s*");
		const start = /[\p{L}\p{N}]/u.test(norm[0]) ? "(?<![\\p{L}\\p{N}])" : "";
		const count = length ? `{${length}}` : "+";
		const value =
			shape === "digits" ? `(\\p{N}${count})` : shape === "alnum" ? `([\\p{L}\\p{N}]${count})` : "([\\p{L}\\p{N}](?:[\\p{L}\\p{N}-]*[\\p{L}\\p{N}])?)";
		re = new RegExp(`${start}${body}\\s*[:#.\\-]?\\s*${value}(?![\\p{L}\\p{N}])`, "giu");
		patternCache.set(cacheKey, re);
	}
	re.lastIndex = 0;
	return re;
}

/** Stored form of an ID: "job#:20117". */
export function idKey(label: string, value: string): string {
	return `${normLabel(label)}:${value.toUpperCase()}`;
}

export function splitIdKey(key: string): { label: string; value: string } {
	const i = key.lastIndexOf(":");
	return i < 0 ? { label: "", value: key } : { label: key.slice(0, i), value: key.slice(i + 1) };
}

function idsIn(text: string, labels: IdLabel[], where: "subject" | "body"): string[] {
	const out: string[] = [];
	for (const label of labels) {
		if (!looksIn(label, where)) continue;
		const re = labelPattern(label);
		if (!re) continue;
		for (const m of text.matchAll(re)) {
			const value = m[1];
			if (value.length <= MAX_ID_LENGTH && /\p{N}/u.test(value)) out.push(idKey(labelText(label), value));
		}
	}
	return out;
}

/**
 * Task IDs in an email for the given labels: subject first, then the new part of the
 * body, then quoted history. Only IDs that follow a label you configured are kept.
 */
export function extractTaskIds(subject: string, body: string, labels: IdLabel[]): string[] {
	if (!labels.length) return [];
	const fresh = stripQuoted(body);
	return unique([...idsIn(subject, labels, "subject"), ...idsIn(fresh, labels, "body"), ...idsIn(body, labels, "body")]).slice(0, MAX_IDS);
}

/** ID labels worth looking for: trimmed, non-empty, each once (an ID spec is its own label). */
export function cleanLabels<T extends IdLabel>(labels: T[]): T[] {
	const out: T[] = [];
	const seen = new Set<string>();
	for (const l of labels) {
		const t = (typeof l === "string" ? l.trim() : Object.assign({}, l, { label: labelText(l).trim() })) as T;
		const n = normLabel(labelText(t));
		const key = typeof t === "string" ? n : `${n}|${t.field}|${t.shape}|${t.length ?? ""}`;
		if (n && !seen.has(key)) {
			seen.add(key);
			out.push(t);
		}
	}
	return out;
}

/** IDs found earlier are kept: the body they may have come from is gone. */
export function mergeIds(existing: string[], found: string[]): string[] {
	return unique([...existing, ...found]).slice(0, MAX_IDS);
}

const REPLY_PREFIX = /^\s*(?:(?:re|fw|fwd|aw|sv|wg|antw|tr)\s*(?:\[\d+\])?\s*:|\[[^\]]{1,20}\])\s*/i;

/** Subject without RE:/FW: prefixes or tags like [EXT], lower case, spaces collapsed. */
export function threadSubject(subject: string): string {
	let s = subject;
	for (let prev = ""; prev !== s; ) {
		prev = s;
		s = s.replace(REPLY_PREFIX, "");
	}
	return s.toLowerCase().replace(/\s+/g, " ").trim();
}

/** Short hash of the thread subject; "" when there's no subject to go on. */
export function threadKeyOf(subject: string): string {
	const s = threadSubject(subject);
	return s ? createHash("sha256").update(s).digest("hex").slice(0, 16) : "";
}

/** "Job# 20117", using your own spelling of the label. */
export function displayKey(labels: IdLabel[], key: string): string {
	const { label, value } = splitIdKey(key);
	const found = labels.find((l) => normLabel(labelText(l)) === label);
	const configured = found ? labelText(found).trim() : label;
	return `${configured} ${value}`;
}

/**
 * The last word of a label, to match an ID loosely by: "[EXTERNAL] ExampleDesk:" → "ExampleDesk".
 * Empty when the label has no letters or digits.
 */
export function labelAnchor(label: string): string {
	const runs = label.match(/[\p{L}\p{N}]+/gu) ?? [];
	return runs[runs.length - 1] ?? "";
}

/**
 * Where IDs for these labels appear in the text (label included), with the stored key of each.
 * With `where`, labels that don't look in that part of the email are left out.
 */
export function findIdSpans(text: string, labels: IdLabel[], where?: "subject" | "body"): { start: number; end: number; key: string }[] {
	const out: { start: number; end: number; key: string }[] = [];
	for (const label of labels) {
		if (where && !looksIn(label, where)) continue;
		const re = labelPattern(label);
		if (!re) continue;
		for (const m of text.matchAll(re)) {
			const value = m[1];
			if (value.length <= MAX_ID_LENGTH && /\p{N}/u.test(value)) out.push({ start: m.index, end: m.index + m[0].length, key: idKey(labelText(label), value) });
			if (out.length >= 50) return out;
		}
	}
	return out;
}

/** The text with IDs for these labels taken out, e.g. "Sync error - Job#20120" → "Sync error". */
export function withoutIds(text: string, labels: IdLabel[]): string {
	let out = text;
	for (const label of labels) {
		const re = labelPattern(label);
		if (re) out = out.replace(re, " ");
	}
	return out
		.replace(/\s+/g, " ")
		.replace(/^[\s:#|·,;.()[\]-]+|[\s:#|·,;.()[\]-]+$/gu, "")
		.trim();
}
