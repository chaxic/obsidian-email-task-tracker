import { describe, expect, it } from "vitest";
import {
	normalizeCategories,
	normalizeRecords,
	normalizeSettings,
	normalizeTagNotes,
	normalizeTags,
	normalizeTaskSettings,
	normalizeTasks,
} from "../src/store/validate";
import { DEFAULT_STATUS_RULES } from "../src/types";
import { DEFAULT_PANELS, DEFAULT_SETTINGS } from "../src/types";
import { OTHER_COLOR } from "../src/ui/charts";

describe("normalizeSettings", () => {
	it("falls back to defaults for missing or malformed data", () => {
		expect(normalizeSettings(undefined)).toEqual(DEFAULT_SETTINGS);
		expect(normalizeSettings("nonsense")).toEqual(DEFAULT_SETTINGS);
		const s = normalizeSettings({ storeSubject: "yes", keywordCount: 500, autoLockMinutes: -5 });
		expect(s.storeSubject).toBe(DEFAULT_SETTINGS.storeSubject);
		expect(s.keywordCount).toBe(50);
		expect(s.autoLockMinutes).toBe(0);
	});

	it("drops the removed drop-folder settings", () => {
		const s = normalizeSettings({ dropFolder: "C:\Inbox", deleteAfterImport: true });
		expect(s).toEqual(DEFAULT_SETTINGS);
		expect(s).not.toHaveProperty("dropFolder");
		expect(s).not.toHaveProperty("deleteAfterImport");
	});

	it("turns 0.4's chart list into the Overview preset, dropping charts this version doesn't know", () => {
		const s = normalizeSettings({
			dashboardPanels: [
				{ id: "a", type: "activity", style: "lines", width: "full" },
				{ id: "b", type: "from-the-future", width: "half" },
				{ id: "c", type: "senders", width: "huge" },
				"junk",
			],
		});
		expect(s.chartPresets.map((p) => p.name)).toEqual(["Overview", "Tasks"]);
		expect(s.chartPresets[0].panels).toEqual([
			{ id: "a", type: "activity", style: "lines", width: "full" },
			{ id: "c", type: "senders", width: "half" },
		]);
		expect(s.activePreset).toBe("overview");
		expect(normalizeSettings({}).chartPresets[0].panels).toEqual(DEFAULT_PANELS);
	});

	it("keeps saved presets, and always has a valid active one", () => {
		const s = normalizeSettings({
			chartPresets: [
				{ id: "mine", name: " Weekly ", panels: [{ id: "x", type: "calendar", width: "full" }], granularity: "week" },
				{ id: "mine", name: "Duplicate", panels: [] },
				{ id: "bad", name: "", panels: [] },
				{ id: "odd", name: "Odd", panels: "x", granularity: "hourly" },
			],
			activePreset: "gone",
			chartsOpen: false,
		});
		expect(s.chartPresets).toEqual([
			{ id: "mine", name: "Weekly", panels: [{ id: "x", type: "calendar", width: "full" }], granularity: "week" },
			{ id: "odd", name: "Odd", panels: DEFAULT_PANELS, granularity: "auto" },
		]);
		expect(s.activePreset).toBe("mine");
		expect(s.chartsOpen).toBe(false);
		expect(normalizeSettings({ chartPresets: [] }).chartPresets.length).toBeGreaterThan(0);
	});

	it("drops keys it doesn't know, such as old categories", () => {
		expect(normalizeSettings({ categories: [1], encryption: {} })).not.toHaveProperty("categories");
	});
});

describe("normalizeTags", () => {
	const base = { name: "A", rule: { anyOf: ["x"] } };

	it("drops colours: only categories have one", () => {
		const [t] = normalizeTags([{ ...base, id: "a", color: "#2a78d6" }]);
		expect(t).not.toHaveProperty("color");
	});

	it("repairs fields and drops unusable or duplicate tags", () => {
		const cats = normalizeTags([
			{ ...base, id: "a", requires: ["gone", "a", "b", 7], rule: { anyOf: ["vpn", 7], fields: ["subject", "bogus"] } },
			{ ...base, id: "b", override: { status: "lost", at: "x" }, statusRules: { done: ["fixed"] } },
			{ ...base, id: "a", name: "Duplicate" },
			{ ...base, id: "x/y" },
			{ name: "No id" },
			null,
		]);
		expect(cats.map((c) => c.id)).toEqual(["a", "b"]);
		expect(cats[0].requires).toEqual(["b"]);
		expect(cats[0].rule.anyOf).toEqual(["vpn"]);
		expect(cats[0].rule.fields).toEqual(["subject"]);
		// Task fields from 0.5 development builds aren't part of a tag any more.
		expect(cats[1]).toEqual({ id: "b", name: "A", rule: expect.anything(), requires: [] });
	});
});

describe("normalizeCategories", () => {
	it("only lets plain hex colours through, so CSS can't be injected", () => {
		const cats = normalizeCategories(
			[
				{ id: "a", name: "A", color: "red;background-image:url(https://example.com/x)" },
				{ id: "b", name: "B", color: "#2a78d6" },
			],
			new Set(),
		);
		expect(cats.map((c) => c.color)).toEqual([OTHER_COLOR, "#2a78d6"]);
	});

	it("keeps named groups with safe colours and only tags that exist, once each", () => {
		const cats = normalizeCategories(
			[
				{ id: "g", name: " Newsletters ", color: "url(x)", tagIds: ["u", "gone", "u", 3] },
				{ id: "g", name: "Duplicate" },
				{ id: "s", name: "" },
				{ id: "x/y", name: "Bad id" },
			],
			new Set(["u"]),
		);
		expect(cats).toEqual([{ id: "g", name: "Newsletters", color: OTHER_COLOR, tagIds: ["u"] }]);
	});
});

