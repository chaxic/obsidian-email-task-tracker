import { describe, expect, it } from "vitest";
import { UNCAT_KEY, bucketKey, bucketRange, countBy, countByWeekdayHour, hasOverlap, seriesKeysFor, topSenders } from "../src/store/stats";
import { toCsv } from "../src/store/csv";
import { ALL_KEY } from "../src/classify/engine";
import { newTask } from "../src/classify/tasks";
import type { EmailRecord } from "../src/types";

describe("buckets", () => {
	it("groups by Monday-start weeks and months", () => {
		const wed = new Date(2026, 10, 4);
		expect(bucketKey(wed, "day")).toBe("2026-11-04");
		expect(bucketKey(wed, "week")).toBe("2026-11-02");
		expect(bucketKey(wed, "month")).toBe("2026-11-01");
		expect(bucketKey(new Date(2026, 10, 8), "week")).toBe("2026-11-02");
	});

	it("lists every bucket in a range", () => {
		expect(bucketRange(new Date(2026, 9, 30), new Date(2026, 10, 2), "day")).toEqual([
			"2026-10-30",
			"2026-10-31",
			"2026-11-01",
			"2026-11-02",
		]);
		expect(bucketRange(new Date(2026, 8, 15), new Date(2026, 10, 3), "month")).toEqual([
			"2026-09-01",
			"2026-10-01",
			"2026-11-01",
		]);
	});
});

describe("csv", () => {
	it("quotes cells and neutralises formulas", () => {
		const csv = toCsv(
			[
				{
					id: "1",
					fingerprint: "f",
					messageId: null,
					subject: '=HYPERLINK("x"), "quoted"',
					from: "a@example.com",
					fromDomain: "example.com",
					date: "2026-11-01T00:00:00.000Z",
					importedAt: "2026-11-01T00:00:00.000Z",
					source: "eml",
					tags: [],
					matchedKeywords: [],
					keywords: [],
					statusPhrases: [],
					taskIds: [],
					threadKey: "",
					taskHits: [],
				},
			],
			[],
			[],
		);
		expect(csv.split("\r\n")[0]).toBe("date,tags,categories,from,subject,task,task_status,signal,matched_keywords,message_id");
		expect(csv.split("\r\n")[1]).toContain(`"'=HYPERLINK(""x""), ""quoted"""`);
	});

	it("lists every task an email is on", () => {
		const record: EmailRecord = {
			id: "1",
			fingerprint: "f",
			messageId: null,
			subject: "Job# 1 and Job# 2 resolved",
			from: "a@example.com",
			fromDomain: "example.com",
			date: "2026-11-01T00:00:00.000Z",
			importedAt: "2026-11-01T00:00:00.000Z",
			source: "eml",
			tags: [],
			matchedKeywords: [],
			keywords: [],
			statusPhrases: ["resolved"],
			taskIds: [],
			threadKey: "",
			taskHits: ["a", "b"],
		};
		const csv = toCsv([record], [], [], [{ ...newTask("Job# 1"), id: "a" }, { ...newTask("Job# 2"), id: "b" }]);
		const row = csv.split("\r\n")[1];
		expect(row).toContain("Job# 1; Job# 2");
		expect(row).toContain("Job# 1: done; Job# 2: done");
	});
});

describe("aggregations", () => {
	const base = {
		fingerprint: "f",
		messageId: null,
		subject: null,
		importedAt: "2026-11-01T00:00:00.000Z",
		source: "eml" as const,
		matchedKeywords: [],
		keywords: [],
		statusPhrases: [],
		taskIds: [],
		threadKey: "",
		taskHits: [],
	};
	const records = [
		{ ...base, id: "1", from: "a@x.example.com", fromDomain: "x.example.com", date: new Date(2026, 10, 2, 9).toISOString(), tags: ["u", "w"] },
		{ ...base, id: "2", from: "b@x.example.com", fromDomain: "x.example.com", date: new Date(2026, 10, 2, 9).toISOString(), tags: ["s"] },
		{ ...base, id: "3", from: "a@x.example.com", fromDomain: "x.example.com", date: new Date(2026, 10, 8, 23).toISOString(), tags: [] },
	];
	// Acme (u) is in Newsletters and Vendors, Initech (w) in Vendors; Solo (s) is in no category.
	const cats = [
		{ id: "g", name: "Newsletters", color: "#111", tagIds: ["u"] },
		{ id: "sw", name: "Vendors", color: "#222", tagIds: ["u", "w"] },
	];
	const keys = (key: string) => (r: EmailRecord) => seriesKeysFor(r, key, cats);

	it("splits records into series for the current selection", () => {
		// Everything: one series per category, plus loose tags.
		expect(keys(ALL_KEY)(records[0]).sort()).toEqual(["cat:g", "cat:sw"]);
		expect(keys(ALL_KEY)(records[1])).toEqual(["tag:s"]);
		expect(keys(ALL_KEY)(records[2])).toEqual([UNCAT_KEY]);
		// A category: its tags.
		expect(keys("cat:sw")(records[0]).sort()).toEqual(["tag:u", "tag:w"]);
		expect(keys("cat:sw")(records[1])).toEqual([]);
		// A tag: just that tag.
		expect(keys("tag:u")(records[0])).toEqual(["tag:u"]);
		expect(keys(UNCAT_KEY)(records[2])).toEqual([UNCAT_KEY]);
		expect(keys(UNCAT_KEY)(records[0])).toEqual([]);
		expect(hasOverlap(records, keys(ALL_KEY))).toBe(true);
		expect(hasOverlap(records, keys("cat:g"))).toBe(false);
	});

	it("builds weekday × hour and top senders", () => {
		const grid = countByWeekdayHour(records);
		expect(grid[0][9]).toBe(2); // Monday 09:00
		expect(grid[6][23]).toBe(1); // Sunday 23:00
		expect(topSenders(records, "address")).toEqual([
			{ label: "a@x.example.com", count: 2 },
			{ label: "b@x.example.com", count: 1 },
		]);
		expect(topSenders(records, "domain")).toEqual([{ label: "x.example.com", count: 3 }]);
		expect(countBy(records, keys(ALL_KEY)).get(UNCAT_KEY)).toBe(1);
	});
});
