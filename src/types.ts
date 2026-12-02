export type TaskStatus = "open" | "waiting" | "done";
export type DateGranularity = "day" | "week" | "month";
export type MatchField = "subject" | "body" | "from";

/** The part of an email a condition looks at. "to" covers To and Cc; "any" is every part. */
export type ConditionField = "subject" | "from" | "to" | "body" | "any";
/**
 * How strictly a condition's text must match:
 * - loose: the same letters and digits in order; case, spacing and punctuation don't matter.
 * - exact: the same characters, as a whole phrase; only case and the amount of spacing don't matter.
 * - field: a label and its value, e.g. a table row "Status | Active" or a line "Status: Active".
 */
export type Strictness = "loose" | "exact" | "field";

export interface Condition {
	field: ConditionField;
	strict: Strictness;
	/** The text to find (loose and exact). For a field condition, "Label: value" for display. */
	text: string;
	/** Field conditions: the label, e.g. "Status". */
	label?: string;
	/** Field conditions: its whole value, e.g. "Active". */
	value?: string;
}

/** A label and its value in an email's body, e.g. a two-cell table row. Only exists during import. */
export interface FieldPair {
	label: string;
	value: string;
}

/**
 * A status a label and its value in an email's body set, e.g. Done when "Status" is "Resolved".
 * Stricter than a phrase: the same words in a comment don't count.
 */
export interface StatusField {
	status: TaskStatus;
	label: string;
	value: string;
}

/** Where a template finds its task IDs and what they look like, e.g. 5 digits after "ExampleDesk:" in the subject. */
export interface IdSpec {
	/** The text just before the ID, e.g. "ExampleDesk:". */
	label: string;
	field: "subject" | "body" | "any";
	/** digits: 0-9 only; alnum: letters and digits (with dashes inside). */
	shape: "digits" | "alnum";
	/** Exactly this many characters; unset for any length. */
	length?: number;
}

export interface Rule {
	/** Match if at least one of these appears. */
	anyOf: string[];
	/** Match only if every one of these appears. */
	allOf: string[];
	/** Never match if any of these appears. */
	noneOf: string[];
	/** Exact sender addresses, e.g. someone@example.com */
	senders: string[];
	/** Sender domains; subdomains match too, e.g. example.com matches mail.example.com */
	domains: string[];
	/** Which parts of the email the keyword lists are checked against. */
	fields: MatchField[];
	/**
	 * Conditions that each look at one part of the email, at a chosen strictness. All must match,
	 * on top of the lists above. Body and To conditions can only be checked at import.
	 */
	conditions?: Condition[];
	/**
	 * Other sets of conditions, as alternatives: the email matches when every condition of
	 * `conditions` matches, or every condition of one of these sets does.
	 */
	orGroups?: Condition[][];
	/** Only emails that have one of these tags. A task built on a tag uses this, so it follows the tag. */
	tagIds?: string[];
}

/** A label emails get when its filter matches (or when you add it by hand). Tags have no colour; categories do. */
export interface Tag {
	id: string;
	name: string;
	rule: Rule;
	/**
	 * "Only when also tagged": if not empty, the tag is only applied when the email also
	 * has at least one of these tags, e.g. Sync only within Helpdesk.
	 */
	requires: string[];
}

/** A named group of tags. An email is in a category when it has any of its tags. */
export interface Category {
	id: string;
	name: string;
	color: string;
	/** A tag can sit in several categories, e.g. Acme in Newsletters and Vendors. */
	tagIds: string[];
}

/**
 * Something you're tracking: a set of emails. Emails join on their own when they match the
 * task's filter (e.g. mention "ExampleDesk: 30551") or reply in its threads; you can also add
 * or remove them by hand. Lives in records.json, so it's encrypted with everything else.
 */
