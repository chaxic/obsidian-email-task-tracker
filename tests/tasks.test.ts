import { describe, expect, it } from "vitest";
import {
	addMilestone,
	addStatusPhrase,
	allPhrases,
	assignTasks,
	buildTaskIndex,
	cleanSelection,
	selectionKind,
	detectPhrases,
	newIdTasks,
	newTask,
	notesOf,
	recheckTaskHits,
	signalFor,
	storedTaskInput,
	taskFromRecord,
	taskMatches,
	taskState,
	taskTracking,
} from "../src/classify/tasks";
import { matchesFlexibly } from "../src/classify/rules";
import { extractTaskIds, threadKeyOf } from "../src/classify/taskIds";
import { htmlToText, stripQuoted } from "../src/ingest/text";
import { migrate } from "../src/store/records";
import { DEFAULT_STATUS_RULES, emptyRule, type EmailRecord, type Task, type TaskSettings } from "../src/types";

const settings: TaskSettings = { idLabels: ["Job#"], statusRules: structuredClone(DEFAULT_STATUS_RULES) };

function email(id: string, date: string, statusPhrases: string[], extra: Partial<EmailRecord> = {}): EmailRecord {
	return {
		id,
		fingerprint: id,
		messageId: null,
		subject: "Office move",
		from: "a@example.com",
		fromDomain: "example.com",
		date,
		importedAt: date,
		source: "eml",
		tags: ["t"],
		matchedKeywords: [],
		keywords: [],
		statusPhrases,
		taskIds: [],
		threadKey: "",
		taskHits: [],
		...extra,
	};
}

function task(id: string, fields: Partial<Task> = {}): Task {
	return { ...newTask(id, new Date("2026-11-01T00:00:00.000Z")), id, ...fields };
}

const mentions = (...anyOf: string[]) => ({ ...emptyRule(), anyOf });

describe("stripQuoted", () => {
	it("drops Gmail and Outlook reply history and > quotes", () => {
		const gmail = "All sorted now.\n\nOn Mon, 2 Nov 2026 at 09:15, Sam <sam@example.com>\nwrote:\n> Is this resolved yet?";
		expect(stripQuoted(gmail)).toBe("All sorted now.\n\n");
		const outlook = "Still not working.\n\nFrom: Sam\nSent: Monday\nTo: You\nSubject: Re: move\n\nThe task is resolved.";
		expect(stripQuoted(outlook)).not.toContain("resolved");
		expect(stripQuoted("Thanks\n> resolved\nBye")).toBe("Thanks\nBye");
	});
});

describe("detectPhrases", () => {
	it("finds phrases in the new text only, including the subject", () => {
		const found = detectPhrases("Re: Office move approved", "Great, the task is resolved.\n> waiting on approval", allPhrases(settings, [task("m", { milestones: ["approved"] })]));
		expect(found).toEqual(expect.arrayContaining(["approved", "resolved"]));
		expect(found).not.toContain("waiting on");
	});

	it("looks for every task's own phrases and milestones on top of the defaults", () => {
		const own = task("o", { statusRules: { done: ["Shipped"], waiting: [], open: [] }, milestones: ["booked"] });
		expect(allPhrases(settings, [own])).toEqual(expect.arrayContaining(["shipped", "resolved", "booked"]));
	});

	it("finds a 'status resolved' field however the table was flattened", () => {
		const html = "<table><tr><td>Status</td><td>Resolved</td></tr></table>";
		expect(detectPhrases("Job", htmlToText(html), ["status resolved"])).toEqual(["status resolved"]);
		for (const body of ["Status: Resolved", "Status\tResolved", "Status\nResolved", "Status | Resolved"]) {
			expect(detectPhrases("Job", body, ["status resolved"])).toEqual(["status resolved"]);
		}
		// A comment saying the job will be resolved, or a status change mentioned in passing, isn't the field.
		const comment = "Status Active\nLet us know once processing is completed so that we can resolve the ticket.\n[Changed Status from: New -> Resolved]";
		expect(detectPhrases("Job", comment, ["status resolved"])).toEqual([]);
	});
});

