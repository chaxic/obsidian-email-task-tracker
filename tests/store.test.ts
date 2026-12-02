import { describe, expect, it } from "vitest";
import { RecordStore, migrate, type Persistence } from "../src/store/records";
import { threadKeyOf } from "../src/classify/taskIds";
import { DEFAULT_STATUS_RULES } from "../src/types";
import {
	KDF_ITERATIONS,
	UnsupportedVersionError,
	WrongPassphraseError,
	deriveKey,
	encryptJson,
	newKdfParams,
	newRecoveryKey,
	normaliseRecoveryKey,
} from "../src/store/crypto";

class MemoryFile implements Persistence {
	data: string | null = null;
	writes: string[] = [];
	async load() {
		return this.data;
	}
	async save(d: string) {
		this.data = d;
		this.writes.push(d);
	}
}

const v1Categories = [
	{ id: "g", name: "Newsletters", parentId: null, priority: 0, color: "#000", rule: { anyOf: [], allOf: [], noneOf: [], senders: [], domains: [], fields: ["subject"] }, trackAsTask: false, dateGranularity: "week" },
	{ id: "u", name: "Acme", parentId: "g", priority: 1, color: "#111", rule: { anyOf: ["acme"], allOf: [], noneOf: [], senders: [], domains: [], fields: ["subject"] }, trackAsTask: false, dateGranularity: "week" },
];
const v1Records = [
	{ id: "r1", fingerprint: "f1", messageId: null, subject: "Acme licence", from: "a@example.com", fromDomain: "example.com", date: "2026-11-01T00:00:00.000Z", importedAt: "2026-11-01T00:00:00.000Z", source: "eml", categoryId: "u", manual: false, matchedKeywords: ["acme"], keywords: ["acme", "licence"] },
	{ id: "r2", fingerprint: "f2", messageId: null, subject: "Lunch", from: "b@example.com", fromDomain: "example.com", date: "2026-11-01T00:00:00.000Z", importedAt: "2026-11-01T00:00:00.000Z", source: "eml", categoryId: null, manual: false, matchedKeywords: [], keywords: ["lunch"] },
];

describe("v1 migration", () => {
	it("turns a v1 parent and its child into a category holding a tag", () => {
		const out = migrate({ categories: v1Categories, records: v1Records });
		expect(out.tags.map((t) => [t.id, t.name, t.requires])).toEqual([["u", "Acme", []]]);
		expect(out.tags[0]).not.toHaveProperty("priority");
		expect(out.tags[0]).not.toHaveProperty("parentId");
		expect(out.categories).toEqual([{ id: "g", name: "Newsletters", color: "#000", tagIds: ["u"] }]);
		expect(out.records[0].tags).toEqual(["u"]);
		expect(out.records[1].tags).toEqual([]);
		expect(out.records[0]).not.toHaveProperty("categoryId");
		expect(out.records[0]).not.toHaveProperty("paths");
		expect(out.migrated).toEqual({ tree: true, emptyTaskTags: [], tasks: null, filters: null });
	});

	it("loads a v1 records file with categories taken from data.json, and saves the new format at once", async () => {
		const file = new MemoryFile();
		file.data = JSON.stringify({ version: 1, records: v1Records });
		const store = new RecordStore(file);
		await store.load(v1Categories);
		expect(store.tags).toHaveLength(1);
		expect(store.categories).toHaveLength(1);
		expect(store.records[0].tags).toEqual(["u"]);
		expect(store.migration).toMatchObject({ tree: true, emptyTaskTags: [] });
		const saved = JSON.parse(file.data!);
		expect(saved.version).toBe(5);
		expect(saved.taskSettings).toEqual({ idLabels: [], statusRules: DEFAULT_STATUS_RULES });
		expect(saved.tags).toHaveLength(1);
		expect(saved.categories).toHaveLength(1);
	});
});