export interface Task {
	id: string;
	title: string;
	createdAt: string;
	/** Which emails it tracks. Terms in `anyOf` match IDs loosely: spacing and punctuation don't matter. */
	rule: Rule;
	/** Replies (same subject thread) to its emails join it. */
	followReplies: boolean;
	/** Emails added by hand; these always belong to this task. */
	include: string[];
	/** Emails removed by hand; they never join this task on their own. */
	exclude: string[];
	/** Tags you gave the task itself, on top of its emails' tags. */
	tags: string[];
	/** Its own status phrases; null uses the defaults in the task settings. */
	statusRules: StatusRules | null;
	/** Label/value fields that set its status; they win over phrases. Only seen in emails imported after they're set. */
	statusFields?: StatusField[];
	/** Ordered progress steps, each reached when one of its emails first contains the phrase. */
	milestones: string[];
	/** Status you set by hand; holds until a newer email changes it. */
	override?: { status: TaskStatus; at: string };
	due?: string;
	/** Vault paths of notes linked to this task. */
	notes: string[];
	/**
	 * Set on a template: it tracks no emails itself, but starts one task for each ID found in
	 * the emails its filter matches (e.g. "Sync Errors" → one task per ExampleDesk ID).
	 * Empty `idLabels` uses the labels in the task settings. `skipped` holds the IDs of tasks you
	 * stopped tracking, so they aren't started again.
	 */
	template?: { idLabels: string[]; skipped: string[]; idSpec?: IdSpec };
	/** The template that started (or adopted) this task. Its status phrases, milestones, tags and replies setting apply. */
	parentId?: string;
}

/** Defaults for every task. */
export interface TaskSettings {
	/** Labels that mark a task ID, e.g. ["Job#"]: an email with a new "Job# 20117" starts a task for it. */
	idLabels: string[];
	/** Phrases that move a task's status when a newer email contains them, unless the task has its own. */
	statusRules: StatusRules;
}

/** Notes linked to a tag, so they show on every task with that tag. */
export interface TagNotes {
	tagId: string;
	notes: string[];
}

export interface StatusRules {
	done: string[];
	waiting: string[];
	/** Reopen phrases, e.g. "not resolved". */
	open: string[];
}

export const DEFAULT_STATUS_RULES: StatusRules = {
	done: ["resolved", "completed", "closed"],
	waiting: ["waiting for", "waiting on", "pending", "on hold"],
	open: ["reopened", "not resolved", "still not working", "still an issue"],
};

/**
 * Everything the plugin keeps about an email. The body, HTML, recipients and
 * attachments are deliberately absent: they exist only in memory during import.
 */
export interface EmailRecord {
	id: string;
	/** Hash of Message-ID (or sender+subject+date); used to skip duplicates. */
	fingerprint: string;
	messageId: string | null;
	subject: string | null;
	from: string;
	fromDomain: string;
	/** ISO timestamp of when the email was sent (falls back to import time). */
	date: string;
	importedAt: string;
	source: "eml" | "msg";
	/** Ids of the tags the email has: its filters' tags with your changes by hand (see withHandTags); empty = Untagged. */
	tags: string[];
	/** Tags you put on this email by hand: it keeps them whatever its filters say. */
	tagsAdded?: string[];
	/** Tags you took off this email by hand: their filters don't put them back. */
	tagsRemoved?: string[];
	matchedKeywords: string[];
	/** Top terms from subject and body, kept so filters can be re-run later. */
	keywords: string[];
	/** Task status and milestone phrases found in this email (quoted replies ignored). */
	statusPhrases: string[];
	/** Status fields found in this email, as "label=value" keys; only the ones a task asks for. */
	fieldHits?: string[];
	/** Task IDs found for the configured ID labels, e.g. "job#:20117". Nothing else with digits is kept. */
	taskIds: string[];
	/** Hash of the subject without RE:/FW:, so replies without an ID can join their thread's task. */
	threadKey: string;
	/** Tasks whose filter matched this email: the full email at import, stored data on a re-check. */
	taskHits: string[];
}

export type PanelType =
	| "activity"
	| "share"
	| "matrix"
	| "weekhour"
	| "calendar"
	| "senders"
	| "status"
	| "issues"
	| "resolution"
	| "taskTrend";