describe("tracking highlighted text", () => {
	it("tidies a selection into a term, and refuses empty or long ones", () => {
		expect(cleanSelection("  ExampleDesk:\n 20117 ")).toBe("ExampleDesk: 20117");
		expect(cleanSelection("[Status Resolved].")).toBe("Status Resolved");
		expect(cleanSelection(" \n ")).toBeNull();
		expect(cleanSelection("x".repeat(101))).toBeNull();
	});

	it("tells addresses and domains from text", () => {
		const kind = (s: string) => selectionKind(cleanSelection(s)!);
		expect(kind("Test Helpdesk <helpdesk@Example.test>")).toEqual({ kind: "address", value: "helpdesk@example.test" });
		expect(kind("From: Test Helpdesk <helpdesk@example.test>")).toEqual({ kind: "address", value: "helpdesk@example.test" });
		expect(kind(" jamie.test@example.test; ")).toEqual({ kind: "address", value: "jamie.test@example.test" });
		expect(kind("@example.test")).toEqual({ kind: "domain", value: "example.test" });
		expect(kind("mail.example.com")).toEqual({ kind: "domain", value: "mail.example.com" });
		for (const text of ["Status Resolved", "ExampleDesk: 20117", "CL493187", "Nov 19, 2026 14:07:41", "a@b, c@d.com", "e.g"]) {
			expect(kind(text).kind).toBe("text");
		}
	});

	it("finds a task already tracking the term", () => {
		const t = task("a", { rule: mentions("ExampleDesk: 20117") });
		expect(taskTracking([t], "exampledesk 20117")).toBe(t);
		expect(taskTracking([t], "ExampleDesk: 7392")).toBeUndefined();
	});

	it("replaces the default Done phrases with the one picked, so 'completed' in a comment no longer closes it", () => {
		const t = task("st");
		const dropped = addStatusPhrase(t, settings, "done", "Status Resolved");
		expect(dropped).toEqual(["resolved", "completed", "closed"]);
		expect(t.statusRules).toEqual({ ...DEFAULT_STATUS_RULES, done: ["status resolved"] });
		expect(settings.statusRules.done).toEqual(DEFAULT_STATUS_RULES.done);
		// Its own phrases are added to, and a phrase lives on one list only.
		expect(addStatusPhrase(t, settings, "done", "closed by")).toEqual([]);
		addStatusPhrase(t, settings, "waiting", "status resolved");
		expect(t.statusRules?.done).toEqual(["closed by"]);
		expect(t.statusRules?.waiting).toContain("status resolved");
	});

	it("follows the ExampleDesk job: Done only once the Status field says Resolved", () => {
		const t = task("st");
		addStatusPhrase(t, settings, "done", "status resolved");
		const body = (status: string, comments: string) => `Job# 20117\nStatus ${status}\nComments ${comments}`;
		const all = allPhrases(settings, [t]);
		const emails = [
			email("1", "2026-11-19T10:06:00Z", detectPhrases("Job", body("Active", "Hey Team"), all)),
			email("2", "2026-11-19T11:09:00Z", detectPhrases("Job", body("Active", "Let us know once processing is completed"), all)),
			email("3", "2026-11-19T11:24:00Z", detectPhrases("Job", body("Active", "processed and invoiced"), all)),
			email("4", "2026-11-19T14:07:00Z", detectPhrases("Job", body("Resolved", "ticket is now resolved"), all)),
		];
		expect(taskState(emails, task("defaults"), settings).history.map((h) => h.at.toISOString())).toEqual(["2026-11-19T11:09:00.000Z"]);
		const state = taskState(emails, t, settings);
		expect(state.status).toBe("done");
		expect(state.history.map((h) => [h.status, h.phrase, h.at.toISOString()])).toEqual([["done", "status resolved", "2026-11-19T14:07:00.000Z"]]);
	});

	it("adds a milestone once", () => {
		const t = task("m");
		expect(addMilestone(t, "Approved")).toBe(true);
		expect(addMilestone(t, "approved")).toBe(false);
		expect(t.milestones).toEqual(["approved"]);
	});
});

