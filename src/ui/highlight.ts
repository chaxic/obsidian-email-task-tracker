import type { MatchField } from "../types";
import type { ExplainSource, ExplainTerm, Explanation, HitRole } from "../classify/explain";

/** Writes a piece of the email's text, wrapping the words filters picked up in marks. */
export type TextWriter = (parent: HTMLElement, text: string, field: MatchField, quoted: boolean) => void;

const ROLE_TEXT: Record<HitRole, string> = {
	any: "mentions",
	all: "must mention",
	none: "never if it contains",
	sender: "from",
	cond: "needs",
	field: "needs the field",
	id: "task ID",
	open: "reopens when an email says",
	waiting: "marks waiting when an email says",
	done: "marks done when an email says",
	milestone: "milestone",
};

const KIND_TEXT: Record<ExplainSource["kind"], string> = { tag: "Tag", task: "Task", template: "Task", id: "", status: "", draft: "New" };

/** True for words that only count outside quoted history. */
export function countsOnlyFresh(term: ExplainTerm): boolean {
	return term.role === "open" || term.role === "waiting" || term.role === "done" || term.role === "milestone";
}

/**
 * A status or milestone phrase here didn't count: the email doesn't count as saying it, or it
 * does from its new text and this one is in the quoted reply.
 */
export function notCounted(term: ExplainTerm, quoted: boolean): boolean {
	return countsOnlyFresh(term) && (term.counted === false || (quoted && !term.quotedOnly));
}

/** "Tag Sync: mentions “sync error”". */
export function markTitle(source: ExplainSource, term: ExplainTerm, quoted: boolean): string {
	const who = [KIND_TEXT[source.kind], source.name].filter(Boolean).join(" ");
	let text = `${who}: ${ROLE_TEXT[term.role]} “${term.term}”`;
	if (notCounted(term, quoted)) text += quoted ? ". This is in the quoted reply, so it doesn't count." : ". It doesn't count for this email.";
	else if (term.decided) text += ". This decided the status.";
	return text;
}

/** The value marks and legend chips share, so a chip can find its marks. */
export function termKey(source: ExplainSource, term: ExplainTerm): string {
	return `${source.key}|${term.role}|${term.term}`;
}

interface Hit {
	start: number;
	end: number;
	source: ExplainSource;
	term: ExplainTerm;
}

/** Which hit colours a piece of text when several cover it: the task being built first, then tasks, tags, status phrases. */
const FILL_ORDER: ExplainSource["kind"][] = ["draft", "task", "template", "tag", "status"];

function fillRank(h: Hit): number {
	const i = FILL_ORDER.indexOf(h.source.kind);
	return i < 0 ? FILL_ORDER.length : i;
}

/**
 * A writer for this explanation. Text several hits cover is split at every edge, so each piece
 * shows them all: the fill comes from one hit (the task being built first), a task ID adds a
 * box around it, and a second fill adds a dotted line. Only text nodes are made: nothing from the
 * email is parsed as HTML.
 */
export function highlightWriter(ex: Explanation): TextWriter {
	const byField = new Map<MatchField, { source: ExplainSource; term: ExplainTerm }[]>();
	for (const source of ex.sources) {
		for (const term of source.terms) {
			for (const f of term.found) byField.set(f, [...(byField.get(f) ?? []), { source, term }]);
		}
	}
	return (parent, text, field, quoted) => {
		const hits: Hit[] = [];
		for (const { source, term } of byField.get(field) ?? []) {
			for (const [start, end] of term.find(text)) if (end > start) hits.push({ start, end, source, term });
		}
		if (!hits.length) {
			parent.appendText(text);
			return;
		}
		const edges = [...new Set([0, text.length, ...hits.flatMap((h) => [h.start, h.end])])].filter((x) => x >= 0 && x <= text.length).sort((a, b) => a - b);
		for (let i = 0; i + 1 < edges.length; i++) {
			const from = edges[i];
			const to = edges[i + 1];
			const piece = text.slice(from, to);
			const here = hits.filter((h) => h.start <= from && h.end >= to);
			if (!here.length) {
				parent.appendText(piece);
				continue;
			}
			const ids = here.filter((h) => h.term.role === "id");
			const fills = here.filter((h) => h.term.role !== "id").sort((a, b) => fillRank(a) - fillRank(b));
			const main = fills[0] ?? ids[0];
			const cls = ["ett-hit", `ett-hit-${main.source.kind}`, `ett-role-${main.term.role}`];
			if (main.term.tone) cls.push(`ett-tone-${main.term.tone}`);
			if (notCounted(main.term, quoted)) cls.push("is-not-counted");
			if (main.source.outcome !== "matched") cls.push("is-unmatched");
			if (fills.length && ids.length) cls.push("has-id");
			if (fills.length > 1) cls.push("is-multi");
			const title = [...fills, ...ids].map((h) => markTitle(h.source, h.term, quoted));
			// Something saved found it (not only what the builder is drafting): a click opens it.
			if (here.some((h) => h.source.kind !== "draft")) title.push("Click to open it in the builder");
			const mark = parent.createEl("mark", {
				cls,
				text: piece,
				attr: {
					"data-src": main.source.key,
					"data-term": termKey(main.source, main.term),
					// Every hit here, so focusing one that doesn't set the colour still finds it.
					"data-srcs": [...new Set(here.map((h) => h.source.key))].join("\n"),
					"data-terms": here.map((h) => termKey(h.source, h.term)).join("\n"),
					title: [...new Set(title)].join("\n"),
				},
			});
			if (main.source.color) mark.setCssProps({ "--ett-hit-color": main.source.color });
		}
	};
}

/**
 * Plain text written line by line, so lines quoted with ">" and everything after a reply header
 * are marked as quoted (status phrases there don't count).
 */
export function writePlain(parent: HTMLElement, text: string, quotedFrom: number, write: TextWriter): void {
	let at = 0;
	let run = "";
	let runQuoted = false;
	const flush = () => {
		if (run) write(parent, run, "body", runQuoted);
		run = "";
	};
	for (const line of text.split(/(?<=\n)/)) {
		const quoted = at >= quotedFrom || /^\s*>/.test(line);
		if (quoted !== runQuoted) {
			flush();
			runQuoted = quoted;
		}
		run += line;
		at += line.length;
	}
	flush();
}
