import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import { parseEmail, type ParsedEmail } from "../src/ingest/parse";
import { buildRecord, parsedInput } from "../src/store/records";
import { DEFAULT_SETTINGS, DEFAULT_STATUS_RULES, emptyRule, type Tag, type Task, type TaskSettings } from "../src/types";
import { buildTaskIndex, newTask } from "../src/classify/tasks";
import { explainEmail, progressSource, type ExplainContext, type Explanation } from "../src/classify/explain";
import { containsPhrase, containsTerm, findSpans, matchesFlexibly } from "../src/classify/rules";
import { findIdSpans } from "../src/classify/taskIds";
import { isReplyHeader, quotedStart, stripQuoted } from "../src/ingest/text";
import { highlightWriter, writePlain } from "../src/ui/highlight";

function fixture(name: string): ArrayBuffer {
	const buf = readFileSync(join(__dirname, "fixtures", "synthetic", name));
	return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

const settings: TaskSettings = { idLabels: ["Job#"], statusRules: DEFAULT_STATUS_RULES };

function tag(id: string, rule: Partial<Tag["rule"]>): Tag {
	return { id, name: id, rule: { ...emptyRule(), ...rule }, requires: [] };
}

function context(parsed: ParsedEmail, tags: Tag[], tasks: Task[]): ExplainContext {
	const record = buildRecord(parsed, { tags: [], matchedKeywords: [] }, DEFAULT_SETTINGS, settings, tasks);
	const index = buildTaskIndex(tasks, [record], settings);
	return { tags, categories: [{ id: "c", name: "IT", color: "#3366cc", tagIds: ["sync"] }], tasks, taskSettings: settings, record, onTasks: index.ofRecord.get(record.id) ?? [] };
}

const input = (p: ParsedEmail) => ({ subject: p.subject, body: p.body, fromAddress: p.fromAddress, fromName: p.fromName });

describe("findSpans", () => {
	it("finds each kind of match where the yes/no matchers do", () => {
		const text = "Sync  error on Job#20120. Status: Resolved. ExampleDesk: 10482";
		expect(findSpans(text, "sync error", "term")).toEqual([[0, 11]]);
		expect(containsTerm(text, "sync error")).toBe(true);
		const [[s, e]] = findSpans(text, "status resolved", "phrase");
		expect(text.slice(s, e)).toBe("Status: Resolved");
		expect(containsPhrase(text, "status resolved")).toBe(true);
		const [[a, b]] = findSpans(text, "exampledesk 10482", "flexible");
		expect(text.slice(a, b)).toBe("ExampleDesk: 10482");
		expect(matchesFlexibly(text, "job# 20120")).toBe(true);
		expect(findSpans(text, "report", "term")).toEqual([]);
		expect(findSpans(text, "  ", "term")).toEqual([]);
	});

	it("finds task IDs with their label", () => {
		const text = "Sync error - Job#20120 and Job# pending";
		expect(findIdSpans(text, ["Job#"]).map((s) => [text.slice(s.start, s.end), s.key])).toEqual([["Job#20120", "job#:20120"]]);
	});
});

describe("explainEmail", () => {
	it("says which tag, task and ID each word belongs to, and where it is", async () => {
		const parsed = await parseEmail(fixture("job-20120.eml"));
		const tags = [tag("sync", { anyOf: ["sync error"] }), tag("vendor", { anyOf: ["vendor"], noneOf: ["patch"] }), tag("report", { anyOf: ["sync"], allOf: ["report"] })];
		const task = newTask("Job# 20120", new Date(), { id: "t1", rule: { ...emptyRule(), anyOf: ["Job# 20120"] } });
		const ex = explainEmail(input(parsed), context(parsed, tags, [task]));
		const byKey = new Map(ex.sources.map((s) => [s.key, s]));

		const sync = byKey.get("tag:sync")!;
		expect(sync).toMatchObject({ outcome: "matched", note: "Tagged", color: "#3366cc" });
		expect(sync.terms.map((t) => [t.term, t.role, t.found])).toEqual([["sync error", "any", ["subject", "body"]]]);

		expect(byKey.get("tag:vendor")).toMatchObject({ outcome: "blocked", note: "Blocked by “patch”" });
		expect(byKey.get("tag:report")).toMatchObject({ outcome: "partial", note: "Needs “report” too" });

		expect(byKey.get("task:t1")).toMatchObject({ outcome: "matched", note: "On this task" });
		expect(byKey.get("ids")!.terms.map((t) => [t.term, t.found])).toEqual([["Job# 20120", ["subject"]]]);

		const status = byKey.get("status:t1")!;
		expect(status.note).toBe("Marks waiting via “waiting on”");
		expect(status.terms.find((t) => t.decided)?.term).toBe("waiting on");
	});

	it("leaves out filters that found nothing", async () => {
		const parsed = await parseEmail(fixture("job-20120.eml"));
		const ex = explainEmail(input(parsed), context(parsed, [tag("acme", { anyOf: ["acme"] })], []));
		expect(ex.sources.map((s) => s.key)).toEqual(["ids"]);
	});

	it("says when a status phrase is only in the quoted reply", () => {
		const parsed: ParsedEmail = {
			subject: "RE: Job# 5",
			fromAddress: "a@example.test",
			fromName: "A",
			body: "Thanks, still looking.\n\nOn Mon, 2 Nov 2026 at 09:15, B <b@example.test> wrote:\n> This is resolved now.",
			messageId: "m1",
			date: new Date("2026-11-02T10:00:00Z"),
			source: "eml",
		} as ParsedEmail;
		const task = newTask("Job# 5", new Date(), { id: "t5", rule: { ...emptyRule(), anyOf: ["Job# 5"] } });
		// The saved keywords come from the whole email, so "resolved" still counts; the panel says where it was.
		const ctx = context(parsed, [], [task]);
		let status = explainEmail(input(parsed), ctx).sources.find((s) => s.key === "status:t5")!;
		expect(status.note).toBe("Marks done via “resolved”, though it's only in the quoted reply");
		expect(status.terms[0]).toMatchObject({ term: "resolved", quotedOnly: true, counted: true, decided: true });
		// Without it among the keywords, it doesn't count.
		ctx.record.keywords = ctx.record.keywords.filter((k) => k !== "resolved");
		status = explainEmail(input(parsed), ctx).sources.find((s) => s.key === "status:t5")!;
		expect(status.note).toBe("No status change: “resolved” only in the quoted reply");
		expect(status.terms[0]).toMatchObject({ quotedOnly: true, counted: false, decided: false });
	});

	it("explains templates and tasks joined without a word match", async () => {
		const tpl = newTask("Sync errors", new Date(), { id: "tpl", rule: { ...emptyRule(), anyOf: ["sync error"] }, template: { idLabels: [], skipped: [] } });
		const parsed = await parseEmail(fixture("job-reply-no-id.eml"));
		const byHand = newTask("Mine", new Date(), { id: "mine" });
		const ctx = context(parsed, [], [tpl, byHand]);
		byHand.include = [ctx.record.id];
		ctx.onTasks = buildTaskIndex([tpl, byHand], [ctx.record], settings).ofRecord.get(ctx.record.id) ?? [];
		const ex = explainEmail(input(parsed), ctx);
		expect(ex.sources.find((s) => s.key === "template:tpl")).toMatchObject({ kind: "template", outcome: "matched" });
		expect(ex.sources.find((s) => s.key === "task:mine")).toMatchObject({ outcome: "matched", note: "On this task: you added it by hand", terms: [] });
	});

	it("gives each condition the colour of the part of the email it looks in, and says what's missing", async () => {
		const parsed = await parseEmail(fixture("ticket-10482-1-opened.eml"));
		const task = newTask("ExampleDesk", new Date(), {
			id: "st",
			rule: {
				...emptyRule(),
				conditions: [
					{ field: "subject", strict: "loose", text: "ExampleDesk" },
					{ field: "from", strict: "exact", text: "helpdesk@example.test" },
					{ field: "body", strict: "field", text: "Status: Active", label: "Status", value: "Active" },
				],
			},
		});
		const source = (t: Task) => explainEmail(parsedInput(parsed), context(parsed, [], [t])).sources.find((s) => s.key === "task:st")!;
		expect(source(task).terms.map((t) => [t.role, t.tone, t.found])).toEqual([
			["cond", "subject", ["subject"]],
			["cond", "from", ["from"]],
			["field", "body", ["body"]],
		]);
		const other = { ...task, rule: { ...task.rule, conditions: [...task.rule.conditions!, { field: "from" as const, strict: "exact" as const, text: "someone@example.test" }] } };
		expect(source(other)).toMatchObject({ outcome: "partial", note: "Needs From: “someone@example.test”" });
	});
});

describe("quoted text", () => {
	it("finds where the quoted history starts, as stripQuoted does", () => {
		const body = "New text\n> old line\nmore\nOn Mon, 2 Nov 2026, B wrote:\nold";
		expect(body.slice(0, quotedStart(body))).toBe("New text\n> old line\nmore\n");
		expect(stripQuoted(body)).toBe("New text\nmore\n");
		expect(isReplyHeader("-----Original Message-----")).toBe(true);
		expect(isReplyHeader("Hello")).toBe(false);
	});

	it("writes plain text in runs, marking quoted lines and everything after the reply header", () => {
		const body = "New\n> old\nmore\nOn Mon, B wrote:\nold";
		const runs: [string, boolean][] = [];
		writePlain({} as HTMLElement, body, quotedStart(body), (_p, text, _f, quoted) => runs.push([text, quoted]));
		expect(runs).toEqual([
			["New\n", false],
			["> old\n", true],
			["more\n", false],
			["On Mon, B wrote:\nold", true],
		]);
	});
});

describe("highlights", () => {
	/** Just enough of an element to record what the writer makes. */
	function fakeParent() {
		const out: { text: string; cls?: string[]; attr?: Record<string, string> }[] = [];
		const el = {
			appendText: (text: string) => out.push({ text }),
			createEl: (_tag: string, o: { cls: string[]; text: string; attr: Record<string, string> }) => {
				out.push({ text: o.text, cls: o.cls, attr: o.attr });
				return { setCssProps: () => undefined };
			},
		};
		return { el: el as unknown as HTMLElement, out };
	}

	it("shows every hit where a condition and a task ID cover the same text, losing none of it", () => {
		const text = "[EXTERNAL] ExampleDesk: 10482 Report not updating";
		const at = (s: string) => [text.indexOf(s), text.indexOf(s) + s.length] as [number, number];
		const ex = {
			sources: [
				{ key: "ids", kind: "id", id: null, name: "Task IDs", color: null, outcome: "matched", note: "", terms: [{ term: "ExampleDesk 10482", role: "id", found: ["subject"], find: () => [at("ExampleDesk: 10482")] }] },
				{ key: "draft:d", kind: "draft", id: "d", name: "New", color: null, outcome: "matched", note: "", terms: [{ term: "Subject: “ExampleDesk”", role: "cond", tone: "subject", found: ["subject"], find: () => [at("ExampleDesk")] }] },
			],
		} as unknown as Explanation;
		const { el, out } = fakeParent();
		highlightWriter(ex)(el, text, "subject", false);
		expect(out.map((o) => o.text).join("")).toBe(text);
		const marks = out.filter((o) => o.cls);
		expect(marks.map((m) => [m.text, m.cls!.includes("has-id"), m.cls!.find((c) => c.startsWith("ett-hit-"))])).toEqual([
			["ExampleDesk", true, "ett-hit-draft"],
			[": 10482", false, "ett-hit-id"],
		]);
		expect(marks[0].cls).toContain("ett-tone-subject");
		expect(marks[0].attr!["data-srcs"].split("\n").sort()).toEqual(["draft:d", "ids"]);
	});
});

describe("progressSource", () => {
	it("explains an unsaved task's status fields and phrases from the email itself", async () => {
		const parsed = await parseEmail(fixture("ticket-10482-7-resolved.eml"));
		const record = buildRecord(parsed, { tags: [], matchedKeywords: [] }, DEFAULT_SETTINGS, settings);
		const task = newTask("Draft", new Date(), {
			id: "draft",
			statusRules: { open: [], waiting: [], done: ["ticket is now resolved"] },
			statusFields: [
				{ status: "open", label: "Status", value: "Active" },
				{ status: "done", label: "Status", value: "Resolved" },
			],
		});
		const src = progressSource(task, record, parsedInput(parsed), settings, "status:draft", "Draft", "draft", true)!;
		expect(src.terms.map((t) => [t.role, t.term, t.counted])).toEqual([
			["done", "Status = Resolved", true],
			["done", "ticket is now resolved", true],
		]);
		expect(src.note).toBe("Marks done via “Status = Resolved”");
	});
});