describe("0.4 category tree to tags and categories", () => {
	const rule = (anyOf: string[] = [], domains: string[] = []) => ({ anyOf, allOf: [], noneOf: [], senders: [], domains, fields: ["subject"] });
	const c = (id: string, parentIds: string[], r = rule(), extra: Record<string, unknown> = {}) => ({
		id,
		name: id,
		parentIds,
		color: "#123456",
		rule: r,
		trackAsTask: false,
		dateGranularity: "week",
		...extra,
	});
	const r = (id: string, paths: string[][], extra: Record<string, unknown> = {}) => ({
		id,
		fingerprint: id,
		messageId: null,
		subject: id,
		from: "a@example.com",
		fromDomain: "example.com",
		date: "2026-11-01T00:00:00.000Z",
		importedAt: "2026-11-01T00:00:00.000Z",
		source: "eml",
		paths,
		matchedKeywords: [],
		keywords: [],
		...extra,
	});
	const tree = [
		c("Newsletters", []),
		c("Vendors", []),
		c("Acme", ["Newsletters", "Vendors"], rule(["acme"])),
		c("Weekly Digest", ["Newsletters"], rule(["weekly digest"])),
		c("Globex", ["Vendors"], rule(["globex"])),
		c("Social", [], rule(["social"])),
		c("Helpdesk", [], rule([], ["helpdesk.example.com"]), { trackAsTask: true, taskIdLabels: ["ExampleDesk:"] }),
		c("Sync", ["Helpdesk"], rule(["sync"])),
		c("Deep", ["Sync"], rule(["report"])),
		c("Projects", [], rule(), { trackAsTask: true }),
		c("Alpha", ["Projects"], rule(["alpha"])),
	];
	const out = migrate({
		categories: tree,
		records: [
			r("r1", [["Newsletters", "Acme"], ["Vendors", "Acme"]]),
			r("r2", [["Helpdesk", "Sync", "Deep"]], { taskIds: ["exampledesk::20117"] }),
			r("r3", [["Projects", "Alpha"]]),
			r("r4", []),
		],
		tasks: [{ categoryId: "Helpdesk", key: "exampledesk::20117", labels: ["Billing"], notes: [], createdAt: "2026-11-01T00:00:00.000Z" }],
		issueNotes: [
			{ group: "cat:Sync", notes: ["Notes/Sync.md"] },
			{ group: "cat:Newsletters", notes: ["Notes/Newsletters.md"] },
			{ group: "label:Billing", notes: ["Notes/Billing.md"] },
		],
	});
	const cat = (id: string) => out.categories.find((x) => x.id === id);
	const gl = out.tags.find((t) => t.name === "Billing");

	it("makes tags of categories with a filter, a task, or no child categories", () => {
		// Billing comes from an issue label (below).
		expect(out.tags.map((t) => t.name).sort()).toEqual(["Acme", "Alpha", "Billing", "Deep", "Globex", "Helpdesk", "Projects", "Social", "Sync", "Weekly Digest"]);
		expect(out.tags.find((t) => t.id === "Helpdesk")).not.toHaveProperty("trackAsTask");
	});

	it("makes categories of parents, holding every tag below them, and themselves if they became a tag", () => {
		expect(out.categories.map((x) => x.id).sort()).toEqual(["Helpdesk", "Newsletters", "Projects", "Sync", "Vendors"]);
		expect(cat("Newsletters")!.tagIds.sort()).toEqual(["Acme", "Weekly Digest"]);
		expect(cat("Vendors")!.tagIds.sort()).toEqual(["Acme", "Globex"]);
		expect(cat("Helpdesk")!.tagIds.sort()).toEqual(["Deep", "Helpdesk", "Sync"]);
		expect(cat("Sync")!.tagIds.sort()).toEqual(["Deep", "Sync"]);
	});

	it("keeps a parent's filter as a gate with “only when also tagged”", () => {
		const req = (id: string) => out.tags.find((t) => t.id === id)!.requires;
		expect(req("Sync")).toEqual(["Helpdesk"]);
		expect(req("Deep")).toEqual(["Sync"]);
		// Group parents have no filter, so nothing gates their children.
		expect(req("Acme")).toEqual([]);
		expect(req("Alpha")).toEqual([]);
	});

	it("gives emails every tag on their old routes", () => {
		expect(out.records.map((x) => x.tags.sort())).toEqual([["Acme"], ["Deep", "Helpdesk", "Sync"], ["Alpha", "Projects"], []]);
	});

	it("turns task categories into tasks, and issue labels and notes into tags", () => {
		expect(out.tasks.map((t) => [t.title, t.rule.anyOf, t.include])).toEqual([
			["ExampleDesk: 20117", ["ExampleDesk: 20117"], []],
			["Projects", [], ["r3"]],
		]);
		expect(out.tasks[0].tags).toEqual([gl!.id]);
		expect(out.tasks[1].followReplies).toBe(true);
		expect(out.records[1].taskHits).toEqual([out.tasks[0].id]);
		expect(out.taskSettings.idLabels).toEqual(["ExampleDesk:"]);
		// Notes on Newsletters are dropped: Newsletters is only a category now.
		expect(out.tagNotes.map((n) => n.tagId).sort()).toEqual(["Sync", gl!.id].sort());
	});

	it("flags task tags that had no filter of their own", () => {
		expect(out.migrated).toEqual({ tree: true, emptyTaskTags: ["Projects"], tasks: 2, filters: null });
		expect(out.dropped).toBe(0);
	});

	it("takes a shared child's gate from every route, and drops it if one route is ungated", () => {
		const gated = migrate({
			categories: [c("A", [], rule(["a"])), c("B", [], rule(["b"])), c("G", []), c("X", ["A", "B"], rule(["x"])), c("Y", ["A", "G"], rule(["y"]))],
			records: [],
		});
		expect(gated.tags.find((t) => t.id === "X")!.requires.sort()).toEqual(["A", "B"]);
		expect(gated.tags.find((t) => t.id === "Y")!.requires).toEqual([]);
	});

	it("leaves data that already has tags alone", () => {
		const again = migrate({ ...out });
		expect(again.migrated).toBeNull();
		expect(again.tags).toEqual(out.tags);
		expect(again.categories).toEqual(out.categories);
		expect(again.records).toEqual(out.records);
		expect(again.tasks).toEqual(out.tasks);
		expect(again.tagNotes).toEqual(out.tagNotes);
	});

	it("starts a fresh install with nothing to migrate", () => {
		expect(migrate({}).migrated).toBeNull();
	});
});

