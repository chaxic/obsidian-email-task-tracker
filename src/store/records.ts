import { createHash, randomUUID } from "crypto";
import type { Category, EmailRecord, FieldPair, Tag, TagNotes, Task, TaskSettings, TrackerSettings } from "../types";
import type { ParsedEmail } from "../ingest/parse";
import { extractKeywords } from "../ingest/keywords";
import { classify, filterTagsOf, inputFromRecord, sameTags, withHandTags, type Classification } from "../classify/engine";
import { allFieldKeys, allPhrases, detectFieldHits, detectPhrases, hitsFor, idLabelsFor } from "../classify/tasks";
import { cleanLabels, extractTaskIds, mergeIds, threadKeyOf, type IdLabel } from "../classify/taskIds";
import { domainOf, type MatchInput } from "../classify/rules";
import { extractFields } from "../ingest/fields";
import { emptyPayload, migrate, type MigrationNotes, type Payload } from "./migrate";
import {
	decryptJson,
	deriveKey,
	generateDataKey,
	isEncryptedEnvelope,
	makeSlot,
	newRecoveryKey,
	normaliseRecoveryKey,
	openPayload,
	openSlot,
	sealPayload,
	UnsupportedVersionError,
	WrongPassphraseError,
	type EncryptedEnvelope,
	type KeySlot,
	type SlotType,
} from "./crypto";
import { isObject } from "./validate";

export interface Persistence {
	load(): Promise<string | null>;
	save(data: string): Promise<void>;
	/** Copy the file aside before data in it is discarded. Returns where the copy went. */
	backup?(): Promise<string | null>;
	/** Delete unencrypted backup copies, once the data is safely encrypted. Returns how many went. */
	clearPlainCopies?(): Promise<number>;
}

/** Something in the file couldn't be used. A copy of the original was kept first, if possible. */
export interface StoreProblem {
	kind: "unreadable" | "dropped";
	/** How many tags, categories and records were skipped ("dropped" only). */
	count: number;
	backupPath: string | null;
}

/** Set when an older format was converted. */
export interface StoreMigration extends MigrationNotes {
	backupPath: string | null;
}

export type ChangeReason = "records" | "settings" | "lock";

export type { Payload };
export { migrate };

interface PlainFile extends Payload {
	version: 5;
	encrypted: false;
}

export class LockedError extends Error {
	constructor() {
		super("The tracker is locked");
		this.name = "LockedError";
	}
}

/**
 * Holds tags, categories and records in memory and persists them to one file,
 * either as plain JSON or as an encrypted envelope.
 */
export class RecordStore {
	records: EmailRecord[] = [];
	tags: Tag[] = [];
	/** Groups of tags. */
	categories: Category[] = [];
	tasks: Task[] = [];
	/** How tasks are recognised: ID labels, status phrases, milestones. */
	taskSettings: TaskSettings = emptyPayload().taskSettings;
	/** Notes linked to tags, shown on every task with that tag. */
	tagNotes: TagNotes[] = [];
	/** Set once after an older encrypted file was upgraded and still has no recovery key. */
	upgradedWithoutRecovery = false;
	/** Set by load or unlock when the file couldn't be fully read; the plugin reports and clears it. */
	problem: StoreProblem | null = null;
	/** Set by load or unlock after an older format was converted; the plugin reports and clears it. */
	migration: StoreMigration | null = null;
	private listeners = new Set<(reason: ChangeReason) => void>();
	/** In memory only while unlocked. */
	private dataKey: CryptoKey | null = null;
	/** Wrapped copies of the data key; null when encryption is off. */
	private slots: KeySlot[] | null = null;
	/** The file as read from disk while locked. */
	private envelope: EncryptedEnvelope | null = null;

	constructor(private persistence: Persistence) {}

	get encrypted(): boolean {
		return this.slots !== null || this.envelope !== null;
	}

	get locked(): boolean {
		return this.envelope !== null;
	}

