import { describe, expect, it } from "vitest";
import {
	ALL_KEY,
	UNTAGGED_KEY,
	catKey,
	categoriesOfRecord,
	changeHandTag,
	classify,
	findNameClash,
	inCategory,
	inSelectionKey,
	recordLabel,
	tagIdsOfKey,
	tagKey,
	ungroupedTags,
	withHandTags,
} from "../src/classify/engine";
import { containsTerm, evaluateRule, type MatchInput } from "../src/classify/rules";
import { deleteTag, reclassify } from "../src/store/records";
import { newTask } from "../src/classify/tasks";
import { emptyRule, type Category, type EmailRecord, type Rule, type Tag } from "../src/types";

function tag(id: string, rule: Partial<Rule>, extra: Partial<Tag> = {}): Tag {
	return {
		id,
		name: id,
		rule: { ...emptyRule(), ...rule },
		requires: [],
		...extra,
	};
}

function input(subject: string, body = "", fromAddress = "someone@example.com"): MatchInput {
	return { subject, body, fromAddress, fromName: "" };
}

function rec(id: string, subject: string, keywords: string[], extra: Partial<EmailRecord> = {}): EmailRecord {
	return {
		id,
		fingerprint: id,
		messageId: null,
		subject,
		from: "a@example.com",
		fromDomain: "example.com",
		date: "2026-11-01T00:00:00.000Z",
		importedAt: "2026-11-01T00:00:00.000Z",
		source: "eml",
		tags: [],
		matchedKeywords: [],
		keywords,
		statusPhrases: [],
		taskIds: [],
		threadKey: "",
		taskHits: [],
		...extra,
	};
}

const tags = (): Tag[] => [
	tag("Acme", { anyOf: ["acme"] }),
	tag("Weekly Digest", { anyOf: ["weekly digest"] }),
	tag("Globex", { anyOf: ["spreadsheet", "globex"] }),
	tag("Initech", { anyOf: ["initech"] }),
	tag("Finance", { domains: ["vendor.example.com"] }),
	tag("Manual", {}),
];

// Acme is in both Newsletters and Vendors; Finance and Manual are in no category.
const categories = (): Category[] => [
	{ id: "Newsletters", name: "Newsletters", color: "#111", tagIds: ["Acme", "Weekly Digest"] },
	{ id: "Vendors", name: "Vendors", color: "#222", tagIds: ["Acme", "Globex", "Initech"] },
];

describe("containsTerm", () => {
	it("matches whole words and phrases, case-insensitively", () => {
		expect(containsTerm("New Acme release!", "acme")).toBe(true);
		expect(containsTerm("community", "acme")).toBe(false);
		expect(containsTerm("Weekly\n  Digest article", "weekly digest")).toBe(true);
		expect(containsTerm("c++ build", "c++")).toBe(true);
	});
});

describe("evaluateRule", () => {
	it("requires every condition group that has entries", () => {
		const rule = { ...emptyRule(), anyOf: ["invoice"], domains: ["vendor.example.com"] };
		expect(evaluateRule(rule, input("Invoice", "", "a@vendor.example.com")).matched).toBe(true);
		expect(evaluateRule(rule, input("Invoice", "", "a@other.example.com")).matched).toBe(false);
		expect(evaluateRule(rule, input("Hello", "", "a@vendor.example.com")).matched).toBe(false);
	});

	it("matches subdomains and exact senders", () => {
		const rule = { ...emptyRule(), domains: ["@example.com"] };
		expect(evaluateRule(rule, input("", "", "x@mail.example.com")).matched).toBe(true);
		expect(evaluateRule(rule, input("", "", "x@badexample.com")).matched).toBe(false);
		const s = { ...emptyRule(), senders: ["Someone@Example.com"] };
		expect(evaluateRule(s, input("", "", "someone@example.com")).matched).toBe(true);
	});

	it("excludes on noneOf and never matches an empty rule", () => {
		const rule = { ...emptyRule(), anyOf: ["acme"], noneOf: ["newsletter"] };
		expect(evaluateRule(rule, input("Acme newsletter")).matched).toBe(false);
		expect(evaluateRule({ ...emptyRule(), noneOf: ["x"] }, input("anything")).matched).toBe(false);
	});

	it("needs all allOf terms and only checks the chosen fields", () => {
		const rule = { ...emptyRule(), allOf: ["order", "shipped"], fields: ["subject" as const] };
		expect(evaluateRule(rule, input("Order shipped")).matched).toBe(true);
		expect(evaluateRule(rule, input("Order", "shipped")).matched).toBe(false);
	});
});