describe("0.5 tasks on tags to tasks of their own", () => {
	const base = { color: "#123456", requires: [], rule: { anyOf: ["x"], allOf: [], noneOf: [], senders: [], domains: [], fields: ["subject"] } };
	const rec = (id: string, tags: string[], extra: Record<string, unknown> = {}) => ({
		id,
		fingerprint: id,
		messageId: null,
		subject: `Subject ${id}`,
		from: "a@example.com",
		fromDomain: "example.com",
		date: "2026-11-01T00:00:00.000Z",
		importedAt: "2026-11-01T00:00:00.000Z",
		source: "eml",
		tags,
		matchedKeywords: [],
		keywords: [],
		statusPhrases: [],
		taskIds: [],
		threadKey: threadKeyOf(`Subject ${id}`),
		taskAssign: [],
		...extra,
	});
	const out = migrate({
		tags: [
			{ ...base, id: "it", name: "Helpdesk", trackAsTask: true, taskIdLabels: ["Job#"], statusRules: { done: ["fixed"], waiting: [], open: [] }, milestones: ["approved"] },
			{ ...base, id: "lvl", name: "Weekly Digest", trackAsTask: true, taskIdLabels: [], statusRules: DEFAULT_STATUS_RULES, milestones: [] },
			{ ...base, id: "bal", name: "Sync", trackAsTask: false, taskIdLabels: [], statusRules: DEFAULT_STATUS_RULES, milestones: [] },
		],
		categories: [],
		records: [
			rec("1", ["it"], { taskIds: ["job#:20117"] }),
			rec("2", ["it", "bal"], { taskIds: ["job#:20117"] }),
			rec("3", ["it"], { taskIds: ["job#:20120"] }),
			// Moved to 20120 by hand.
			rec("4", ["it"], { taskIds: ["job#:20117"], taskAssign: [{ tagId: "it", key: "job#:20120" }] }),
			// No ID: stays tagged, in no task.
			rec("5", ["it"]),
			rec("6", ["lvl"]),
			rec("7", ["lvl"]),
		],
		tasks: [
			{ tagId: "it", key: "job#:20120", labels: ["sync", "Printer"], notes: ["Notes/a.md"], due: "2026-12-01", createdAt: "" },
			{ tagId: "lvl", key: "", override: { status: "done", at: "2026-11-02T00:00:00.000Z" }, labels: [], notes: [], createdAt: "" },
		],
		issueNotes: [
			{ group: "tag:bal", notes: ["Notes/bal.md"] },
			{ group: "label:Printer", notes: ["Notes/printer.md"] },
		],
	});
	const tagId = (name: string) => out.tags.find((t) => t.name === name)?.id;
	const byTitle = new Map(out.tasks.map((t) => [t.title, t]));

	it("makes a task per ID, keeping emails moved by hand", () => {
		expect([...byTitle.keys()]).toEqual(["Job# 20117", "Job# 20120", "Weekly Digest"]);
		const a = byTitle.get("Job# 20117")!;
		const b = byTitle.get("Job# 20120")!;
		// Email 4 was moved to 20120 by hand, so it stays off 20117.
		expect(a).toMatchObject({ rule: { anyOf: ["Job# 20117"] }, include: [], exclude: ["4"], milestones: ["approved"] });
		expect(b).toMatchObject({ rule: { anyOf: ["Job# 20120"] }, include: ["4"], due: "2026-12-01", notes: ["Notes/a.md"] });
		// Emails with an ID match that ID's task.
		expect(out.records.map((r) => r.taskHits)).toEqual([[a.id], [a.id], [b.id], [a.id], [], [], []]);
		expect(out.records[3]).not.toHaveProperty("taskAssign");
	});

	it("makes one task of a tag without ID labels, holding its emails", () => {
		expect(byTitle.get("Weekly Digest")).toMatchObject({ include: ["6", "7"], followReplies: true, milestones: [], override: { status: "done" } });
	});

	it("turns issue labels into tags, matching names that exist", () => {
		expect(byTitle.get("Job# 20120")!.tags).toEqual(["bal", tagId("Printer")]);
		expect(out.tagNotes).toEqual([
			{ tagId: "bal", notes: ["Notes/bal.md"] },
			{ tagId: tagId("Printer"), notes: ["Notes/printer.md"] },
		]);
	});

	it("gathers one set of task settings from the task tags", () => {
		expect(out.taskSettings).toEqual({
			idLabels: ["Job#"],
			statusRules: {
				done: ["fixed", ...DEFAULT_STATUS_RULES.done],
				waiting: DEFAULT_STATUS_RULES.waiting,
				open: DEFAULT_STATUS_RULES.open,
			},
		});
		expect(out.migrated).toEqual({ tree: false, emptyTaskTags: [], tasks: 3, filters: null });
	});
});

