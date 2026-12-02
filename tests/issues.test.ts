import { describe, expect, it } from "vitest";
import { buildTaskIndex, newTask } from "../src/classify/tasks";
import { NO_TAG, realTasks, resolveMs, tagStats } from "../src/store/issues";
import { formatDuration, median } from "../src/store/stats";
import { DEFAULT_STATUS_RULES, emptyRule, type EmailRecord, type Tag, type Task, type TaskSettings } from "../src/types";

const it_: Tag = { id: "it", name: "Helpdesk", requires: [], rule: emptyRule() };
const bal: Tag = { ...it_, id: "bal", name: "Sync", requires: ["it"] };
const gl: Tag = { ...it_, id: "gl", name: "GL" };
const tags = [it_, bal, gl];
const settings: TaskSettings = { idLabels: ["Job#"], statusRules: DEFAULT_STATUS_RULES };

const H = 3_600_000;
const day = (d: number, h = 9) => new Date(Date.UTC(2026, 10, d, h)).toISOString();

function email(id: string, date: string, job: string, phrases: string[] = [], child = false): EmailRecord {
	return {
		id,
		fingerprint: id,
		messageId: null,
		subject: `Job# ${job}`,
		from: "a@example.com",
		fromDomain: "example.com",
		date,
		importedAt: date,
		source: "eml",
		tags: child ? ["it", "bal"] : ["it"],
		matchedKeywords: [],
		keywords: [],
		statusPhrases: phrases,
		taskIds: [`job#:${job}`],
		threadKey: "",
		taskHits: [job],
	};
}

const job = (n: string, fields: Partial<Task> = {}): Task => ({ ...newTask(`Job# ${n}`), id: n, rule: { ...emptyRule(), anyOf: [`Job# ${n}`] }, ...fields });

describe("tagStats", () => {
	const now = new Date(day(20));
	const records = [
		// 1: sync, resolved after 2 days, waited 1 day.
		email("a", day(1), "1", [], true),
		email("b", day(2), "1", ["pending"], true),
		email("c", day(3), "1", ["resolved"], true),
		// 2: sync, resolved after 4 days, then reopened.
		email("d", day(5), "2", [], true),
		email("e", day(9), "2", ["resolved"]),
		email("f", day(10), "2", ["reopened"]),
		// 3: tagged on the task by hand, still open.
		email("g", day(12), "3"),
		// 4: no extra tag.
		email("h", day(14), "4"),
		email("i", day(15), "4", ["completed"]),
	];
	const tasks = [job("1"), job("2"), job("3", { tags: ["bal", "gl"] }), job("4")];
	const index = buildTaskIndex(tasks, records, settings, now);

	it("groups tasks by tag, from their emails and their own, and times them", () => {
		const stats = tagStats(index.tasks, tags, [{ tagId: "gl", notes: ["Notes/GL.md"] }], now);
		const by = new Map(stats.map((s) => [s.tagId, s]));
		const b = by.get("bal")!;
		expect(b.tasks.map((t) => t.title)).toEqual(["Job# 1", "Job# 2", "Job# 3"]);
		expect(b).toMatchObject({ label: "Sync", open: 2, resolved: 1, reopens: 1, hasNote: false });
		// Job# 2 reopened, so only Job# 1 counts as resolved: 2 days.
		expect(b.medianResolveMs).toBe(48 * H);
		expect(by.get("gl")?.hasNote).toBe(true);
		expect(by.get("it")?.tasks).toHaveLength(4);
		expect(stats[0].tagId).toBe("it");
	});

	it("counts tasks with no tag, and recent recurrences", () => {
		const bare = records.map((r) => ({ ...r, tags: [] }));
		const idx = buildTaskIndex([...tasks.map((t) => ({ ...t, tags: [] })), job("9")], bare, settings, now);
		// Job# 9 has no emails, so it isn't counted.
		expect(realTasks(idx.tasks)).toHaveLength(4);
		const [none] = tagStats(idx.tasks, tags, [], now);
		expect(none).toMatchObject({ tagId: NO_TAG, label: "(No tag)", last30: 4, last90: 4 });
		expect(resolveMs(idx.byId.get("1")!)).toBe(48 * H);
	});
});

describe("formatting", () => {
	it("formats durations compactly", () => {
		expect(formatDuration(30 * 60_000)).toBe("30m");
		expect(formatDuration(5 * H)).toBe("5h");
		expect(formatDuration(28 * H)).toBe("1d 4h");
		expect(formatDuration(48 * H)).toBe("2d");
		expect(formatDuration(12.6 * 24 * H)).toBe("13d");
		expect(formatDuration(-1)).toBe("–");
	});

	it("takes medians", () => {
		expect(median([])).toBeNull();
		expect(median([3, 1, 2])).toBe(2);
		expect(median([4, 1, 2, 3])).toBe(2.5);
	});
});