	private currentSlots(): KeySlot[] {
		if (this.slots) return this.slots;
		return this.envelope?.version === 3 ? this.envelope.slots : [];
	}

	get hasRecoveryKey(): boolean {
		return this.currentSlots().some((s) => s.type === "recovery");
	}

	get recoveryKeyCreatedAt(): string | null {
		return this.currentSlots().find((s) => s.type === "recovery")?.createdAt ?? null;
	}

	/**
	 * Load the file. `legacyCategories` are the v1 categories from data.json,
	 * used when the file predates categories living here.
	 */
	async load(legacyCategories: unknown[] = []): Promise<void> {
		const raw = await this.persistence.load();
		let parsed: unknown = null;
		if (raw) {
			try {
				parsed = JSON.parse(raw);
			} catch {
				// Damaged file: keep a copy, then carry on empty rather than refusing to start.
				this.problem = { kind: "unreadable", count: 0, backupPath: await this.backup() };
				this.applyPayload(emptyPayload());
				return;
			}
		}
		if (isEncryptedEnvelope(parsed)) {
			this.envelope = parsed;
			this.slots = parsed.version === 3 && Array.isArray(parsed.slots) ? parsed.slots : null;
			this.applyPayload(emptyPayload());
			return;
		}
		const file = isObject(parsed) ? parsed : {};
		const fileCategories = Array.isArray(file.categories) ? file.categories : [];
		const useLegacy = !Array.isArray(file.tags) && !fileCategories.length;
		await this.applyChecked(useLegacy ? { ...file, categories: legacyCategories } : file);
		if (this.migration) await this.saveMigrated();
	}

	async unlock(passphrase: string): Promise<void> {
		const env = this.envelope;
		if (!env) return;
		if (env.version === 2) {
			// Older format: upgrade to a data key with a passphrase slot.
			const payload = await decryptJson(await deriveKey(passphrase, env.kdf), env);
			this.dataKey = await generateDataKey();
			this.slots = [await makeSlot("passphrase", passphrase, this.dataKey)];
			await this.finishUnlock(payload);
			this.upgradedWithoutRecovery = true;
			await this.save();
			return;
		}
		await this.unlockSlot("passphrase", passphrase);
	}

	async unlockWithRecoveryKey(recoveryKey: string): Promise<void> {
		if (!this.envelope) return;
		await this.unlockSlot("recovery", normaliseRecoveryKey(recoveryKey));
	}

	private async unlockSlot(type: SlotType, secret: string): Promise<void> {
		const env = this.envelope;
		if (env?.version !== 3) throw new UnsupportedVersionError();
		const slot = env.slots.find((s) => s.type === type);
		if (!slot) throw new WrongPassphraseError();
		const dataKey = await openSlot(slot, secret);
		const payload = await openPayload(dataKey, env);
		this.dataKey = dataKey;
		this.slots = env.slots;
		await this.finishUnlock(payload);
	}

	private async finishUnlock(payload: unknown): Promise<void> {
		this.envelope = null;
		await this.applyChecked(isObject(payload) ? payload : {});
		if (this.migration) await this.saveMigrated();
		this.notify("lock");
	}

	/** Migrate and validate what was read; if anything had to be skipped or converted, keep a copy of the file first. */
	private async applyChecked(raw: Record<string, unknown>): Promise<void> {
		const result = migrate(raw);
		const backupPath = result.dropped > 0 || result.migrated ? await this.backup() : null;
		if (result.dropped > 0) this.problem = { kind: "dropped", count: result.dropped, backupPath };
		if (result.migrated) this.migration = { ...result.migrated, backupPath };
		this.applyPayload(result);
	}

	/** Write converted data straight away, so the old format (and its backup) is only dealt with once. */
	private async saveMigrated(): Promise<void> {
		try {
			await this.save();
		} catch {
			// The next save writes the new format anyway.
		}
	}

	private async backup(): Promise<string | null> {
		try {
			return (await this.persistence.backup?.()) ?? null;
		} catch {
			return null;
		}
	}