describe("0.5 tasks matched by ID keys to tasks with their own filter", () => {
	const rec = (id: string, taskIds: string[], extra: Record<string, unknown> = {}) => ({
		id,
		fingerprint: id,
		messageId: null,
		subject: `Subject ${id}`,
		from: "a@example.com",
		fromDomain: "example.com",
		date: "2026-11-01T00:00:00.000Z",
		importedAt: "2026-11-01T00:00:00.000Z",
		source: "eml",
		tags: [],
		matchedKeywords: [],
		keywords: [],
		statusPhrases: [],
		taskIds,
		threadKey: "",
		...extra,
	});
	const out = migrate({
		tags: [],
		categories: [],
		records: [rec("1", ["job#:20117"]), rec("2", ["job#:20120"]), rec("3", [])],
		tasks: [
			{ id: "a", title: "Job # 20117", createdAt: "2026-11-01T00:00:00.000Z", idKeys: ["job#:20117"], threads: ["abc"], include: [], exclude: [], tags: [], notes: [], due: "2026-12-01" },
			{ id: "b", title: "Printer", createdAt: "2026-11-01T00:00:00.000Z", idKeys: [], threads: [], include: ["3"], exclude: [], tags: [], notes: [] },
		],
		taskSettings: { idLabels: ["Job #"], statusRules: DEFAULT_STATUS_RULES, milestones: ["approved"] },
		tagNotes: [],
	});

	it("gives each task a filter that mentions its IDs, and marks the emails that had them", () => {
		expect(out.tasks[0]).toMatchObject({ rule: { anyOf: ["Job # 20117"], fields: ["subject", "body"] }, followReplies: true, statusRules: null, milestones: ["approved"], due: "2026-12-01" });
		expect(out.tasks[0]).not.toHaveProperty("idKeys");
		expect(out.tasks[0]).not.toHaveProperty("threads");
		expect(out.tasks[1]).toMatchObject({ rule: { anyOf: [] }, include: ["3"] });
		expect(out.records.map((r) => r.taskHits)).toEqual([["a"], [], []]);
	});

	it("moves milestones off the task settings, and says what changed", () => {
		expect(out.taskSettings).toEqual({ idLabels: ["Job #"], statusRules: DEFAULT_STATUS_RULES });
		expect(out.migrated).toEqual({ tree: false, emptyTaskTags: [], tasks: null, filters: 2 });
	});

	it("leaves converted data alone the next time", () => {
		expect(migrate({ ...out }).migrated).toBeNull();
	});
});