describe("signalFor", () => {
	const rules = DEFAULT_STATUS_RULES;
	it("lets the longest phrase win, so 'not resolved' isn't Done", () => {
		expect(signalFor(email("1", "2026-11-01", ["resolved", "not resolved"]), rules)).toEqual({ status: "open", phrase: "not resolved" });
		expect(signalFor(email("2", "2026-11-01", ["resolved"]), rules)).toEqual({ status: "done", phrase: "resolved" });
		expect(signalFor(email("3", "2026-11-01", []), rules)).toBeNull();
	});

	it("also reads the stored subject and keywords", () => {
		expect(signalFor(email("4", "2026-11-01", [], { subject: "Move on hold" }), rules)?.status).toBe("waiting");
	});
});

describe("taskState", () => {
	const records = [
		email("1", "2026-11-01T09:00:00.000Z", []),
		email("2", "2026-11-02T09:00:00.000Z", ["approved", "pending"]),
		email("3", "2026-11-03T09:00:00.000Z", ["booked", "resolved"]),
	];
	const move = { milestones: ["approved", "booked", "moved in"] };

	it("follows the newest signal and tracks milestones", () => {
		const s = taskState(records, move, settings);
		expect(s.status).toBe("done");
		expect(s.source).toBe("auto");
		expect(s.lastSignal?.phrase).toBe("resolved");
		expect(s.emailCount).toBe(3);
		expect(s.history.map((h) => h.status)).toEqual(["waiting", "done"]);
		expect(s.milestones.map((m) => [m.phrase, m.reachedAt?.toISOString() ?? null])).toEqual([
			["approved", "2026-11-02T09:00:00.000Z"],
			["booked", "2026-11-03T09:00:00.000Z"],
			["moved in", null],
		]);
	});

	it("starts open with no signals", () => {
		expect(taskState([records[0]], {}, settings)).toMatchObject({ status: "open", source: "default", emailCount: 1 });
	});

	it("uses the task's own status phrases instead of the defaults", () => {
		const own = { statusRules: { done: ["booked"], waiting: [], open: [] } };
		const s = taskState(records.slice(0, 2), own, settings);
		expect(s.status).toBe("open");
		expect(taskState(records, own, settings).lastSignal?.phrase).toBe("booked");
	});

	it("keeps your manual status until a newer email signals", () => {
		const override = { status: "open" as const, at: "2026-11-05T00:00:00.000Z" };
		expect(taskState(records, { override }, settings)).toMatchObject({ status: "open", source: "manual", reopenCount: 1 });
		const newer = [...records, email("4", "2026-11-06T09:00:00.000Z", ["completed"])];
		expect(taskState(newer, { override }, settings)).toMatchObject({ status: "done", source: "auto" });
	});

	it("times each status and marks the emails that changed it", () => {
		const s = taskState([...records].reverse(), {}, settings, new Date("2026-11-10T09:00:00.000Z"));
		const h = 3_600_000;
		expect(s.timeInStatus).toEqual({ open: 24 * h, waiting: 24 * h, done: 0 });
		expect(s.resolvedAt?.toISOString()).toBe("2026-11-03T09:00:00.000Z");
		expect(s.events.map((e) => e.change ?? null)).toEqual([null, { from: "open", to: "waiting" }, { from: "waiting", to: "done" }]);
		expect(s.title).toBe("Office move");
	});
});