describe("normalizeRecords", () => {
	it("keeps records with an id and date, and repairs the rest", () => {
		const recs = normalizeRecords([
			{ id: "1", date: "2026-11-01T00:00:00.000Z", from: "A@example.com", tags: ["a", "b", "a", "x/y", 5, "gone"], keywords: "oops" },
			{ id: "2", date: "not a date" },
			{ date: "2026-11-01T00:00:00.000Z" },
		], new Set(["a", "b", "x/y"]));
		expect(recs).toHaveLength(1);
		expect(recs[0].tags).toEqual(["a", "b"]);
		expect(recs[0].keywords).toEqual([]);
		expect(recs[0].fromDomain).toBe("example.com");
		expect(recs[0].source).toBe("eml");
	});
});

describe("tasks", () => {
	it("keeps well-formed tasks with tags that exist", () => {
		const tasks = normalizeTasks(
			[
				{
					id: "t1",
					title: "  Job# 1 ",
					rule: { anyOf: ["Job# 1", 5], fields: ["subject", "bogus"] },
					followReplies: false,
					statusRules: { done: ["fixed"] },
					milestones: [" approved ", "", 3],
					include: ["r1", "a/b"],
					exclude: ["r2"],
					tags: ["it", "gone"],
					notes: ["Notes/a.md", "../outside.md", "/abs.md", "b.txt"],
					due: "2026-12-01",
					override: { status: "done", at: "2026-11-02T00:00:00.000Z" },
					createdAt: "nonsense",
				},
				{ id: "t1", title: "Duplicate" },
				{ id: "t2", due: "next week", override: { status: "lost", at: "x" } },
				{ title: "No id" },
				"junk",
			],
			new Set(["it"]),
		);
		expect(tasks.map((t) => t.id)).toEqual(["t1", "t2"]);
		expect(tasks[0]).toMatchObject({
			title: "Job# 1",
			rule: { anyOf: ["Job# 1"], fields: ["subject"] },
			followReplies: false,
			statusRules: { done: ["fixed"], waiting: [], open: [] },
			milestones: ["approved"],
			include: ["r1"],
			exclude: ["r2"],
			tags: ["it"],
			notes: ["Notes/a.md"],
			due: "2026-12-01",
			override: { status: "done" },
			createdAt: new Date(0).toISOString(),
		});
		expect(tasks[1]).toMatchObject({ followReplies: true, statusRules: null, milestones: [], rule: { anyOf: [] } });
		expect(tasks[1]).not.toHaveProperty("due");
		expect(tasks[1]).not.toHaveProperty("override");
	});

	it("repairs task settings", () => {
		expect(normalizeTaskSettings(null)).toEqual({ idLabels: [], statusRules: DEFAULT_STATUS_RULES });
		expect(normalizeTaskSettings({ idLabels: [" Job# ", "job#", "", 4], statusRules: { done: [" fixed ", "fixed"] }, milestones: ["a", 3] })).toEqual({
			idLabels: ["Job#"],
			statusRules: { done: ["fixed"], waiting: [], open: [] },
		});
	});

	it("merges tag notes per tag and drops ones for tags that don't exist", () => {
		expect(
			normalizeTagNotes(
				[
					{ tagId: "gl", notes: ["a.md"] },
					{ tagId: "gl", notes: ["b.md", "a.md"] },
					{ tagId: "gone", notes: ["c.md"] },
					{ tagId: "it", notes: [] },
					{ group: "tag:it", notes: ["d.md"] },
				],
				new Set(["gl", "it"]),
			),
		).toEqual([{ tagId: "gl", notes: ["a.md", "b.md"] }]);
	});

	it("repairs task fields on records", () => {
		const [r] = normalizeRecords([{ id: "1", date: "2026-11-01T00:00:00.000Z", taskIds: ["job#:1", 5], threadKey: "<script>", taskHits: ["t1", "t1", "a/b", 3], taskAssign: [{ tagId: "it", key: "job#:1" }] }]);
		expect(r).toMatchObject({ taskIds: ["job#:1"], threadKey: "", taskHits: ["t1"] });
		expect(r).not.toHaveProperty("taskAssign");
	});
});

describe("note settings", () => {
	it("keeps note paths inside the vault, and carries over the 0.4 setting names", () => {
		expect(normalizeSettings({ noteFolder: "/Work/Notes/", noteTemplate: "Templates/Fix.md" })).toMatchObject({
			noteFolder: "Work/Notes",
			noteTemplate: "Templates/Fix.md",
		});
		expect(normalizeSettings({ solutionFolder: "/Work/Solutions/", solutionTemplate: "Templates/Fix.md" })).toMatchObject({
			noteFolder: "Work/Solutions",
			noteTemplate: "Templates/Fix.md",
		});
		expect(normalizeSettings({ noteFolder: "../elsewhere", noteTemplate: "../x.md" })).toMatchObject({ noteFolder: "Task notes", noteTemplate: "" });
	});
});