describe("encryption", () => {
	async function encryptedStore() {
		const file = new MemoryFile();
		const store = new RecordStore(file);
		await store.load();
		const m = migrate({ categories: v1Categories, records: v1Records });
		store.tags = m.tags;
		store.categories = m.categories;
		store.records = m.records;
		const recoveryKey = await store.enableEncryption("correct horse battery staple");
		return { file, store, recoveryKey };
	}

	it("writes no plaintext subjects, senders, keywords, tag or category names", async () => {
		const { file } = await encryptedStore();
		const raw = file.data!;
		for (const secret of ['"Acme"', "licence", "a@example.com", "Newsletters", '"acme"', "Lunch"]) expect(raw).not.toContain(secret);
		const env = JSON.parse(raw);
		expect(env.encrypted).toBe(true);
		expect(env.version).toBe(3);
		expect(env.slots.map((s: { type: string }) => s.type).sort()).toEqual(["passphrase", "recovery"]);
		expect(env.slots.find((s: { type: string }) => s.type === "passphrase").kdf.iterations).toBe(KDF_ITERATIONS);
	}, 30_000);

	it("keeps task settings and note links encrypted, and restores them on unlock", async () => {
		const { file, store } = await encryptedStore();
		store.tasks = [
			{
				id: "t1",
				title: "Sync error",
				createdAt: "2026-11-01T00:00:00.000Z",
				rule: { anyOf: ["Job# 20117"], allOf: [], noneOf: [], senders: [], domains: [], fields: ["subject", "body"] },
				followReplies: true,
				include: [],
				exclude: [],
				tags: ["u"],
				statusRules: null,
				milestones: [],
				notes: ["Solutions/Report fix.md"],
			},
		];
		store.tagNotes = [{ tagId: "u", notes: ["Solutions/Report fix.md"] }];
		store.taskSettings = { idLabels: ["Job#"], statusRules: { done: ["sorted out"], waiting: [], open: [] } };
		store.records[0].taskIds = ["job#:20117"];
		await store.save();
		for (const secret of ["20117", "Sync error", "Report fix", "sorted out"]) expect(file.data).not.toContain(secret);
		await store.lock();
		expect(store.tasks).toEqual([]);
		await store.unlock("correct horse battery staple");
		expect(store.tasks[0]).toMatchObject({ title: "Sync error", rule: { anyOf: ["Job# 20117"] }, notes: ["Solutions/Report fix.md"] });
		expect(store.tagNotes).toEqual([{ tagId: "u", notes: ["Solutions/Report fix.md"] }]);
		expect(store.taskSettings.statusRules.done).toEqual(["sorted out"]);
		expect(store.records[0].taskIds).toEqual(["job#:20117"]);
	}, 30_000);

	it("round-trips, rejects a wrong passphrase, and locks", async () => {
		const { file, store } = await encryptedStore();
		const reopened = new RecordStore(file);
		await reopened.load();
		expect(reopened.locked).toBe(true);
		expect(reopened.records).toEqual([]);
		await expect(reopened.unlock("wrong passphrase!!")).rejects.toBeInstanceOf(WrongPassphraseError);
		await reopened.unlock("correct horse battery staple");
		expect(reopened.locked).toBe(false);
		expect(reopened.records.map((r) => r.subject)).toEqual(["Acme licence", "Lunch"]);
		await reopened.lock();
		expect(reopened.locked).toBe(true);
		expect(reopened.records).toEqual([]);
		await expect(reopened.save()).rejects.toThrow("locked");
		void store;
	}, 30_000);

	it("uses a fresh IV for every save", async () => {
		const { file, store } = await encryptedStore();
		await store.save();
		const [a, b] = file.writes.slice(-2).map((w) => JSON.parse(w));
		expect(a.iv).not.toBe(b.iv);
		expect(a.data).not.toBe(b.data);
	}, 30_000);

	it("can be turned off again", async () => {
		const { file, store } = await encryptedStore();
		await store.disableEncryption();
		const plain = JSON.parse(file.data!);
		expect(plain.encrypted).toBe(false);
		expect(plain.records[0].subject).toBe("Acme licence");
	}, 30_000);
});