describe("classify", () => {
	it("checks every tag on its own, so an email can get several", () => {
		const r = classify(tags(), input("Spreadsheet invoice", "", "billing@vendor.example.com"));
		expect(r.tags.sort()).toEqual(["Finance", "Globex"]);
		expect(r.matchedKeywords).toContain("spreadsheet");
	});

	it("a tag with no filter never matches on its own", () => {
		expect(classify(tags(), input("Manual")).tags).toEqual([]);
	});

	it("returns nothing when nothing matches", () => {
		expect(classify(tags(), input("Lunch on Friday?")).tags).toEqual([]);
	});

	it("only applies a tag with “only when also tagged” when the email has one of those tags", () => {
		const t = [tag("Helpdesk", { domains: ["helpdesk.example.com"] }), tag("Sync", { anyOf: ["sync"] }, { requires: ["Helpdesk"] })];
		expect(classify(t, input("Sync error", "", "x@other.example.com")).tags).toEqual([]);
		expect(classify(t, input("Sync error", "", "x@helpdesk.example.com")).tags.sort()).toEqual(["Helpdesk", "Sync"]);
	});

	it("needs only one of several required tags, follows chains and survives loops", () => {
		const t = [
			tag("A", { anyOf: ["a"] }),
			tag("B", { anyOf: ["b"] }),
			tag("Either", { anyOf: ["x"] }, { requires: ["A", "B"] }),
			tag("Chain", { anyOf: ["x"] }, { requires: ["Either"] }),
			tag("Loop1", { anyOf: ["x"] }, { requires: ["Loop2"] }),
			tag("Loop2", { anyOf: ["x"] }, { requires: ["Loop1"] }),
		];
		expect(classify(t, input("b x")).tags.sort()).toEqual(["B", "Chain", "Either", "Loop1", "Loop2"]);
		expect(classify(t, input("x")).tags.sort()).toEqual(["Loop1", "Loop2"]);
		expect(classify(t, input("x")).matchedKeywords).toEqual(["x"]);
	});
});

describe("categories and selection keys", () => {
	it("puts an email in every category that holds one of its tags", () => {
		const r = rec("1", "Acme", [], { tags: ["Acme"] });
		expect(categoriesOfRecord(categories(), r).map((c) => c.id)).toEqual(["Newsletters", "Vendors"]);
		expect(inCategory(rec("2", "", [], { tags: ["Finance"] }), categories()[0])).toBe(false);
	});

	it("lists tags that are in no category", () => {
		expect(ungroupedTags(tags(), categories()).map((t) => t.id)).toEqual(["Finance", "Manual"]);
	});

	it("matches records to sidebar selections", () => {
		const cats = categories();
		const acme = rec("1", "Acme", [], { tags: ["Acme"] });
		const none = rec("2", "Lunch", []);
		expect(inSelectionKey(acme, ALL_KEY, cats)).toBe(true);
		expect(inSelectionKey(acme, catKey("Newsletters"), cats)).toBe(true);
		expect(inSelectionKey(acme, tagKey("Globex"), cats)).toBe(false);
		expect(inSelectionKey(none, UNTAGGED_KEY, cats)).toBe(true);
		expect(inSelectionKey(acme, UNTAGGED_KEY, cats)).toBe(false);
		expect([...tagIdsOfKey(catKey("Vendors"), cats)!]).toEqual(["Acme", "Globex", "Initech"]);
		expect(tagIdsOfKey(ALL_KEY, cats)).toBeNull();
	});

	it("labels records by tag name", () => {
		expect(recordLabel(tags(), rec("1", "", [], { tags: ["Initech", "Globex"] }))).toBe("Globex, Initech");
		expect(recordLabel(tags(), rec("2", "", []))).toBe("Untagged");
	});

	it("finds name clashes among items of one kind, ignoring case", () => {
		expect(findNameClash(tags(), "new", " acme ")?.id).toBe("Acme");
		expect(findNameClash(tags(), "Acme", "Acme")).toBeNull();
		expect(findNameClash(categories(), "new", "Hardware")).toBeNull();
	});
});

