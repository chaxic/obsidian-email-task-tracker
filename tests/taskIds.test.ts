import { describe, expect, it } from "vitest";
import { cleanLabels, displayKey, extractTaskIds, idKey, mergeIds, threadKeyOf, threadSubject } from "../src/classify/taskIds";

describe("extractTaskIds", () => {
	it("finds IDs after the label in the usual spellings", () => {
		for (const text of ["Job# 20117", "Job#20117", "job #: 20117", "JOB # - 20117", "(Job# 20117)", "Job#  20117."]) {
			expect(extractTaskIds(text, "", ["Job#"])).toEqual(["job#:20117"]);
		}
		expect(extractTaskIds("JOB# a-20117", "", ["Job#"])).toEqual(["job#:A-20117"]);
	});

	it("needs a digit, a word boundary and a configured label", () => {
		expect(extractTaskIds("Job# pending", "", ["Job#"])).toEqual([]);
		expect(extractTaskIds("MyJob# 20117", "", ["Job#"])).toEqual([]);
		expect(extractTaskIds("Job# 20117", "", [])).toEqual([]);
		expect(extractTaskIds("Ticket 555 and Job# 1", "", ["Ticket"])).toEqual(["ticket:555"]);
	});

	it("prefers the subject, then new text, then quoted history", () => {
		const body = "See Job# 2 for context.\n\nOn Mon, 2 Nov 2026 at 09:15, Sam <sam@example.com> wrote:\n> Job# 3 is broken";
		expect(extractTaskIds("Re: Job# 1", body, ["Job#"])).toEqual(["job#:1", "job#:2", "job#:3"]);
	});

	it("keeps at most five and merges without losing earlier finds", () => {
		const many = Array.from({ length: 8 }, (_, i) => `Job# ${i + 1}`).join(" ");
		expect(extractTaskIds(many, "", ["Job#"])).toHaveLength(5);
		expect(mergeIds(["job#:1"], ["job#:2", "job#:1"])).toEqual(["job#:1", "job#:2"]);
	});
});

describe("labels and display", () => {
	it("uses your own spelling of the label", () => {
		expect(displayKey(["Job #"], idKey("Job#", "20117"))).toBe("Job # 20117");
		expect(displayKey([], idKey("Job#", "20117"))).toBe("job# 20117");
	});

	it("keeps each label once, trimmed", () => {
		expect(cleanLabels(["Job #", "job#", " ", " INC "])).toEqual(["Job #", "INC"]);
	});
});

describe("threadKeyOf", () => {
	it("ignores reply prefixes, tags, case and spacing", () => {
		expect(threadSubject("RE: FW: [EXT] Report  out of Sync")).toBe("report out of sync");
		expect(threadSubject("AW[2]: Fwd: Report out of sync")).toBe("report out of sync");
		expect(threadKeyOf("Re: Report out of sync")).toBe(threadKeyOf("Report out of sync"));
		expect(threadKeyOf("Report out of sync")).not.toBe(threadKeyOf("Printer jam"));
		expect(threadKeyOf("RE: ")).toBe("");
	});
});