describe("change notifications", () => {
	it("a listener that re-subscribes during notify runs once and doesn't loop", async () => {
		const store = new RecordStore(new MemoryFile());
		await store.load();
		let calls = 0;
		let unsub: () => void = () => {};
		// Mirrors the settings tab: on each change it unsubscribes and subscribes again.
		const subscribe = () => {
			unsub = store.onChange(() => {
				calls++;
				if (calls > 50) throw new Error("notify looped");
				unsub();
				subscribe();
			});
		};
		subscribe();
		await store.save();
		expect(calls).toBe(1);
		await store.save();
		expect(calls).toBe(2);
	});

	it("listeners added during a notification wait for the next one", async () => {
		const store = new RecordStore(new MemoryFile());
		await store.load();
		let late = 0;
		store.onChange(() => void store.onChange(() => late++));
		await store.save();
		expect(late).toBe(0);
	});
});

describe("recovery key", () => {
	async function setup() {
		const file = new MemoryFile();
		const store = new RecordStore(file);
		await store.load();
		const m = migrate({ categories: v1Categories, records: v1Records });
		store.tags = m.tags;
		store.categories = m.categories;
		store.records = m.records;
		const recoveryKey = await store.enableEncryption("correct horse battery staple");
		return { file, store, recoveryKey };
	}
	const reopen = async (file: MemoryFile) => {
		const s = new RecordStore(file);
		await s.load();
		return s;
	};

	it("is 32 readable characters and normalises sloppy input", () => {
		const key = newRecoveryKey();
		expect(key).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/);
		expect(normaliseRecoveryKey(key.toLowerCase().replace(/-/g, " "))).toBe(key);
		expect(normaliseRecoveryKey("abcO-ilxx")).toBe("ABC0-11XX");
	});

	it("unlocks without the passphrase, and wrong keys are rejected", async () => {
		const { file, recoveryKey } = await setup();
		const s = await reopen(file);
		expect(s.hasRecoveryKey).toBe(true);
		await expect(s.unlockWithRecoveryKey(newRecoveryKey())).rejects.toBeInstanceOf(WrongPassphraseError);
		await s.unlockWithRecoveryKey(recoveryKey.toLowerCase());
		expect(s.records).toHaveLength(2);
	}, 60_000);

	it("survives a passphrase change; a new recovery key replaces the old one", async () => {
		const { file, store, recoveryKey } = await setup();
		await store.changePassphrase("a brand new passphrase");
		let s = await reopen(file);
		await expect(s.unlock("correct horse battery staple")).rejects.toBeInstanceOf(WrongPassphraseError);
		await s.unlock("a brand new passphrase");
		s = await reopen(file);
		await s.unlockWithRecoveryKey(recoveryKey);
		const fresh = await s.regenerateRecoveryKey();
		s = await reopen(file);
		await expect(s.unlockWithRecoveryKey(recoveryKey)).rejects.toBeInstanceOf(WrongPassphraseError);
		await s.unlockWithRecoveryKey(fresh);
		expect(s.records).toHaveLength(2);
	}, 60_000);

	it("opens an older v2 file and upgrades it, flagging the missing recovery key", async () => {
		const file = new MemoryFile();
		// A 0.4 payload: categories in a tree, records with category ids.
		const old = { categories: v1Categories, records: v1Records };
		const kdf = newKdfParams();
		file.data = JSON.stringify(await encryptJson(await deriveKey("old passphrase here", kdf), kdf, old));
		const s = await reopen(file);
		expect(s.locked).toBe(true);
		await s.unlock("old passphrase here");
		expect(s.records).toHaveLength(2);
		expect(s.records[0].tags).toEqual(["u"]);
		expect(s.migration).toMatchObject({ emptyTaskTags: [] });
		expect(s.upgradedWithoutRecovery).toBe(true);
		expect(s.hasRecoveryKey).toBe(false);
		expect(JSON.parse(file.data!).version).toBe(3);
		const again = await reopen(file);
		await again.unlock("old passphrase here");
		expect(again.records).toHaveLength(2);
	}, 60_000);
});

