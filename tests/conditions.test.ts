import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { parseEmail } from "../src/ingest/parse";
import { extractFields } from "../src/ingest/fields";
import { conditionMatches, evaluateRule, type MatchInput } from "../src/classify/rules";
import { addStatusField, buildTaskIndex, newTask, recheckTaskHits, storedTaskInput } from "../src/classify/tasks";
import { extractTaskIds, idPattern } from "../src/classify/taskIds";
import { spawnTemplateTasks } from "../src/classify/templates";
import { buildRecord, parsedInput, reclassify } from "../src/store/records";
import { normalizeConditions, normalizeIdSpec, normalizeStatusFields, normalizeTasks } from "../src/store/validate";
import { DEFAULT_SETTINGS, DEFAULT_STATUS_RULES, emptyRule, type Condition, type Tag, type Task, type TaskSettings } from "../src/types";
import { classify } from "../src/classify/engine";

function fixture(name: string): ArrayBuffer {
	const buf = readFileSync(join(__dirname, "fixtures", "synthetic", name));
	return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

const email: MatchInput = {
	subject: "[EXTERNAL] ExampleDesk: 10482 Report not updating",
	body: "Hi Alex,\nCategory:     Portal Sync\nStatus:       Active\n[Changed Status from: New -> Resolved]",
	fromAddress: "helpdesk@example.test",
	fromName: "Test Helpdesk",
	to: "alex.example@example.test\nportal.support@example.test",
	fields: [
		{ label: "Category", value: "Portal Sync" },
		{ label: "Status", value: "Active" },
	],
};

const cond = (field: Condition["field"], strict: Condition["strict"], text: string, extra: Partial<Condition> = {}): Condition => ({ field, strict, text, ...extra });

describe("conditions", () => {
	it("look only in their own part of the email", () => {
		expect(conditionMatches(cond("subject", "loose", "[EXTERNAL] ExampleDesk:"), email)).toBe(true);
		expect(conditionMatches(cond("body", "loose", "[EXTERNAL] ExampleDesk:"), email)).toBe(false);
		expect(conditionMatches(cond("subject", "loose", "Portal Sync"), email)).toBe(false);
		expect(conditionMatches(cond("body", "loose", "Portal Sync"), email)).toBe(true);
		expect(conditionMatches(cond("to", "loose", "portal.support@example.test"), email)).toBe(true);
		expect(conditionMatches(cond("any", "loose", "portal.support@example.test"), email)).toBe(true);
	});

	it("loose ignores case, spacing and punctuation; exact keeps the punctuation", () => {
		expect(conditionMatches(cond("subject", "loose", "external exampledesk"), email)).toBe(true);
		expect(conditionMatches(cond("subject", "exact", "external exampledesk"), email)).toBe(false);
		expect(conditionMatches(cond("subject", "exact", "[external]  ExampleDesk:"), email)).toBe(true);
		// Whole words only, either way.
		expect(conditionMatches(cond("subject", "exact", "ServiceTra"), email)).toBe(false);
		expect(conditionMatches(cond("subject", "loose", "ServiceTra"), email)).toBe(false);
	});

	it("an exact sender compares the address, whatever the name", () => {
		expect(conditionMatches(cond("from", "exact", "Test Helpdesk <helpdesk@example.test>"), email)).toBe(true);
		expect(conditionMatches(cond("from", "exact", "Other Name <HELPDESK@example.test>"), email)).toBe(true);
		expect(conditionMatches(cond("from", "exact", "helpdesk@example.test.evil"), email)).toBe(false);
		expect(conditionMatches(cond("from", "exact", "Test Helpdesk"), email)).toBe(true);
		expect(conditionMatches(cond("from", "exact", "Test"), email)).toBe(false);
	});

	it("a field condition needs that label with that whole value, not the words in a comment", () => {
		const status = (value: string) => cond("body", "field", `Status: ${value}`, { label: "Status", value });
		expect(conditionMatches(status("Active"), email)).toBe(true);
		expect(conditionMatches(status("active"), email)).toBe(true);
		expect(conditionMatches(status("Resolved"), email)).toBe(false);
		expect(conditionMatches(cond("body", "field", "Status:: Act", { label: "Status:", value: "Act" }), email)).toBe(false);
	});

	it("can't be checked on a stored email when they need the body or recipients", () => {
		const stored: MatchInput = { subject: email.subject, body: "alex active", fromAddress: email.fromAddress, fromName: "", stored: true };
		expect(conditionMatches(cond("subject", "loose", "ExampleDesk"), stored)).toBe(true);
		expect(conditionMatches(cond("body", "loose", "Active"), stored)).toBe("unknown");
		expect(conditionMatches(cond("to", "exact", "alex.example@example.test"), stored)).toBe("unknown");
		expect(conditionMatches(cond("body", "field", "Status: Active", { label: "Status", value: "Active" }), stored)).toBe("unknown");
		expect(conditionMatches(cond("any", "exact", "ExampleDesk"), stored)).toBe(true);
		expect(conditionMatches(cond("any", "exact", "Portal"), stored)).toBe("unknown");
	});

	it("all have to match, on top of the rule's lists", () => {
		const rule = { ...emptyRule(), conditions: [cond("subject", "loose", "ExampleDesk"), cond("from", "exact", "helpdesk@example.test")] };
		expect(evaluateRule(rule, email).matched).toBe(true);
		expect(evaluateRule({ ...rule, noneOf: ["updating"] }, email).matched).toBe(false);
		expect(evaluateRule(rule, { ...email, fromAddress: "someone@example.test" }).matched).toBe(false);
		const withBody = { ...rule, conditions: [...rule.conditions, cond("body", "loose", "Portal")] };
		expect(evaluateRule(withBody, { ...email, stored: true })).toMatchObject({ matched: true, unknown: true });
	});
});

describe("re-checking stored emails", () => {
	it("keeps the hit from import when a condition needs the body", () => {
		const task = newTask("Portal", new Date(), { id: "t1", rule: { ...emptyRule(), conditions: [cond("subject", "loose", "ExampleDesk"), cond("body", "loose", "Portal Sync")] } });
		const base = { tags: [], matchedKeywords: [] };
		const hit = buildRecord({ ...parsedFrom(email), body: email.body }, base, DEFAULT_SETTINGS, settings, [task]);
		const miss = buildRecord({ ...parsedFrom(email), body: "Something else" }, base, DEFAULT_SETTINGS, settings, [task]);
		const otherSubject = buildRecord({ ...parsedFrom(email), subject: "Unrelated" }, base, DEFAULT_SETTINGS, settings, [task]);
		expect([hit.taskHits, miss.taskHits, otherSubject.taskHits]).toEqual([["t1"], [], []]);

		recheckTaskHits([hit, miss, otherSubject], [task]);
		expect([hit.taskHits, miss.taskHits, otherSubject.taskHits]).toEqual([["t1"], [], []]);

		// The subject condition can still be checked: changing it drops the hit.
		task.rule.conditions = [cond("subject", "loose", "REQ"), cond("body", "loose", "Portal Sync")];
		recheckTaskHits([hit], [task]);
		expect(hit.taskHits).toEqual([]);
		expect(storedTaskInput(hit).stored).toBe(true);
	});
});

const settings: TaskSettings = { idLabels: [], statusRules: DEFAULT_STATUS_RULES };

function parsedFrom(input: MatchInput) {
	return {
		source: "eml" as const,
		messageId: null,
		subject: input.subject,
		fromAddress: input.fromAddress,
		fromName: input.fromName,
		date: new Date("2026-11-11T00:00:00Z"),
		body: input.body,
		to: (input.to ?? "").split("\n").filter(Boolean),
	};
}

describe("extractFields", () => {
	it("reads plain-text label/value lines, not prose", () => {
		const fields = extractFields("Priority:     Medium\nStatus:\tActive\nAssigned to | Portal Support\nWe changed the status to resolved.\n[Changed Status from: Active -> Resolved]");
		expect(fields).toContainEqual({ label: "Priority", value: "Medium" });
		expect(fields).toContainEqual({ label: "Status", value: "Active" });
		expect(fields).toContainEqual({ label: "Assigned to", value: "Portal Support" });
		expect(fields.some((f) => f.label.toLowerCase() === "status" && /resolved/i.test(f.value))).toBe(false);
	});

	it("reads two-cell table rows from the HTML", () => {
		const html = "<table><tr><td class=lbl>Status</td><td><b>Active</b></td></tr><tr><th>Job#</th><td>10482</td><th>Title</th><td>Report not updating</td></tr></table>";
		const fields = extractFields("Status Active\nJob# 10482 Title Report not updating", html);
		expect(fields).toEqual(
			expect.arrayContaining([
				{ label: "Status", value: "Active" },
				{ label: "Job#", value: "10482" },
				{ label: "Title", value: "Report not updating" },
			]),
		);
	});

	it("leaves out the quoted history", () => {
		const body = "Status: Active\n\nOn Mon, 2 Nov 2026 at 09:15, Someone <a@example.test> wrote:\n> Status: Resolved";
		const html = "<table><tr><td>Status</td><td>Active</td></tr></table><blockquote><table><tr><td>Status</td><td>Resolved</td></tr></table></blockquote>";
		const fields = extractFields(body, html);
		expect(fields.filter((f) => f.label === "Status").map((f) => f.value)).toEqual(["Active"]);
	});
});

describe("ID specs", () => {
	it("narrow IDs to a shape and length", () => {
		const subject = "ExampleDesk: 10482 ref ExampleDesk: 123 and ExampleDesk: A1234";
		expect(extractTaskIds(subject, "", ["ExampleDesk"])).toEqual(["exampledesk:10482", "exampledesk:123", "exampledesk:A1234"]);
		expect(extractTaskIds(subject, "", [{ label: "ExampleDesk:", field: "subject", shape: "digits", length: 5 }])).toEqual(["exampledesk::10482"]);
		expect(idPattern("ExampleDesk", "digits")?.test("ExampleDesk 10482x")).toBe(false);
	});

	it("look only where they're told to", () => {
		const spec = { label: "Job#", field: "subject" as const, shape: "digits" as const };
		expect(extractTaskIds("No id here", "Job#: 10482", [spec])).toEqual([]);
		expect(extractTaskIds("No id here", "Job#: 10482", [{ ...spec, field: "body" as const }])).toEqual(["job#:10482"]);
	});

	it("survive loading; broken ones are dropped", () => {
		expect(normalizeIdSpec({ label: " ExampleDesk: ", field: "subject", shape: "digits", length: 5 })).toEqual({ label: "ExampleDesk:", field: "subject", shape: "digits", length: 5 });
		expect(normalizeIdSpec({ label: "x", field: "everywhere", shape: "digits" })).toBeUndefined();
		expect(normalizeIdSpec({ label: "x", field: "any", shape: "alnum", length: 99 })).toEqual({ label: "x", field: "any", shape: "alnum" });
	});
});

describe("loading conditions", () => {
	it("keeps well-formed ones only", () => {
		const out = normalizeConditions([
			{ field: "subject", strict: "loose", text: " ExampleDesk " },
			{ field: "body", strict: "field", label: "Status", value: "Active", text: "ignored" },
			{ field: "subject", strict: "field", label: "Status", value: "Active" },
			{ field: "body", strict: "field", label: "Status" },
			{ field: "nowhere", strict: "loose", text: "x" },
			{ field: "body", strict: "exact", text: "x".repeat(101) },
			"junk",
		]);
		expect(out).toEqual([
			{ field: "subject", strict: "loose", text: "ExampleDesk" },
			{ field: "body", strict: "field", text: "Status: Active", label: "Status", value: "Active" },
		]);
	});

	it("round-trips on a task", () => {
		const task = newTask("ExampleDesk", new Date("2026-11-01T00:00:00Z"), {
			id: "tpl",
			rule: { ...emptyRule(), conditions: [cond("subject", "loose", "[EXTERNAL] ExampleDesk:")] },
			template: { idLabels: [], skipped: [], idSpec: { label: "[EXTERNAL] ExampleDesk:", field: "subject", shape: "digits", length: 5 } },
		});
		const [back] = normalizeTasks([JSON.parse(JSON.stringify(task))], new Set());
		expect(back).toEqual(task);
	});
});

describe("ExampleDesk, built the way the import window builds it", () => {
	const files = readdirSync(join(__dirname, "fixtures", "synthetic"))
		.filter((f) => f.startsWith("ticket-10482-"))
		.sort();

	it("one task per 5-digit ID in the subject, from the helpdesk only", async () => {
		const parsed = await Promise.all(files.map((f) => parseEmail(fixture(f))));
		expect(parsedInput(parsed[0]).fields).toContainEqual({ label: "Status", value: "Active" });
		expect(parsedInput(parsed[6]).fields).toContainEqual({ label: "Status", value: "Resolved" });
		expect(parsedInput(parsed[6]).fields?.filter((f) => f.label === "Status").map((f) => f.value)).toEqual(["Resolved"]);

		const template: Task = newTask("ExampleDesk", new Date("2026-11-01T00:00:00Z"), {
			id: "tpl",
			rule: {
				...emptyRule(),
				conditions: [cond("subject", "loose", "[EXTERNAL] ExampleDesk:"), cond("from", "exact", "Test Helpdesk <helpdesk@example.test>")],
			},
			template: { idLabels: [], skipped: [], idSpec: { label: "[EXTERNAL] ExampleDesk:", field: "subject", shape: "digits", length: 5 } },
		});
		const records = parsed.map((p) => buildRecord(p, { tags: [], matchedKeywords: [] }, DEFAULT_SETTINGS, settings, [template]));
		expect(records.every((r) => r.taskHits.includes("tpl"))).toBe(true);
		expect(records[0].taskIds).toEqual(["[external]exampledesk::10482"]);

		const { created } = spawnTemplateTasks([template], records, settings);
		expect(created.map((t) => [t.title, t.rule.anyOf])).toEqual([["ExampleDesk 10482 · Report not updating", ["ExampleDesk 10482"]]]);

		const tasks = [template, ...created];
		recheckTaskHits(records, tasks);
		const [child] = buildTaskIndex(tasks, records, settings).tasks;
		expect(child.records).toHaveLength(7);
		// Re-checking stored emails keeps the template's hits: the sender and subject are stored.
		expect(records.every((r) => r.taskHits.includes("tpl"))).toBe(true);
	});

	it("closes when Status is Resolved, not when a comment mentions resolving", async () => {
		const parsed = await Promise.all(files.map((f) => parseEmail(fixture(f))));
		const template: Task = newTask("ExampleDesk", new Date("2026-11-01T00:00:00Z"), {
			id: "tpl",
			rule: { ...emptyRule(), conditions: [cond("subject", "loose", "ExampleDesk"), cond("from", "exact", "helpdesk@example.test")] },
			template: { idLabels: [], skipped: [], idSpec: { label: "ExampleDesk:", field: "subject", shape: "digits", length: 5 } },
		});
		expect(addStatusField(template, settings.statusRules, "open", "Status", "Active")).toEqual(["reopened", "not resolved", "still not working", "still an issue"]);
		expect(addStatusField(template, settings.statusRules, "done", "Status:", "Resolved")).toEqual([]);
		// The default "resolved" phrase still applies: it's the field that has to win.
		template.statusRules!.done = ["resolved"];

		const records = parsed.map((p) => buildRecord(p, { tags: [], matchedKeywords: [] }, DEFAULT_SETTINGS, settings, [template]));
		expect(records.map((r) => r.fieldHits)).toEqual([...Array(6).fill(["status=active"]), ["status=resolved"]]);
		const { created } = spawnTemplateTasks([template], records, settings);
		const tasks = [template, ...created];
		recheckTaskHits(records, tasks);
		const [child] = buildTaskIndex(tasks, records, settings).tasks;
		expect(child.records).toHaveLength(7);
		expect(child.state.status).toBe("done");
		expect(child.state.resolvedAt?.toISOString()).toBe("2026-11-17T20:25:10.000Z");
		expect(child.state.history.map((h) => [h.status, h.phrase])).toEqual([["done", "Status = Resolved"]]);
		expect(child.state.events.map((e) => e.signal?.field)).toEqual([true, true, true, true, true, true, true]);

		// Survives a save and load.
		const [back] = normalizeTasks([JSON.parse(JSON.stringify(template))], new Set());
		expect(back.statusFields).toEqual(template.statusFields);
		expect(normalizeStatusFields([{ status: "done", label: "Status", value: "Resolved" }, { status: "done", label: "status", value: "resolved" }, { status: "gone", label: "x", value: "y" }])).toHaveLength(1);
	});

	it("a status field moves out of another status when added again", () => {
		const t = newTask("x", new Date());
		addStatusField(t, settings.statusRules, "open", "Status", "Resolved");
		addStatusField(t, settings.statusRules, "done", "Status", "Resolved");
		expect(t.statusFields).toEqual([{ status: "done", label: "Status", value: "Resolved" }]);
	});

	it("another sender's email with the same subject isn't picked up", async () => {
		const parsed = await parseEmail(fixture(files[0]));
		const template = newTask("ExampleDesk", new Date(), { id: "tpl", rule: { ...emptyRule(), conditions: [cond("from", "exact", "helpdesk@example.test")] } });
		const record = buildRecord({ ...parsed, fromAddress: "spoof@example.test" }, { tags: [], matchedKeywords: [] }, DEFAULT_SETTINGS, settings, [template]);
		expect(record.taskHits).toEqual([]);
	});
});

describe("tags built from conditions", () => {
	const files = readdirSync(join(__dirname, "fixtures", "synthetic"))
		.filter((f) => f.startsWith("ticket-10482-"))
		.sort();
	const activeTag: Tag = {
		id: "active",
		name: "Active",
		requires: [],
		rule: { ...emptyRule(), conditions: [cond("from", "exact", "helpdesk@example.test"), cond("body", "field", "Status: Active", { label: "Status", value: "Active" })] },
	};

	it("tag at import from the body's fields, and keep the tag when filters run again", async () => {
		const parsed = await Promise.all(files.map((f) => parseEmail(fixture(f))));
		const records = parsed.map((p) => buildRecord(p, classify([activeTag], parsedInput(p)), DEFAULT_SETTINGS, settings));
		expect(records.map((r) => r.tags)).toEqual([...Array(6).fill(["active"]), []]);

		// Stored: the body is gone, so the field can't be checked; what import found stays.
		expect(reclassify(records, [activeTag])).toBe(0);
		expect(records.map((r) => r.tags)).toEqual([...Array(6).fill(["active"]), []]);

		// A condition that can be checked still decides: a different sender drops the tag.
		const other = { ...activeTag, rule: { ...activeTag.rule, conditions: [cond("from", "exact", "someone@example.test"), activeTag.rule.conditions![1]] } };
		expect(reclassify(records, [other])).toBe(6);
		expect(records.every((r) => r.tags.length === 0)).toBe(true);
	});
});

describe("sets of conditions (OR)", () => {
	it("match when every condition of one set matches", () => {
		const rule = {
			...emptyRule(),
			conditions: [cond("subject", "loose", "REQ"), cond("from", "exact", "helpdesk@example.test")],
			orGroups: [[cond("body", "loose", "Portal Sync"), cond("from", "exact", "helpdesk@example.test")]],
		};
		expect(evaluateRule(rule, email).matched).toBe(true);
		expect(evaluateRule({ ...rule, orGroups: [[cond("body", "loose", "Nowhere")]] }, email).matched).toBe(false);
		// Stored: the first set fails on the subject; the second needs the body, so it can't be told.
		expect(evaluateRule(rule, { ...email, stored: true })).toMatchObject({ matched: true, unknown: true });
		expect(normalizeTasks([{ ...newTask("x", new Date()), id: "x", rule }], new Set())[0].rule.orGroups).toHaveLength(1);
	});
});

describe("a task built on a tag", () => {
	it("tracks the emails that have the tag, also ones tagged later by hand", async () => {
		const files = readdirSync(join(__dirname, "fixtures", "synthetic")).filter((f) => f.startsWith("ticket-10482-")).sort();
		const parsed = await Promise.all(files.map((f) => parseEmail(fixture(f))));
		const tag: Tag = { id: "st", name: "ExampleDesk", requires: [], rule: { ...emptyRule(), conditions: [cond("subject", "loose", "ExampleDesk"), cond("from", "exact", "helpdesk@example.test")] } };
		const template = newTask("ExampleDesk", new Date("2026-11-01T00:00:00Z"), {
			id: "tpl",
			rule: { ...emptyRule(), tagIds: ["st"] },
			template: { idLabels: [], skipped: [], idSpec: { label: "ExampleDesk:", field: "subject", shape: "digits", length: 5 } },
		});
		const records = parsed.map((p) => buildRecord(p, classify([tag], parsedInput(p)), DEFAULT_SETTINGS, settings, [template]));
		expect(records.every((r) => r.tags.includes("st") && r.taskHits.includes("tpl"))).toBe(true);
		const { created } = spawnTemplateTasks([template], records, settings);
		expect(created.map((t) => t.title)).toEqual(["ExampleDesk 10482 · Report not updating"]);

		// Without its tag, a stored email no longer starts the template's tasks; tagged by hand, it does.
		const plain = newTask("Plain", new Date(), { id: "plain", rule: { ...emptyRule(), tagIds: ["st"] } });
		const other = { ...records[0], id: "other", tags: [] as string[], taskHits: [] as string[] };
		expect(buildTaskIndex([plain], [other], settings).tasks[0].records).toHaveLength(0);
		other.tags = ["st"];
		expect(buildTaskIndex([plain], [other], settings).tasks[0].records).toHaveLength(1);
	});
});