describe("matchesFlexibly", () => {
	it("finds IDs whatever their spacing, case and punctuation", () => {
		expect(matchesFlexibly("Re: exampledesk 30551 update", "ExampleDesk: 30551")).toBe(true);
		expect(matchesFlexibly("ExampleDesk:30551", "ExampleDesk: 30551")).toBe(true);
		expect(matchesFlexibly("ticket req 12ab3 closed", "REQ-12AB3")).toBe(true);
		expect(matchesFlexibly("(Case: ABC)", "Case: ABC")).toBe(true);
	});

	it("needs the whole ID", () => {
		expect(matchesFlexibly("REQ-12AB34", "REQ-12AB3")).toBe(false);
		expect(matchesFlexibly("ExampleDesk: 305510", "ExampleDesk: 30551")).toBe(false);
		expect(matchesFlexibly("MyExampleDesk 30551", "ExampleDesk 30551")).toBe(false);
		expect(matchesFlexibly("anything", " :: ")).toBe(false);
	});
});

describe("which emails belong to which task", () => {
	const r = (id: string, date: string, subject: string, extra: Partial<EmailRecord> = {}) =>
		email(id, date, [], {
			subject,
			tags: ["it"],
			taskIds: extractTaskIds(subject, "", ["Job#"]),
			threadKey: threadKeyOf(subject),
			...extra,
		});
	const records = [
		r("1", "2026-11-01T09:00:00.000Z", "Sync error Job# 20117"),
		r("2", "2026-11-02T09:00:00.000Z", "RE: Sync error Job# 20117 resolved"),
		// The ID was only in the body; the reply has none, but shares the thread.
		r("3", "2026-11-03T09:00:00.000Z", "Report out of sync", { taskIds: ["job#:20120"] }),
		r("4", "2026-11-04T09:00:00.000Z", "RE: [EXT] Report out of  sync"),
		r("5", "2026-11-05T09:00:00.000Z", "Printer jam"),
		// Mentions 20117, and you also added it to 20120 by hand.
		r("6", "2026-11-06T09:00:00.000Z", "Fwd: Job# 20117"),
	];
	const a = task("a", { title: "Job# 20117", rule: mentions("Job# 20117") });
	const b = task("b", { title: "Job# 20120", rule: mentions("Job# 20120"), include: ["6"] });
	recheckTaskHits(records, [a, b]);
	const of = (assigned: Map<string, Task[]>, id: string) => (assigned.get(id) ?? []).map((t) => t.id);

	it("matches the filter against stored data, including IDs only found in the body", () => {
		expect(records.map((x) => x.taskHits)).toEqual([["a"], ["a"], ["b"], [], [], ["a"]]);
		expect(taskMatches(b, storedTaskInput(records[2]))).toBe(true);
	});

	it("puts an email on every task it belongs to, and replies on their thread's task", () => {
		const assigned = assignTasks([a, b], records);
		expect(["1", "2", "3", "4", "5", "6"].map((id) => of(assigned, id))).toEqual([["a"], ["a"], ["b"], ["b"], [], ["a", "b"]]);
	});

	it("never takes an email you removed, and replies only when asked", () => {
		expect(of(assignTasks([{ ...a, exclude: ["2"] }, b], records), "2")).toEqual([]);
		expect(of(assignTasks([a, { ...b, followReplies: false }], records), "4")).toEqual([]);
	});

	it("doesn't guess when a thread belongs to several tasks", () => {
		const shared = threadKeyOf("Sync error");
		const recs = [
			r("x", "2026-11-01T09:00:00.000Z", "Sync error Job# 1", { threadKey: shared, taskHits: ["1"] }),
			r("y", "2026-11-02T09:00:00.000Z", "Sync error Job# 2", { threadKey: shared, taskHits: ["2"] }),
			r("z", "2026-11-03T09:00:00.000Z", "Re: Sync error", { threadKey: shared, taskIds: [] }),
		];
		expect(assignTasks([task("1"), task("2")], recs).has("z")).toBe(false);
	});

	it("keeps an empty task, and holds emails added by hand with their replies", () => {
		const empty = task("e", { title: "REQ-12AB3" });
		expect(buildTaskIndex([empty], records, settings).byId.get("e")!.state.emailCount).toBe(0);
		const reply = r("7", "2026-11-07T09:00:00.000Z", "Re: Printer jam");
		const byHand = { ...empty, include: ["5"] };
		expect(of(assignTasks([byHand], [...records, reply]), "7")).toEqual(["e"]);
	});

	it("drafts a task from one email: it mentions the email's IDs and holds the email", () => {
		expect(taskFromRecord(records[0], settings)).toMatchObject({ title: "Sync error Job# 20117", include: ["1"], rule: mentions("Job# 20117"), followReplies: true });
		expect(taskFromRecord(records[4], settings)).toMatchObject({ title: "Printer jam", rule: mentions() });
	});

	it("starts a task for each ID nothing tracks yet, once", () => {
		const fresh = records.map((x) => ({ ...x, taskHits: [] }));
		const started = newIdTasks([], fresh, settings);
		expect(started.map((t) => [t.title, t.rule.anyOf])).toEqual([
			["Job# 20117", ["Job# 20117"]],
			["Job# 20120", ["Job# 20120"]],
		]);
		recheckTaskHits(fresh, started);
		expect(newIdTasks(started, fresh, settings)).toEqual([]);
		expect(newIdTasks([], fresh, { ...settings, idLabels: [] })).toEqual([]);
	});

	it("builds each task's state, tags and notes", () => {
		const recs = records.map((x) => (x.id === "1" ? { ...x, tags: ["it", "bal"] } : x));
		const index = buildTaskIndex([a, { ...b, tags: ["gl"], notes: ["Notes/GL.md"], due: "2026-12-01" }], recs, settings);
		const ta = index.byId.get("a")!;
		expect(ta.state.status).toBe("done");
		expect(ta.tags).toEqual(["it", "bal"]);
		const tb = index.byId.get("b")!;
		expect(tb.tags).toEqual(["it", "gl"]);
		expect(tb.task.due).toBe("2026-12-01");
		expect(index.ofRecord.get("6")?.map((t) => t.title)).toEqual(["Job# 20117", "Job# 20120"]);
		expect(notesOf(tb, [{ tagId: "gl", notes: ["Notes/GL general.md"] }])).toEqual([
			{ path: "Notes/GL.md", tagId: null },
			{ path: "Notes/GL general.md", tagId: "gl" },
		]);
	});
});

