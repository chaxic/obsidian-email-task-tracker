import type { FieldPair } from "../types";
import { normFieldLabel, normFieldValue } from "../classify/rules";
import { stripQuoted } from "./text";

const MAX_PAIRS = 200;
const MAX_LABEL = 60;
const MAX_VALUE = 200;

/**
 * Label/value pairs in an email's body, such as a two-cell table row "Status | Active" or a
 * line "Status:   Active". Status fields and strict body conditions are matched against
 * these, so "Status Active" only counts when Active is the Status, not somewhere in a comment.
 * Pairs in the quoted history are left out. Nothing here is stored.
 */
export function extractFields(body: string, html?: string): FieldPair[] {
	const fresh = stripQuoted(body);
	const out: FieldPair[] = [];
	const seen = new Set<string>();
	const add = (label: string, value: string) => {
		const l = label.replace(/\s+/g, " ").trim();
		const v = value.replace(/\s+/g, " ").trim();
		if (!normFieldLabel(l) || !v || l.length > MAX_LABEL || v.length > MAX_VALUE) return;
		const key = `${normFieldLabel(l)}=${normFieldValue(v)}`;
		if (seen.has(key) || out.length >= MAX_PAIRS) return;
		seen.add(key);
		out.push({ label: l, value: v });
	};

	if (html) {
		// Only rows that also appear in the new part of the plain text, so quoted tables don't count.
		const freshWords = ` ${words(fresh)} `;
		for (const [label, value] of tableRows(html)) {
			if (!fresh.trim() || freshWords.includes(` ${words(`${label} ${value}`)} `)) add(label, value);
		}
	}
	for (const line of fresh.split("\n")) {
		const m = LINE_PAIR.exec(line);
		if (m) add(m[1], m[2]);
	}
	return out;
}

/**
 * "Label: value", "Label | value", "Label = value", "Label<tab>value" or "Label   value"
 * (two or more spaces, as in a plain-text table). The label is short and has no sentence
 * punctuation, so "[Changed Status from: Active -> Resolved]" gives the label
 * "[Changed Status from", never "Status".
 */
const LINE_PAIR = /^[ \t]*([^\s:|=][^\n:|=\t]{0,59}?)(?:[ \t]*[:|=][ \t]*|\t+[ \t]*| {2,})(\S[^\n]*?)[ \t]*$/;

/** Only the letters and digits, lower case, one space between runs. */
function words(text: string): string {
	return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ");
}

/** Each table row's cells, paired up: cells 1 and 2, then 3 and 4. */
function tableRows(html: string): [string, string][] {
	const rows: string[][] = [];
	if (typeof DOMParser !== "undefined") {
		const doc = new DOMParser().parseFromString(html, "text/html");
		doc.querySelectorAll("script, style, head").forEach((el) => el.remove());
		doc.querySelectorAll("tr").forEach((tr) => {
			const cells = Array.from(tr.children).filter((c) => c.tagName === "TD" || c.tagName === "TH");
			rows.push(cells.map((c) => c.textContent ?? ""));
		});
	} else {
		// Outside the browser (unit tests): rows without nested tables are enough.
		for (const tr of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
			const cells = [...tr[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => decode(c[1].replace(/<[^>]+>/g, " ")));
			rows.push(cells);
		}
	}
	const out: [string, string][] = [];
	for (const cells of rows) {
		for (let i = 0; i + 1 < cells.length; i += 2) out.push([cells[i], cells[i + 1]]);
	}
	return out;
}

function decode(s: string): string {
	return s
		.replace(/&nbsp;/gi, " ")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&quot;/gi, '"')
		.replace(/&#39;|&apos;/gi, "'")
		.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
		.replace(/&amp;/gi, "&");
}
