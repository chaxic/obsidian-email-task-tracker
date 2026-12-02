import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { parseEmail } from "../src/ingest/parse";
import { buildRecord } from "../src/store/records";
import { DEFAULT_SETTINGS, DEFAULT_STATUS_RULES, emptyRule, type EmailRecord, type Task, type TaskSettings } from "../src/types";
import { buildTaskIndex, idLabelsFor, newIdTasks, newTask, recheckTaskHits } from "../src/classify/tasks";
import { spawnTemplateTasks, taskInTemplate, templateTaskTitle } from "../src/classify/templates";
import { withoutIds } from "../src/classify/taskIds";
import { normalizeTasks } from "../src/store/validate";

function fixture(name: string): ArrayBuffer {
	const buf = readFileSync(join(__dirname, "fixtures", "synthetic", name));
	return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

const none = { tags: [], matchedKeywords: [] };
const jobFiles = ["job-20117-a.eml", "job-20117-b.eml", "job-20120.eml", "job-reply-no-id.eml"];
const serviceFiles = readdirSync(join(__dirname, "fixtures", "synthetic"))
	.filter((f) => f.startsWith("ticket-10482-"))
	.sort();

function template(fields: Partial<Task> & { labels?: string[] } = {}): Task {
	const { labels = [], ...rest } = fields;
	return newTask("Sync errors", new Date("2026-11-01T00:00:00Z"), {
		id: "tpl",
		rule: { ...emptyRule(), anyOf: ["sync error"] },
		template: { idLabels: labels, skipped: [] },
		...rest,
	});
}

/** Import the fixtures the way the plugin does: build records against the tasks, then let templates start theirs. */
async function importAll(files: string[], tasks: Task[], settings: TaskSettings): Promise<{ records: EmailRecord[]; tasks: Task[] }> {
	const records: EmailRecord[] = [];
	for (const f of files) records.push(buildRecord(await parseEmail(fixture(f)), none, DEFAULT_SETTINGS, settings, tasks));
	const { created, adopted } = spawnTemplateTasks(tasks, records, settings);
	for (const a of adopted) a.task.parentId = a.parent.id;
	const all = [...tasks, ...created];
	recheckTaskHits(records, created);
	return { records, tasks: all };
}

describe("task templates", () => {
	const settings: TaskSettings = { idLabels: ["Job#"], statusRules: DEFAULT_STATUS_RULES };

	it("starts one task per ID among the emails its filter matches, named after the ID and subject", async () => {
		const { records, tasks } = await importAll(jobFiles, [template()], settings);
		const index = buildTaskIndex(tasks, records, settings);
		expect(index.tasks.map((t) => t.title)).toEqual(["Job# 20117 · Sync error", "Job# 20120 · Sync error"]);
		const [a, b] = index.tasks;
		// The reply without an ID joins through its thread.
		expect(a.records.map((r) => r.messageId)).toEqual(["synthetic-job-0001@example.com", "synthetic-job-0002@example.com", "synthetic-job-0004@example.com"]);
		expect(a.state.status).toBe("done");
		expect(b.state.status).toBe("waiting");
		// The template itself holds no emails and isn't a task in the list.
		expect(index.byId.has("tpl")).toBe(false);
		expect(index.templates).toHaveLength(1);
		expect(index.templates[0].children.map((c) => c.id)).toEqual([a.id, b.id]);
		expect(index.templates[0].counts).toEqual({ open: 0, waiting: 1, done: 1 });
		// The generic "a task per new ID" starts nothing extra, and running again starts nothing.
		expect(newIdTasks(tasks, records, settings)).toEqual([]);
		expect(spawnTemplateTasks(tasks, records, settings).created).toEqual([]);
	});

	it("takes in a task you already made for one of its IDs instead of starting another", async () => {
		const mine = newTask("ExampleDesk 20117 (mine)", new Date(), { id: "mine", rule: { ...emptyRule(), anyOf: ["Job# 20117"] } });
		const { records, tasks } = await importAll(jobFiles, [template(), mine], settings);
		expect(mine.parentId).toBe("tpl");
		const index = buildTaskIndex(tasks, records, settings);
		expect(index.tasks.map((t) => t.title)).toEqual(["ExampleDesk 20117 (mine)", "Job# 20120 · Sync error"]);
		expect(index.templates[0].children).toHaveLength(2);
	});

	it("needs both the filter and an ID: a filter that doesn't match starts nothing", async () => {
		const st: TaskSettings = { idLabels: [], statusRules: DEFAULT_STATUS_RULES };
		const off = await importAll(serviceFiles, [template({ labels: ["ExampleDesk"] })], st);
		expect(off.tasks).toHaveLength(1);

		const on = await importAll(serviceFiles, [template({ labels: ["ExampleDesk"], rule: { ...emptyRule(), anyOf: ["not updating"] } })], st);
		const index = buildTaskIndex(on.tasks, on.records, st);
		expect(index.tasks.map((t) => t.title)).toEqual(["ExampleDesk 10482 · Report not updating"]);
		expect(index.tasks[0].records).toHaveLength(7);
	});

	it("its tasks use the template's status phrases, milestones and tags", async () => {
		const st: TaskSettings = { idLabels: [], statusRules: DEFAULT_STATUS_RULES };
		const tpl = template({
			labels: ["ExampleDesk"],
			rule: { ...emptyRule(), anyOf: ["not updating"] },
			statusRules: { done: ["status resolved"], waiting: [], open: [] },
			milestones: ["quote"],
			tags: ["it"],
		});
		const { records, tasks } = await importAll(serviceFiles, [tpl], st);
		const [task] = buildTaskIndex(tasks, records, st).tasks;
		// Email 5 only asks whether it's alright to resolve; email 7 says "Status: Resolved".
		expect(task.state.status).toBe("done");
		expect(task.state.resolvedAt?.toISOString()).toBe("2026-11-17T20:25:10.000Z");
		expect(task.state.milestones.map((m) => m.phrase)).toEqual(["quote"]);
		expect(task.tags).toContain("it");
		// The task's own phrases win over the template's.
		task.task.statusRules = { done: [], waiting: [], open: [] };
		expect(buildTaskIndex(tasks, records, st).tasks[0].state.status).toBe("open");
	});

	it("doesn't start a task again for an ID you stopped tracking", async () => {
		const tpl = template();
		tpl.template!.skipped = ["Job# 20120"];
		const { tasks } = await importAll(jobFiles, [tpl], settings);
		expect(tasks.filter((t) => !t.template).map((t) => t.title)).toEqual(["Job# 20117 · Sync error"]);
	});

	it("uses its own ID labels, which are looked for at import too", async () => {
		const st: TaskSettings = { idLabels: [], statusRules: DEFAULT_STATUS_RULES };
		const tpl = template({ labels: ["Job#"] });
		expect(idLabelsFor(st, [tpl])).toEqual(["Job#"]);
		const { tasks } = await importAll(jobFiles, [tpl], st);
		expect(tasks.filter((t) => t.parentId === "tpl")).toHaveLength(2);
	});

	it("drafts a task in a template from one email", async () => {
		const record = buildRecord(await parseEmail(fixture("job-20120.eml")), none, DEFAULT_SETTINGS, settings);
		const t = taskInTemplate(record, template(), settings);
		expect(t).toMatchObject({ title: "Job# 20120 · Sync error", parentId: "tpl", include: [record.id], rule: { anyOf: ["Job# 20120"] } });
	});

	it("names tasks without repeating the ID", () => {
		expect(withoutIds("Sync error - Job#20120", ["Job#"])).toBe("Sync error");
		expect(templateTaskTitle("ExampleDesk 10482", "[EXTERNAL] ExampleDesk: 10482 Report not updating", ["ExampleDesk"])).toBe(
			"ExampleDesk 10482 · Report not updating",
		);
		expect(templateTaskTitle("Job# 1", null, ["Job#"])).toBe("Job# 1");
	});
});

describe("templates in storage", () => {
	it("keeps templates and their tasks; a task's template must exist and can't itself be in one", () => {
		const tasks = normalizeTasks(
			[
				{ id: "tpl", title: "T", template: { idLabels: ["Job#", "job #", 3], skipped: ["Job# 1", ""] }, parentId: "other" },
				{ id: "a", title: "A", parentId: "tpl" },
				{ id: "b", title: "B", parentId: "gone" },
				{ id: "c", title: "C", parentId: "a" },
				{ id: "d", title: "D" },
			],
			new Set(),
		);
		expect(tasks[0].template).toEqual({ idLabels: ["Job#"], skipped: ["Job# 1"] });
		expect(tasks[0].parentId).toBeUndefined();
		expect(tasks.map((t) => t.parentId)).toEqual([undefined, "tpl", undefined, undefined, undefined]);
		expect(tasks[4].template).toBeUndefined();
	});
});