export const PANEL_TYPE_IDS: PanelType[] = [
	"activity",
	"share",
	"matrix",
	"weekhour",
	"calendar",
	"senders",
	"status",
	"issues",
	"resolution",
	"taskTrend",
];

export interface PanelConfig {
	id: string;
	type: PanelType;
	/** Variant within the type, e.g. "stacked" | "grouped" | "lines" for activity. */
	style?: string;
	width: "half" | "full";
	/** Turned off: kept in the preset, not drawn. */
	hidden?: boolean;
}

/**
 * Non-sensitive preferences, saved in data.json. Tags, categories and records live in
 * records.json, which is the file that gets encrypted.
 */
export interface TrackerSettings {
	storeSubject: boolean;
	keywordCount: number;
	gmailLinks: boolean;
	/** Show what a drop contained (file names, types, sizes; never content). */
	dropDiagnostics: boolean;
	/** After an import, show the emails (in memory only) so text can be picked to track. */
	previewOnImport: boolean;
	/** The import window shows HTML emails adapted to a dark theme instead of as sent. */
	previewDark: boolean;
	/** The import window highlights the words filters, IDs and status phrases picked up. */
	previewHighlights: boolean;
	/** Saved sets of charts; the active one is shown. */
	chartPresets: ChartPreset[];
	activePreset: string;
	/** The charts section is expanded. */
	chartsOpen: boolean;
	/** Minutes of inactivity before an encrypted store locks itself; 0 = never. */
	autoLockMinutes: number;
	/**
	 * True while encryption is on. If records.json later turns up unencrypted or missing,
	 * this is how the plugin notices and warns instead of silently saving plain text.
	 */
	encryptionExpected: boolean;
	/** Folder new task notes are created in. */
	noteFolder: string;
	/** Optional note used as the template for new task notes. */
	noteTemplate: string;
	/** Write the linked tasks and tags into a note's frontmatter. */
	noteFrontmatter: boolean;
}

/** A named set of charts, to switch between views quickly. */
export interface ChartPreset {
	id: string;
	name: string;
	panels: PanelConfig[];
	granularity: DateGranularity | "auto";
	/** The summary numbers above the charts are turned off. */
	hideSummary?: boolean;
	/** Emails left out of the charts (the eye on their row). */
	hiddenEmails?: string[];
	/** Tasks left out of the charts, with their emails; a per-ID task leaves out all its IDs. */
	hiddenTasks?: string[];
}

export const DEFAULT_PANELS: PanelConfig[] = [
	{ id: "p-activity", type: "activity", style: "stacked", width: "full" },
	{ id: "p-share", type: "share", style: "bars", width: "half" },
	{ id: "p-weekhour", type: "weekhour", width: "half" },
];

export function defaultPresets(panels: PanelConfig[] = DEFAULT_PANELS): ChartPreset[] {
	return [
		{ id: "overview", name: "Overview", panels: structuredClone(panels), granularity: "auto" },
		{
			id: "tasks",
			name: "Tasks",
			panels: [
				{ id: "p-status", type: "status", width: "full" },
				{ id: "p-issues", type: "issues", width: "half" },
				{ id: "p-resolution", type: "resolution", width: "half" },
			],
			granularity: "auto",
		},
	];
}

export const DEFAULT_SETTINGS: TrackerSettings = {
	storeSubject: true,
	keywordCount: 15,
	gmailLinks: false,
	dropDiagnostics: false,
	previewOnImport: true,
	previewDark: false,
	previewHighlights: true,
	chartPresets: defaultPresets(),
	activePreset: "overview",
	chartsOpen: true,
	autoLockMinutes: 30,
	encryptionExpected: false,
	noteFolder: "Task notes",
	noteTemplate: "",
	noteFrontmatter: true,
};

export function defaultTaskSettings(): TaskSettings {
	return { idLabels: [], statusRules: structuredClone(DEFAULT_STATUS_RULES) };
}

export function emptyRule(): Rule {
	return { anyOf: [], allOf: [], noneOf: [], senders: [], domains: [], fields: ["subject", "body"] };
}