describe("damaged files", () => {
	class BackedUpFile extends MemoryFile {
		backups: (string | null)[] = [];
		async backup() {
			this.backups.push(this.data);
			return "records.backup-1.json";
		}
	}

	it("starts empty on unreadable JSON, after keeping a copy", async () => {
		const file = new BackedUpFile();
		file.data = "{not json";
		const store = new RecordStore(file);
		await store.load();
		expect(store.records).toEqual([]);
		expect(store.problem).toEqual({ kind: "unreadable", count: 0, backupPath: "records.backup-1.json" });
		expect(file.backups).toEqual(["{not json"]);
		expect(file.writes).toEqual([]);
	});

	it("skips unusable entries, counts them and keeps a copy", async () => {
		const file = new BackedUpFile();
		const m = migrate({ categories: v1Categories, records: v1Records });
		file.data = JSON.stringify({ version: 3, encrypted: false, tags: [...m.tags, { id: "bad" }], categories: m.categories, records: [...m.records, { id: "r3" }, 5] });
		const store = new RecordStore(file);
		await store.load();
		expect(store.records).toHaveLength(2);
		expect(store.tags).toHaveLength(1);
		expect(store.problem).toMatchObject({ kind: "dropped", count: 3 });
		expect(store.migration).toBeNull();
		expect(file.backups).toHaveLength(1);
	});

	it("keeps a copy of a 0.4 file before converting its categories, and says so", async () => {
		const file = new BackedUpFile();
		const original = JSON.stringify({ version: 2, encrypted: false, categories: v1Categories, records: [] });
		file.data = original;
		const store = new RecordStore(file);
		await store.load();
		expect(store.problem).toBeNull();
		expect(store.migration).toEqual({ backupPath: "records.backup-1.json", tree: true, emptyTaskTags: [], tasks: null, filters: null });
		expect(file.backups).toEqual([original]);
		expect(JSON.parse(file.data!).version).toBe(5);
	});

	it("reports nothing for a clean file", async () => {
		const file = new BackedUpFile();
		const m = migrate({ categories: v1Categories, records: [] });
		file.data = JSON.stringify({ version: 4, encrypted: false, ...m, records: [] });
		const store = new RecordStore(file);
		await store.load();
		expect(store.problem).toBeNull();
		expect(store.migration).toBeNull();
		expect(file.backups).toEqual([]);
		expect(file.writes).toEqual([]);
	});
});

describe("plain copies when encryption is turned on", () => {
	class FileWithCopies extends MemoryFile {
		/** Whether the main file was already encrypted when plain copies were cleared. */
		clearedAfter: boolean[] = [];
		async clearPlainCopies() {
			this.clearedAfter.push(JSON.parse(this.data!).encrypted === true);
			return 1;
		}
	}

	it("clears plain backups only after the encrypted file is saved", async () => {
		const file = new FileWithCopies();
		const store = new RecordStore(file);
		await store.load();
		await store.enableEncryption("correct horse battery staple");
		expect(file.clearedAfter).toEqual([true]);
	}, 60_000);

	it("still turns encryption on if a copy can't be removed", async () => {
		const file = new FileWithCopies();
		file.clearPlainCopies = async () => {
			throw new Error("busy");
		};
		const store = new RecordStore(file);
		await store.load();
		await expect(store.enableEncryption("correct horse battery staple")).resolves.toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){7}$/);
		expect(store.encrypted).toBe(true);
	}, 60_000);

	it("doesn't clear anything for plain saves", async () => {
		const file = new FileWithCopies();
		const store = new RecordStore(file);
		await store.load();
		await store.save();
		expect(file.clearedAfter).toEqual([]);
	});
});

describe("locking and confirming", () => {
	async function encrypted() {
		const file = new MemoryFile();
		const store = new RecordStore(file);
		await store.load();
		const m = migrate({ categories: v1Categories, records: v1Records });
		store.tags = m.tags;
		store.categories = m.categories;
		store.records = m.records;
		const recoveryKey = await store.enableEncryption("correct horse battery staple");
		return { file, store, recoveryKey };
	}

	it("re-encrypts the file on lock, even if it was replaced with plain text", async () => {
		const { file, store } = await encrypted();
		file.data = JSON.stringify({ version: 2, encrypted: false, categories: [], records: [] });
		expect(await store.lock()).toBe(true);
		expect(store.locked).toBe(true);
		const env = JSON.parse(file.data!);
		expect(env.encrypted).toBe(true);
		expect(file.data).not.toContain("Acme");
		await store.unlock("correct horse battery staple");
		expect(store.records).toHaveLength(2);
	}, 60_000);

	it("won't claim to lock a store that isn't encrypted", async () => {
		const store = new RecordStore(new MemoryFile());
		await store.load();
		expect(await store.lock()).toBe(false);
		expect(store.locked).toBe(false);
	});

	it("confirms with the passphrase or the recovery key, and rejects anything else", async () => {
		const { store, recoveryKey } = await encrypted();
		await store.confirmSecret("correct horse battery staple");
		await store.confirmSecret(recoveryKey.toLowerCase());
		await expect(store.confirmSecret("not it at all!")).rejects.toBeInstanceOf(WrongPassphraseError);
	}, 60_000);

	it("says a file from a newer version is unsupported, not that the passphrase is wrong", async () => {
		const { file } = await encrypted();
		file.data = JSON.stringify({ ...JSON.parse(file.data!), version: 4 });
		const store = new RecordStore(file);
		await store.load();
		expect(store.locked).toBe(true);
		await expect(store.unlock("correct horse battery staple")).rejects.toBeInstanceOf(UnsupportedVersionError);
	}, 60_000);
});