	/**
	 * Write the current data encrypted, then forget the key and the decrypted data.
	 * Writing first means the file on disk is certain to be encrypted and up to date.
	 * Returns false if there's no key to lock with (encryption isn't set up).
	 */
	async lock(): Promise<boolean> {
		if (this.locked) return true;
		if (!this.dataKey || !this.slots) return false;
		const envelope = await sealPayload(this.dataKey, this.slots, this.payload());
		await this.persistence.save(JSON.stringify(envelope));
		this.envelope = envelope;
		this.dataKey = null;
		this.applyPayload(emptyPayload());
		this.notify("lock");
		return true;
	}

	/**
	 * Throws WrongPassphraseError unless `secret` is the current passphrase or recovery key.
	 * Used to confirm sensitive changes; the recovery key counts so that someone who unlocked
	 * with it (and doesn't know the passphrase) isn't shut out of these settings.
	 */
	async confirmSecret(secret: string): Promise<void> {
		const slots = this.currentSlots();
		const passphrase = slots.find((s) => s.type === "passphrase");
		const recovery = slots.find((s) => s.type === "recovery");
		try {
			if (!passphrase) throw new WrongPassphraseError();
			await openSlot(passphrase, secret);
		} catch (e) {
			if (!(e instanceof WrongPassphraseError) || !recovery) throw e;
			await openSlot(recovery, normaliseRecoveryKey(secret));
		}
	}

	async save(): Promise<void> {
		if (this.locked) throw new LockedError();
		const payload = this.payload();
		const data =
			this.dataKey && this.slots
				? await sealPayload(this.dataKey, this.slots, payload)
				: ({ version: 5, encrypted: false, ...payload } satisfies PlainFile);
		await this.persistence.save(JSON.stringify(data));
		this.notify("records");
	}

	/**
	 * Turn encryption on. Plain backup copies are deleted once the encrypted file is saved,
	 * so they don't outlive it. Returns the recovery key, which is shown once and never stored.
	 */
	async enableEncryption(passphrase: string): Promise<string> {
		if (this.locked) throw new LockedError();
		const recoveryKey = newRecoveryKey();
		this.dataKey = await generateDataKey();
		this.slots = [await makeSlot("passphrase", passphrase, this.dataKey), await makeSlot("recovery", recoveryKey, this.dataKey)];
		await this.save();
		try {
			await this.persistence.clearPlainCopies?.();
		} catch {
			// Encryption is on regardless; a backup that couldn't be removed is left as it was.
		}
		return recoveryKey;
	}

	/** Only the passphrase slot changes, so the recovery key keeps working. */
	async changePassphrase(passphrase: string): Promise<void> {
		await this.replaceSlot("passphrase", passphrase);
	}

	/** Replaces the recovery slot; the previous recovery key stops working. */
	async regenerateRecoveryKey(): Promise<string> {
		const recoveryKey = newRecoveryKey();
		await this.replaceSlot("recovery", recoveryKey);
		this.upgradedWithoutRecovery = false;
		return recoveryKey;
	}

	private async replaceSlot(type: SlotType, secret: string): Promise<void> {
		if (this.locked) throw new LockedError();
		if (!this.dataKey || !this.slots) throw new Error("Encryption is off");
		const slot = await makeSlot(type, secret, this.dataKey);
		this.slots = [...this.slots.filter((s) => s.type !== type), slot];
		await this.save();
	}

	async disableEncryption(): Promise<void> {
		if (this.locked) throw new LockedError();
		this.dataKey = null;
		this.slots = null;
		this.upgradedWithoutRecovery = false;
		await this.save();
	}

	notify(reason: ChangeReason = "records"): void {
		// Iterate a snapshot: Set.forEach also visits entries added during the loop,
		// so a listener that re-subscribes would otherwise run forever.
		for (const fn of [...this.listeners]) fn(reason);
	}