describe("migration of older task categories", () => {
	it("drops per-email status", () => {
		const out = migrate({
			categories: [{ id: "c", name: "C", parentIds: [], color: "#000", rule: emptyRule(), trackAsTask: true, dateGranularity: "week" }],
			records: [{ ...email("1", "2026-11-01", []), tags: undefined, paths: [["c"]], statusPhrases: undefined, status: "done", due: "2026-12-01", statusChangedAt: "x" }],
		});
		expect(out.tags[0]).toEqual({ id: "c", name: "C", rule: emptyRule(), requires: [] });
		expect(out.taskSettings.statusRules).toEqual(DEFAULT_STATUS_RULES);
		expect(out.records[0].tags).toEqual(["c"]);
		expect(out.records[0]).not.toHaveProperty("status");
		expect(out.records[0]).not.toHaveProperty("due");
		expect(out.records[0].statusPhrases).toEqual([]);
	});

	it("moves a category's manual status and due date to its task (0.5.0)", () => {
		const out = migrate({
			categories: [
				{
					id: "c",
					name: "C",
					requires: [],
					color: "#000",
					rule: emptyRule(),
					trackAsTask: true,
					dateGranularity: "week",
					due: "2026-12-01",
					override: { status: "waiting", at: "2026-11-02T00:00:00.000Z" },
				},
			],
			records: [{ ...email("1", "2026-11-01", [], { tags: undefined as unknown as string[] }), categoryId: "c", taskIds: undefined, threadKey: undefined }],
		});
		expect(out.tasks).toEqual([
			expect.objectContaining({ title: "C", include: ["1"], due: "2026-12-01", override: { status: "waiting", at: "2026-11-02T00:00:00.000Z" } }),
		]);
		expect(out.records[0]).toMatchObject({ taskIds: [], threadKey: threadKeyOf("Office move") });
		expect(out.records[0]).not.toHaveProperty("taskAssign");
	});
});