describe("reset settings", () => {
	it("removes tags, categories and tag notes, resets task settings, and keeps emails and tasks untagged", async () => {
		const file = new MemoryFile();
		file.data = JSON.stringify({ version: 1, records: v1Records });
		const store = new RecordStore(file);
		await store.load(v1Categories);
		store.taskSettings = { idLabels: ["Job#"], statusRules: { done: ["fixed"], waiting: [], open: [] } };
		store.tagNotes = [{ tagId: "u", notes: ["Note.md"] }];
		store.records[0].tagsAdded = ["u"];
		store.tasks = [
			{ id: "t1", title: "Job# 1", createdAt: "2026-11-01T00:00:00.000Z", rule: { anyOf: ["Job# 1"], allOf: [], noneOf: [], senders: [], domains: [], fields: ["subject"] }, followReplies: true, include: ["r1"], exclude: [], tags: ["u"], statusRules: null, milestones: [], notes: ["Task.md"] },
		];

		store.resetSettings();
		await store.save();

		expect(store.tags).toEqual([]);
		expect(store.categories).toEqual([]);
		expect(store.tagNotes).toEqual([]);
		expect(store.taskSettings).toEqual({ idLabels: [], statusRules: DEFAULT_STATUS_RULES });
		expect(store.records).toHaveLength(2);
		expect(store.records.map((r) => [r.tags, r.matchedKeywords, r.tagsAdded])).toEqual([[[], [], undefined], [[], [], undefined]]);
		expect(store.tasks).toHaveLength(1);
		expect(store.tasks[0]).toMatchObject({ tags: [], include: ["r1"], notes: ["Task.md"] });
		const saved = JSON.parse(file.data!);
		expect(saved.tags).toEqual([]);
		expect(saved.categories).toEqual([]);
		expect(saved.records).toHaveLength(2);
	});
});

describe("tags by hand", () => {
	const record = (id: string, subject: string, tags: string[], manual: boolean) => ({
		id,
		fingerprint: id,
		messageId: null,
		subject,
		from: "a@example.com",
		fromDomain: "example.com",
		date: "2026-11-01T00:00:00.000Z",
		importedAt: "2026-11-01T00:00:00.000Z",
		source: "eml",
		tags,
		manual,
		matchedKeywords: [],
		keywords: subject.toLowerCase().split(" "),
		statusPhrases: [],
		taskIds: [],
		threadKey: "",
		taskHits: [],
	});
	const tags = [
		{ id: "acme", name: "Acme", rule: { anyOf: ["acme"], allOf: [], noneOf: [], senders: [], domains: [], fields: ["subject", "body"] }, requires: [] },
		{ id: "finance", name: "Finance", rule: { anyOf: [], allOf: [], noneOf: [], senders: [], domains: [], fields: ["subject", "body"] }, requires: [] },
	];

	it("turns an email tagged by hand (0.4) into tags put on and taken off by hand, keeping the tags it shows", () => {
		const out = migrate({
			tags,
			categories: [],
			taskSettings: { idLabels: [], statusRules: DEFAULT_STATUS_RULES },
			records: [record("r1", "Acme licence", ["finance"], true), record("r2", "Acme licence", ["acme"], false)],
		});
		expect(out.records[0]).toMatchObject({ tags: ["finance"], tagsAdded: ["finance"], tagsRemoved: ["acme"] });
		expect(out.records[0]).not.toHaveProperty("manual");
		expect(out.records[1].tagsAdded).toBeUndefined();
		expect(out.records[1].tagsRemoved).toBeUndefined();
	});

	it("drops tags that no longer exist from the lists", () => {
		const r = { ...record("r1", "Hello", ["finance"], false), tagsAdded: ["finance", "gone"], tagsRemoved: ["acme", "finance"] };
		const out = migrate({ tags, categories: [], taskSettings: { idLabels: [], statusRules: DEFAULT_STATUS_RULES }, records: [r] });
		expect(out.records[0]).toMatchObject({ tagsAdded: ["finance"], tagsRemoved: ["acme"] });
	});
});