	onChange(fn: (reason: ChangeReason) => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	hasFingerprint(fingerprint: string): boolean {
		return this.records.some((r) => r.fingerprint === fingerprint);
	}

	get(id: string): EmailRecord | undefined {
		return this.records.find((r) => r.id === id);
	}

	remove(id: string): void {
		this.records = this.records.filter((r) => r.id !== id);
	}

	/** Deletes every record and task. Tags, categories, task settings and tag notes stay. */
	purge(): void {
		this.records = [];
		this.tasks = [];
	}

	/**
	 * Removes every tag, category and tag note, and puts the task settings back to their
	 * defaults. Emails and tasks are kept, untagged; their tags would otherwise point at nothing.
	 */
	resetSettings(): void {
		this.tags = [];
		this.categories = [];
		this.tagNotes = [];
		this.taskSettings = emptyPayload().taskSettings;
		for (const r of this.records) {
			r.tags = [];
			r.matchedKeywords = [];
			delete r.tagsAdded;
			delete r.tagsRemoved;
		}
		for (const t of this.tasks) t.tags = [];
	}

	private payload(): Payload {
		return {
			records: this.records,
			tags: this.tags,
			categories: this.categories,
			tasks: this.tasks,
			taskSettings: this.taskSettings,
			tagNotes: this.tagNotes,
		};
	}

	private applyPayload(p: Payload): void {
		this.records = p.records;
		this.tags = p.tags;
		this.categories = p.categories;
		this.tasks = p.tasks;
		this.taskSettings = p.taskSettings;
		this.tagNotes = p.tagNotes;
	}
}

// ── Building and sorting records ─────────────────────────────────────────

export function fingerprintOf(parsed: ParsedEmail): string {
	const basis = parsed.messageId ?? `${parsed.fromAddress}|${parsed.subject}|${parsed.date?.toISOString() ?? ""}`;
	return createHash("sha256").update(basis).digest("hex").slice(0, 32);
}

const fieldCache = new WeakMap<ParsedEmail, FieldPair[]>();

/** Everything filters can look at in an email being imported: recipients and the body's label/value pairs too. */
export function parsedInput(parsed: ParsedEmail): MatchInput {
	let fields = fieldCache.get(parsed);
	if (!fields) {
		fields = extractFields(parsed.body, parsed.html);
		fieldCache.set(parsed, fields);
	}
	return {
		subject: parsed.subject,
		body: parsed.body,
		fromAddress: parsed.fromAddress,
		fromName: parsed.fromName,
		to: [...(parsed.to ?? []), ...(parsed.cc ?? [])].join("\n"),
		fields,
	};
}

const fullInput = parsedInput;

/**
 * Reduce a parsed email to the reference record that is actually stored. Task filters are
 * checked against the full email here; only which tasks matched is kept.
 */
export function buildRecord(
	parsed: ParsedEmail,
	result: Classification,
	settings: TrackerSettings,
	taskSettings: TaskSettings,
	tasks: Task[] = [],
	now: Date = new Date(),
): EmailRecord {
	const fieldHits = detectFieldHits(parsedInput(parsed).fields ?? [], allFieldKeys(tasks));
	return {
		id: randomUUID(),
		fingerprint: fingerprintOf(parsed),
		messageId: parsed.messageId,
		subject: settings.storeSubject ? parsed.subject : null,
		from: parsed.fromAddress,
		fromDomain: domainOf(parsed.fromAddress),
		date: (parsed.date ?? now).toISOString(),
		importedAt: now.toISOString(),
		source: parsed.source,
		tags: [...result.tags],
		matchedKeywords: result.matchedKeywords,
		keywords: extractKeywords(parsed.subject, parsed.body, settings.keywordCount),
		statusPhrases: detectPhrases(parsed.subject, parsed.body, allPhrases(taskSettings, tasks)),
		taskIds: extractTaskIds(parsed.subject, parsed.body, idLabelsFor(taskSettings, tasks)),
		threadKey: threadKeyOf(parsed.subject),
		taskHits: hitsFor(tasks, { ...fullInput(parsed), tags: result.tags }),
		...(fieldHits.length ? { fieldHits } : {}),
	};
}

/**
 * An email imported again: pick up task IDs, status phrases and task matches from its body
 * that weren't being looked for last time. Tags are left alone. Returns true if anything changed.
 */
export function refreshRecord(record: EmailRecord, parsed: ParsedEmail, taskSettings: TaskSettings, tasks: Task[] = []): boolean {
	const ids = mergeIds(record.taskIds, extractTaskIds(parsed.subject, parsed.body, idLabelsFor(taskSettings, tasks)));
	const found = detectPhrases(parsed.subject, parsed.body, allPhrases(taskSettings, tasks));
	const hits = hitsFor(tasks, { ...fullInput(parsed), tags: record.tags });
	const hitsChanged = hits.length !== record.taskHits.length || hits.some((h) => !record.taskHits.includes(h));
	record.taskHits = hits;
	const phrases = [...new Set([...record.statusPhrases, ...found])].slice(0, 20);
	const before = record.fieldHits ?? [];
	const fieldHits = [...new Set([...before, ...detectFieldHits(parsedInput(parsed).fields ?? [], allFieldKeys(tasks))])].slice(0, 20);
	const thread = record.threadKey || threadKeyOf(parsed.subject);
	const changed =
		hitsChanged || ids.length !== record.taskIds.length || phrases.length !== record.statusPhrases.length || fieldHits.length !== before.length || thread !== record.threadKey;
	record.taskIds = ids;
	record.statusPhrases = phrases;
	if (fieldHits.length) record.fieldHits = fieldHits;
	record.threadKey = thread;
	return changed;
}

/**
 * Re-run filters over stored records (subject, sender and saved keywords only). Tags put on or
 * taken off by hand stay that way; the rest follow the filters. Task IDs are looked for again in the stored
 * subject and added to the ones found at import. Returns how many records' tags changed.
 */
export function reclassify(
	records: EmailRecord[],
	tags: Tag[],
	idLabels: IdLabel[] = [],
	include: (r: EmailRecord) => boolean = () => true,
): number {
	let moved = 0;
	const labels = cleanLabels(idLabels);
	for (const r of records) {
		if (!include(r)) continue;
		if (labels.length && r.subject) r.taskIds = mergeIds(r.taskIds, extractTaskIds(r.subject, "", labels));
		const result = classify(tags, inputFromRecord(r), filterTagsOf(r));
		const next = withHandTags(r, result.tags);
		if (!sameTags(next, r.tags)) {
			r.tags = next;
			r.matchedKeywords = result.matchedKeywords;
			moved++;
		}
	}
	return moved;
}

/** Remove a tag everywhere: from emails, tasks, categories and other tags' "only when also tagged". */
export function deleteTag(
	tags: Tag[],
	categories: Category[],
	records: EmailRecord[],
	id: string,
	tasks: Task[] = [],
): { tags: Tag[]; categories: Category[] } {
	for (const r of records) {
		r.tags = r.tags.filter((t) => t !== id);
		if (r.tagsAdded) r.tagsAdded = r.tagsAdded.filter((t) => t !== id);
		if (r.tagsRemoved) r.tagsRemoved = r.tagsRemoved.filter((t) => t !== id);
	}
	for (const t of tasks) {
		t.tags = t.tags.filter((x) => x !== id);
		if (t.rule.tagIds?.includes(id)) t.rule = { ...t.rule, tagIds: t.rule.tagIds.filter((x) => x !== id) };
	}
	return {
		tags: tags.filter((t) => t.id !== id).map((t) => (t.requires.includes(id) ? { ...t, requires: t.requires.filter((r) => r !== id) } : t)),
		categories: categories.map((c) => (c.tagIds.includes(id) ? { ...c, tagIds: c.tagIds.filter((t) => t !== id) } : c)),
	};
}