describe("reclassify", () => {
	it("uses stored subject and keywords, and keeps tags put on or taken off by hand", () => {
		const records = [
			rec("1", "Hello", ["initech", "update"]),
			rec("2", "Hello", ["lunch"]),
			rec("3", "Acme", [], { tagsRemoved: ["Acme"] }),
			rec("4", "Hello", ["initech"], { tags: ["Finance"], tagsAdded: ["Finance"] }),
		];
		expect(reclassify(records, tags())).toBe(2);
		expect(records[0].tags).toEqual(["Initech"]);
		// Taken off by hand: its filter matches, but it stays off.
		expect(records[2].tags).toEqual([]);
		// Put on by hand: it stays, and the filters still add the rest.
		expect([...records[3].tags].sort()).toEqual(["Finance", "Initech"]);
	});

	it("puts a tag on by hand, takes one off, and undoing either just clears it", () => {
		const r = rec("1", "Hello", ["initech"], { tags: ["Initech"] });
		changeHandTag(r, "Finance", true);
		expect(r).toMatchObject({ tags: ["Initech", "Finance"], tagsAdded: ["Finance"] });
		changeHandTag(r, "Initech", false);
		expect(r).toMatchObject({ tags: ["Finance"], tagsRemoved: ["Initech"] });
		reclassify([r], tags());
		expect(r.tags).toEqual(["Finance"]);
		changeHandTag(r, "Initech", true);
		changeHandTag(r, "Finance", false);
		expect(r.tags).toEqual(["Initech"]);
		expect(r.tagsAdded).toBeUndefined();
		expect(r.tagsRemoved).toBeUndefined();
		expect(withHandTags({ tagsAdded: ["A"], tagsRemoved: ["B"] }, ["B", "C"])).toEqual(["C", "A"]);
	});

	it("uses matched keywords even when they aren't among the stored top keywords", () => {
		const r = rec("1", "Quick question", ["question"], { tags: ["Initech"], matchedKeywords: ["initech"] });
		expect(reclassify([r], tags())).toBe(0);
		expect(r.tags).toEqual(["Initech"]);
	});
});

describe("deleteTag", () => {
	it("removes the tag from emails, tasks, categories and other tags' requirements", () => {
		const t = [...tags(), tag("Needs", { anyOf: ["x"] }, { requires: ["Acme", "Globex"] })];
		const records = [rec("1", "Acme", [], { tags: ["Acme", "Globex"] })];
		const tasks = [{ ...newTask("Licence"), tags: ["Acme", "Initech"] }];
		const next = deleteTag(t, categories(), records, "Acme", tasks);
		expect(next.tags.map((x) => x.id)).not.toContain("Acme");
		expect(next.tags.find((x) => x.id === "Needs")!.requires).toEqual(["Globex"]);
		expect(next.categories.map((c) => c.tagIds)).toEqual([["Weekly Digest"], ["Globex", "Initech"]]);
		expect(records[0].tags).toEqual(["Globex"]);
		expect(tasks[0].tags).toEqual(["Initech"]);
	});
});
