import { Notice, Plugin, TFile, normalizePath } from "obsidian";
import { DEFAULT_SETTINGS, emptyRule, type Category, type EmailRecord, type Tag, type Task, type TaskSettings, type TaskStatus, type TrackerSettings } from "./types";
import { isObject, normalizeSettings } from "./store/validate";
import { isEncryptedEnvelope } from "./store/crypto";
import { isEmailFileName, parseEmail, type ParsedEmail } from "./ingest/parse";
import { changeHandTag, classify, withHandTags } from "./classify/engine";
import { RecordStore, buildRecord, deleteTag, fingerprintOf, reclassify, parsedInput, refreshRecord, type Persistence } from "./store/records";
import { toCsv } from "./store/csv";
import { fillNoteTemplate } from "./store/noteTemplate";
import { localIsoDate } from "./store/stats";
import { addMilestone, addStatusPhrase, idLabelsFor, newIdTasks, newTask, recheckTaskHits, taskTracking, type SelectionKind } from "./classify/tasks";
import { idTitle, spawnTemplateTasks } from "./classify/templates";
import { extractTaskIds, mergeIds, type IdLabel } from "./classify/taskIds";
import { DashboardView, VIEW_TYPE } from "./ui/DashboardView";
import { TrackerSettingTab } from "./ui/SettingsTab";
import { ConfirmModal } from "./ui/ConfirmModal";
import { PassphraseModal } from "./ui/PassphraseModal";
import { ImportPreviewModal } from "./ui/ImportPreviewModal";

const MAX_EMAIL_BYTES = 50 * 1024 * 1024;
const EMAIL_MIME_TYPES = new Set(["message/rfc822", "application/vnd.ms-outlook"]);

export interface ImportItem {
	name: string;
	/** Size in bytes when known up front, so oversized files are rejected without reading them. */
	size?: number;
	read(): Promise<ArrayBuffer>;
}

type ImportOutcome = "added" | "refreshed" | "duplicate" | "failed";

/** An email from the latest import, with its body still in memory (never saved) for the preview. */
export interface ImportedEmail {
	parsed: ParsedEmail;
	record: EmailRecord;
}

/** Where a note is linked: one task, or a tag (every task with it). `label` is what goes in the note's frontmatter. */
export type NoteTarget = { kind: "task"; taskId: string; label: string } | { kind: "tag"; tagId: string; label: string };

const FM_TASKS = "email-tracker-tasks";
const FM_TAGS = "email-tracker-tags";

const DEFAULT_NOTE_TEMPLATE = `# {{title}}

Task: {{task}}
Tags: {{tags}}
Created: {{date}}

## Notes
`;

export default class EmailTrackerPlugin extends Plugin {
	settings!: TrackerSettings;
	store!: RecordStore;
	private lastActivity = Date.now();
	private unlockPrompt: Promise<boolean> | null = null;
	private watchedWindows = new WeakSet<Window>();
	/** Notes renamed while the tracker was locked, applied once it unlocks. */
	private pendingRenames: [string, string][] = [];

	get tags(): Tag[] {
		return this.store.tags;
	}

	/** Groups of tags. */
	get categories(): Category[] {
		return this.store.categories;
	}

	async onload(): Promise<void> {
		const legacyCategories = await this.loadSettings();
		this.store = new RecordStore(this.recordsFile());
		await this.store.load(legacyCategories);
		this.reportStoreProblem();
		await this.checkEncryptionExpected();
		if (legacyCategories.length && !this.store.locked) {
			// Categories moved from data.json into records.json in v2. Write the new
			// file first, then drop them from data.json.
			await this.store.save();
			await this.saveSettings();
		}

		this.registerView(VIEW_TYPE, (leaf) => new DashboardView(leaf, this));
		this.addRibbonIcon("mail", "Open email tracker", () => void this.activateView());
		this.addSettingTab(new TrackerSettingTab(this.app, this));

		this.addCommand({ id: "open-dashboard", name: "Open dashboard", callback: () => void this.activateView() });
		this.addCommand({ id: "import-files", name: "Import email files…", callback: () => this.pickFiles() });
		this.addCommand({ id: "rerun-filters", name: "Re-run filters", callback: () => void this.rerunFilters() });
		this.addCommand({ id: "export-csv", name: "Export records to CSV", callback: () => void this.exportCsv() });
		this.addCommand({ id: "purge", name: "Reset everything", callback: () => void this.confirmResetEverything() });
		this.addCommand({
			id: "lock",
			name: "Lock now",
			checkCallback: (checking) => {
				if (!this.store.encrypted || this.store.locked) return false;
				if (!checking) void this.lock();
				return true;
			},
		});
		this.addCommand({
			id: "unlock",
			name: "Unlock",
			checkCallback: (checking) => {
				if (!this.store.locked) return false;
				if (!checking) void this.ensureUnlocked();
				return true;
			},
		});

		// Email drops and activity (for auto-lock) are watched in every window, pop-outs included.
		this.watchWindow(window);
		this.registerEvent(this.app.workspace.on("window-open", (_w, win) => this.watchWindow(win)));
		this.registerInterval(window.setInterval(() => void this.checkIdle(), 30_000));

		// Linked notes follow renames and moves.
		this.registerEvent(this.app.vault.on("rename", (file, oldPath) => void this.onVaultRename(file.path, oldPath)));
		const unsubscribe = this.store.onChange((reason) => {
			if (reason === "lock" && !this.store.locked && this.pendingRenames.length) void this.applyPendingRenames();
		});
		this.register(unsubscribe);

		this.app.workspace.onLayoutReady(() => {
			// Pop-outs restored with the layout opened before this plugin was listening.
			this.app.workspace.iterateAllLeaves((leaf) => this.watchWindow(leaf.view.containerEl.win));
		});
	}

	private watchWindow(win: Window): void {
		if (this.watchedWindows.has(win)) return;
		this.watchedWindows.add(win);
		// Capture email files dropped anywhere in Obsidian, before the editor or file
		// explorer can copy them into the vault as attachments.
		this.registerDomEvent(win, "drop", (evt) => this.onWindowDrop(evt), { capture: true });
		const touch = () => (this.lastActivity = Date.now());
		this.registerDomEvent(win, "keydown", touch, { capture: true });
		this.registerDomEvent(win, "pointerdown", touch, { capture: true });
	}

	/** Tell the user if records.json couldn't be fully read or was converted, and where the original was kept. */
	private reportStoreProblem(): void {
		const m = this.store.migration;
		if (m) {
			this.store.migration = null;
			const parts: string[] = [];
			if (m.tree) parts.push("Your categories are now tags, grouped into categories.");
			if (m.tasks !== null) {
				parts.push(
					`Tasks are now kept per task instead of per tag: ${m.tasks} task${m.tasks === 1 ? "" : "s"} kept. ` +
						"Task ID labels and status phrases are in Settings → Tasks.",
				);
			}
			if (m.filters !== null) {
				parts.push(
					`Each task now has its own filter: ${m.filters} task${m.filters === 1 ? "" : "s"} now look for their IDs. ` +
						"Open a task and choose Edit task to see or change how it finds emails.",
				);
			}
			if (m.emptyTaskTags.length) {
				parts.push(`These tags have no filter of their own, so re-running filters would empty them: ${m.emptyTaskTags.join(", ")}. Edit them to add one.`);
			}
			if (m.backupPath) parts.push(`A copy of the old file was kept as ${m.backupPath}.`);
			new Notice(`Email Task Tracker: ${parts.join(" ")}`, 0);
		}
		const p = this.store.problem;
		if (!p) return;
		this.store.problem = null;
		const what =
			p.kind === "unreadable"
				? "The records file couldn't be read, so the tracker started empty."
				: `${p.count} damaged tag${p.count === 1 ? ", category or record was" : "s, categories or records were"} skipped.`;
		const kept = p.backupPath ? ` The original file was kept as ${p.backupPath}.` : "";
		new Notice(`Email Task Tracker: ${what}${kept}`, 0);
	}

	/**
	 * Encryption was on, but records.json is now plain or missing: it may have been replaced
	 * by a sync conflict or an old backup. Warn rather than silently saving plain text.
	 */
	private async checkEncryptionExpected(): Promise<void> {
		if (this.store.encrypted) {
			if (!this.settings.encryptionExpected) {
				// Encrypted before this setting existed: start tracking it.
				this.settings.encryptionExpected = true;
				await this.saveData(this.settings);
			}
			return;
		}
		if (!this.settings.encryptionExpected) return;
		new Notice(
			"Email Task Tracker: encryption was on, but records.json is now unencrypted or missing. If you didn't turn encryption off, " +
				"the file may have been replaced (e.g. by a sync conflict). New data is saved unencrypted until you check Settings → Encryption.",
			0,
		);
	}

	pluginDir(): string {
		return this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
	}

	/** records.json, written via a temp file so a crash mid-write can't corrupt it. */
	private recordsFile(): Persistence {
		const adapter = this.app.vault.adapter;
		const path = normalizePath(`${this.pluginDir()}/records.json`);
		const tmp = `${path}.tmp`;
		return {
			load: async () => {
				if (await adapter.exists(path)) return adapter.read(path);
				if (await adapter.exists(tmp)) return adapter.read(tmp);
				return null;
			},
			save: async (data) => {
				await adapter.write(tmp, data);
				if (await adapter.exists(path)) await adapter.remove(path);
				await adapter.rename(tmp, path);
			},
			backup: async () => {
				const source = (await adapter.exists(path)) ? path : (await adapter.exists(tmp)) ? tmp : null;
				if (!source) return null;
				const copy = normalizePath(`${this.pluginDir()}/records.backup-${Date.now()}.json`);
				await adapter.copy(source, copy);
				return copy;
			},
			clearPlainCopies: async () => {
				const { files } = await adapter.list(normalizePath(this.pluginDir()));
				let removed = 0;
				for (const file of files) {
					if (!/(^|\/)records\.backup-\d+\.json$/.test(file)) continue;
					let parsed: unknown = null;
					try {
						parsed = JSON.parse(await adapter.read(file));
					} catch {
						// Damaged or unreadable: it may still hold plain text, so it goes too.
					}
					if (isEncryptedEnvelope(parsed)) continue;
					await adapter.remove(file);
					removed++;
				}
				return removed;
			},
		};
	}

	/** Returns v1 categories found in data.json, if any, for migration. */
	async loadSettings(): Promise<unknown[]> {
		const raw: unknown = await this.loadData();
		this.settings = normalizeSettings(raw);
		if (isObject(raw) && typeof raw.dropFolder === "string" && raw.dropFolder.trim()) {
			// 0.4.0 removed the drop folder. Say so once, then forget the old path.
			new Notice(
				"Email Task Tracker: the drop folder was removed in 0.4.0, so the plugin no longer reads files outside the vault. " +
					"Drag emails into Obsidian or use the \"Import email files\" command instead. Files in that folder were not touched.",
				0,
			);
			// Legacy v1 categories still in data.json are saved by the migration in onload instead.
			if (!Array.isArray(raw.categories) || !raw.categories.length) await this.saveData(this.settings);
		}
		const categories = isObject(raw) ? raw.categories : undefined;
		return Array.isArray(categories) ? (categories as unknown[]) : [];
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
		this.store.notify("settings");
	}

	async activateView(): Promise<void> {
		const { workspace } = this.app;
		let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
		if (!leaf) {
			leaf = workspace.getLeaf("tab");
			await leaf.setViewState({ type: VIEW_TYPE, active: true });
		}
		await workspace.revealLeaf(leaf);
	}

	openSettings(): void {
		// The settings API isn't in the public typings, but is stable and widely used.
		const setting = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
		setting?.open();
		setting?.openTabById(this.manifest.id);
	}

	// ── Lock ────────────────────────────────────────────────────────────────

	/** Prompt for the passphrase if needed. Resolves false if the user cancels. */
	ensureUnlocked(): Promise<boolean> {
		if (!this.store.locked) return Promise.resolve(true);
		if (this.unlockPrompt) return this.unlockPrompt;
		this.unlockPrompt = new Promise<boolean>((resolve) => {
			const unlocked = () => {
				this.lastActivity = Date.now();
				this.reportStoreProblem();
				resolve(true);
			};
			const withRecoveryKey = () =>
				new PassphraseModal(
					this.app,
					"recovery",
					async (key) => {
						await this.store.unlockWithRecoveryKey(key);
						unlocked();
						this.promptNewPassphrase();
					},
					() => resolve(false),
				).open();
			new PassphraseModal(
				this.app,
				"unlock",
				async (pass) => {
					await this.store.unlock(pass);
					unlocked();
					if (this.store.upgradedWithoutRecovery) {
						new Notice("Your encrypted tracker was upgraded. Create a recovery key in the encryption settings so a forgotten passphrase isn't fatal.", 12000);
					}
				},
				() => resolve(false),
				{ onUseRecoveryKey: this.store.hasRecoveryKey ? withRecoveryKey : undefined },
			).open();
		}).finally(() => (this.unlockPrompt = null));
		return this.unlockPrompt;
	}

	/** After unlocking with the recovery key, set a new passphrase (the old one is unknown). */
	private promptNewPassphrase(): void {
		new PassphraseModal(
			this.app,
			"set",
			async (pass) => {
				await this.store.changePassphrase(pass);
				new Notice("New passphrase saved. Your recovery key still works.");
			},
			() => new Notice("Passphrase unchanged. You can set a new one in the encryption settings."),
			{ submitLabel: "Save new passphrase", intro: "You unlocked with your recovery key. Choose a new passphrase for next time." },
		).open();
	}

	/** Only reports "locked" once the data is really encrypted on disk and gone from memory. */
	async lock(): Promise<boolean> {
		try {
			if (await this.store.lock()) {
				new Notice("Email tracker locked.");
				return true;
			}
			new Notice("Couldn't lock the email tracker: encryption isn't set up. Check the encryption settings.");
		} catch {
			new Notice("Couldn't lock the email tracker: saving the encrypted file failed. It is still unlocked.");
		}
		return false;
	}

	private async checkIdle(): Promise<void> {
		const mins = this.settings.autoLockMinutes;
		if (!mins || !this.store.encrypted || this.store.locked) return;
		if (Date.now() - this.lastActivity < mins * 60_000) return;
		// On failure, wait a full period before trying (and notifying) again.
		if (!(await this.lock())) this.lastActivity = Date.now();
	}

	// ── Import ──────────────────────────────────────────────────────────────

	private onWindowDrop(evt: DragEvent): void {
		const dt = evt.dataTransfer;
		if (!dt) return;
		const files = Array.from(dt.files);
		if (this.settings.dropDiagnostics) {
			const summary = files.map((f) => `${f.name} (${f.type || "no type"}, ${f.size} bytes)`).join("\n");
			new Notice(`Drop received\nTypes: ${Array.from(dt.types).join(", ") || "none"}\nFiles: ${summary || "none"}`, 15000);
		}
		const emails = files.filter((f) => isEmailFileName(f.name) || EMAIL_MIME_TYPES.has(f.type));
		if (!emails.length) return;
		evt.preventDefault();
		evt.stopImmediatePropagation();
		if (emails.length < files.length) new Notice("Only the email files were imported. Drop other files separately.");
		// On the dashboard, the half dropped on decides whether the emails are shown afterwards.
		const mode = this.dropModeAt(evt);
		const preview = mode ? mode === "preview" : this.settings.previewOnImport;
		void this.importItems(
			emails.map((f) => ({ name: f.name, size: f.size, read: () => f.arrayBuffer() })),
			preview,
		);
	}

	private dropModeAt(evt: DragEvent): "preview" | "plain" | null {
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
			const view = leaf.view;
			if (!(view instanceof DashboardView)) continue;
			const mode = view.dropModeAt(evt);
			if (mode) return mode;
		}
		return null;
	}

	pickFiles(): void {
		const input = createEl("input", { type: "file" });
		input.multiple = true;
		input.accept = ".eml,.msg";
		input.addEventListener("change", () => {
			const files = Array.from(input.files ?? []);
			void this.importItems(files.map((f) => ({ name: f.name, size: f.size, read: () => f.arrayBuffer() })));
		});
		input.click();
	}

	/** `preview`: show the imported emails afterwards (defaults to the setting). */
	async importItems(items: ImportItem[], preview = this.settings.previewOnImport): Promise<ImportOutcome[]> {
		if (!(await this.ensureUnlocked())) {
			new Notice("Import cancelled: the tracker is locked.");
			return items.map(() => "failed");
		}
		const outcomes: ImportOutcome[] = [];
		const perTag = new Map<string, number>();
		const touched: EmailRecord[] = [];
		const imported: ImportedEmail[] = [];
		for (const item of items) outcomes.push(await this.importOne(item, perTag, touched, imported));
		// Per-ID tasks start an ID for each new one in the emails they take; other new IDs start their own task.
		const fromTemplates = this.applyTemplates(touched);
		const started = newIdTasks(this.store.tasks, touched, this.store.taskSettings);
		this.store.tasks.push(...started);
		recheckTaskHits(touched, started);

		const added = outcomes.filter((o) => o === "added").length;
		const refreshed = outcomes.filter((o) => o === "refreshed").length;
		const dup = outcomes.filter((o) => o === "duplicate").length;
		const failed = outcomes.filter((o) => o === "failed").length;
		if (added || refreshed) await this.store.save();
		const lines = [`Imported ${added} email${added === 1 ? "" : "s"}`];
		for (const [label, n] of perTag) lines.push(`  ${label}: ${n}`);
		lines.push(...fromTemplates);
		if (started.length) lines.push(`Started ${started.length} task${started.length === 1 ? "" : "s"}: ${started.map((t) => t.title).join(", ")}`);
		if (refreshed) lines.push(`Updated ${refreshed} already tracked (new task IDs or status phrases found)`);
		if (dup) lines.push(`Skipped ${dup} already tracked`);
		if (failed) lines.push(`Could not read ${failed} file${failed === 1 ? "" : "s"}`);
		new Notice(lines.join("\n"), 8000);
		if (preview && imported.length) new ImportPreviewModal(this, imported).open();
		return outcomes;
	}

	private async importOne(item: ImportItem, perTag: Map<string, number>, touched: EmailRecord[], imported: ImportedEmail[]): Promise<ImportOutcome> {
		try {
			if (item.size !== undefined && (item.size === 0 || item.size > MAX_EMAIL_BYTES)) return "failed";
			const data = await item.read();
			if (data.byteLength === 0 || data.byteLength > MAX_EMAIL_BYTES) return "failed";
			const parsed = await parseEmail(data);
			const fingerprint = fingerprintOf(parsed);
			const existing = this.store.records.find((r) => r.fingerprint === fingerprint);
			// Already tracked: the body is available again, so pick up IDs and phrases added since.
			if (existing) {
				imported.push({ parsed, record: existing });
				if (!refreshRecord(existing, parsed, this.store.taskSettings, this.store.tasks)) return "duplicate";
				touched.push(existing);
				return "refreshed";
			}
			// The whole email: recipients and the body's label/value pairs too, for tag conditions.
			const result = classify(this.tags, parsedInput(parsed));
			const record = buildRecord(parsed, result, this.settings, this.store.taskSettings, this.store.tasks);
			this.store.records.push(record);
			touched.push(record);
			imported.push({ parsed, record });
			const labels = result.tags.length ? result.tags.map((id) => this.tags.find((t) => t.id === id)?.name ?? "?") : ["Untagged"];
			for (const label of labels) perTag.set(label, (perTag.get(label) ?? 0) + 1);
			return "added";
		} catch (err) {
			// Log the error type only; messages from parsers can quote email content.
			console.error("Email Task Tracker: could not parse a file", (err as Error)?.name ?? "Error");
			return "failed";
		}
	}

	// ── Tags and categories ─────────────────────────────────────────────────

	/** Replace the tag list (and optionally the categories) in one step, then re-run filters once. */
	async saveTags(tags: Tag[], categories?: Category[]): Promise<number> {
		this.store.tags = tags;
		if (categories) this.store.categories = categories;
		const moved = reclassify(this.store.records, tags, this.idLabels());
		await this.store.save();
		return moved;
	}

	/** Categories only group tags, so nothing needs re-running. */
	async saveCategories(categories: Category[]): Promise<void> {
		this.store.categories = categories;
		await this.store.save();
	}

	async deleteTag(id: string): Promise<void> {
		this.store.tagNotes = this.store.tagNotes.filter((n) => n.tagId !== id);
		const next = deleteTag(this.store.tags, this.store.categories, this.store.records, id, this.store.tasks);
		this.store.tags = next.tags;
		this.store.categories = next.categories;
		reclassify(this.store.records, this.store.tags, this.idLabels());
		await this.store.save();
	}

	/** The id of the tag with this name (any case), creating one with no filter if there's none. */
	async findOrCreateTag(name: string): Promise<string> {
		const clean = name.trim();
		const found = this.tags.find((t) => t.name.toLowerCase() === clean.toLowerCase());
		if (found) return found.id;
		const tag: Tag = {
			id: crypto.randomUUID(),
			name: clean,
			rule: emptyRule(),
			requires: [],
		};
		this.store.tags = [...this.tags, tag];
		await this.store.save();
		return tag.id;
	}

	/** The tags in it stay. */
	async deleteCategory(id: string): Promise<void> {
		await this.saveCategories(this.store.categories.filter((c) => c.id !== id));
	}

	async setTagInCategory(tagId: string, categoryId: string, member: boolean): Promise<void> {
		await this.saveCategories(
			this.store.categories.map((c) => {
				if (c.id !== categoryId || c.tagIds.includes(tagId) === member) return c;
				return { ...c, tagIds: member ? [...c.tagIds, tagId] : c.tagIds.filter((t) => t !== tagId) };
			}),
		);
	}

	/**
	 * Give an email exactly these tags by hand: a tag its filters don't give is put on by hand, and
	 * one they give that isn't here is taken off by hand. Its other tags keep following the filters.
	 * Pass null to drop every change by hand and let the filters decide again.
	 */
	async setRecordTags(record: EmailRecord, tagIds: string[] | null): Promise<void> {
		if (tagIds === null) {
			delete record.tagsAdded;
			delete record.tagsRemoved;
			reclassify([record], this.tags, this.idLabels());
		} else {
			const want = new Set(tagIds);
			for (const t of this.tags) if (want.has(t.id) !== record.tags.includes(t.id)) changeHandTag(record, t.id, want.has(t.id));
		}
		this.afterHandTags(record);
		await this.store.save();
	}

	/** Put one tag on an email by hand, or take it off. */
	async setHandTag(record: EmailRecord, tagId: string, on: boolean): Promise<void> {
		changeHandTag(record, tagId, on);
		this.afterHandTags(record);
		await this.store.save();
	}

	/** A task that follows a tag, or one per ID, may take the email now (or let it go). */
	private afterHandTags(record: EmailRecord): void {
		const lines = this.applyTemplates([record]);
		if (lines.length) new Notice(lines.join("\n"), 8000);
	}

	// ── Tasks ───────────────────────────────────────────────────────────────

	private async changeTask(id: string, change: (task: Task) => void): Promise<void> {
		const task = this.store.tasks.find((t) => t.id === id);
		if (!task) return;
		change(task);
		await this.store.save();
	}

	/** Set a task's status by hand, or pass null to go back to automatic. */
	setTaskOverride(id: string, status: TaskStatus | null): Promise<void> {
		return this.changeTask(id, (t) => (t.override = status ? { status, at: new Date().toISOString() } : undefined));
	}

	setTaskDue(id: string, due: string | undefined): Promise<void> {
		return this.changeTask(id, (t) => (t.due = due));
	}

	/**
	 * Create or update a task. Its filter is checked again against stored emails, so emails
	 * that match now join and ones that no longer match leave (unless added by hand).
	 */
	async saveTask(task: Task): Promise<string[]> {
		const known = new Set(this.tags.map((t) => t.id));
		const clean: Task = { ...task, title: task.title.trim().slice(0, 200), tags: [...new Set(task.tags)].filter((x) => known.has(x)) };
		if (clean.template) {
			// A template has no emails of its own.
			clean.include = [];
			clean.exclude = [];
			delete clean.parentId;
			delete clean.override;
			delete clean.due;
		}
		const i = this.store.tasks.findIndex((t) => t.id === task.id);
		if (i >= 0) this.store.tasks[i] = clean;
		else this.store.tasks.push(clean);
		if (!clean.template) {
			// Turned from a template back into a task: its tasks stand on their own.
			for (const t of this.store.tasks) if (t.parentId === clean.id) delete t.parentId;
		}
		recheckTaskHits(this.store.records, [clean]);
		let lines: string[] = [];
		if (clean.template) {
			this.rescanIdLabels();
			lines = this.applyTemplates(this.store.records, [clean]);
		}
		await this.store.save();
		return lines;
	}

	/** Every ID label in use: the task settings' and the templates'. */
	idLabels(): IdLabel[] {
		return idLabelsFor(this.store.taskSettings, this.store.tasks);
	}

	/** Look for task IDs again in stored subjects (bodies are gone), e.g. after a label was added. */
	private rescanIdLabels(): void {
		const labels = this.idLabels();
		if (!labels.length) return;
		for (const r of this.store.records) if (r.subject) r.taskIds = mergeIds(r.taskIds, extractTaskIds(r.subject, "", labels));
	}

	/**
	 * Let per-ID tasks start their new IDs in these emails, and take in older tasks that track
	 * one of their IDs. Returns a line per task for the notice: "ExampleDesk: started 10482".
	 */
	private applyTemplates(records: EmailRecord[], only?: Task[]): string[] {
		const { created, adopted } = spawnTemplateTasks(this.store.tasks, records, this.store.taskSettings, new Date(), only);
		for (const { task, parent } of adopted) task.parentId = parent.id;
		this.store.tasks.push(...created);
		recheckTaskHits(this.store.records, created);
		const lines: string[] = [];
		for (const tpl of this.store.tasks.filter((t) => t.template)) {
			const mine = created.filter((t) => t.parentId === tpl.id);
			const took = adopted.filter((a) => a.parent === tpl);
			const parts: string[] = [];
			if (mine.length) parts.push(`started ${mine.map((t) => idTitle(t, tpl)).join(", ")}`);
			if (took.length) parts.push(`took in ${took.map((a) => `“${a.task.title}”`).join(", ")}`);
			if (parts.length) lines.push(`${tpl.title}: ${parts.join("; ")}`);
		}
		return lines;
	}

	/** Put an email on a task by hand. */
	async addRecordToTask(record: EmailRecord, taskId: string): Promise<void> {
		const task = this.store.tasks.find((t) => t.id === taskId);
		if (!task) return;
		if (!task.include.includes(record.id)) task.include.push(record.id);
		task.exclude = task.exclude.filter((x) => x !== record.id);
		await this.store.save();
	}

	/** Take an email off a task; it won't rejoin on its own. */
	async removeRecordFromTask(record: EmailRecord, taskId: string): Promise<void> {
		const task = this.store.tasks.find((t) => t.id === taskId);
		if (!task) return;
		task.include = task.include.filter((x) => x !== record.id);
		if (!task.exclude.includes(record.id)) task.exclude.push(record.id);
		await this.store.save();
	}

	// ── Tracking from an email's text (import preview) ─────────────────────

	/**
	 * Check the emails whose bodies are still in memory again, so a tag filter, task filter or
	 * phrase just picked from one of them is found in their bodies, not only in what was stored.
	 * Tags put on or taken off by hand stay that way.
	 */
	rescanImported(emails: ImportedEmail[]): void {
		for (const { record, parsed } of emails) {
			if (!this.store.records.includes(record)) continue;
			const result = classify(this.tags, parsedInput(parsed));
			record.tags = withHandTags(record, result.tags);
			record.matchedKeywords = result.matchedKeywords;
			refreshRecord(record, parsed, this.store.taskSettings, this.store.tasks);
		}
	}

	/** After a tag was saved from the import window: tag its emails from their full text. */
	async retagImported(emails: ImportedEmail[], quiet = false): Promise<string[]> {
		this.rescanImported(emails);
		// A template's filter may only now find these emails, from their bodies.
		const lines = this.applyTemplates(emails.map((e) => e.record).filter((r) => this.store.records.includes(r)));
		await this.store.save();
		if (lines.length && !quiet) new Notice(lines.join("\n"), 8000);
		return lines;
	}

	/** Add a term to a task's "mentions any of" list, so emails mentioning it join too. False if it was already there. */
	async addToTaskFilter(taskId: string, value: string, emails: ImportedEmail[]): Promise<boolean | null> {
		if (!(await this.ensureUnlocked())) return null;
		const task = this.store.tasks.find((t) => t.id === taskId);
		if (!task) return null;
		if (task.rule.anyOf.some((v) => v.toLowerCase() === value.toLowerCase())) return false;
		task.rule = { ...task.rule, anyOf: [...task.rule.anyOf, value] };
		recheckTaskHits(this.store.records, [task]);
		this.rescanImported(emails);
		await this.store.save();
		return true;
	}

	/**
	 * Start a task that tracks emails mentioning `term` (or, for an address or domain, emails from
	 * it), holding `email`. If a task already finds the term, that one is returned.
	 */
	async trackText(term: string, email: ImportedEmail, emails: ImportedEmail[], kind: SelectionKind = "text"): Promise<{ task: Task; existed: boolean } | null> {
		if (!(await this.ensureUnlocked())) return null;
		const existing = kind === "text" ? taskTracking(this.store.tasks, term) : undefined;
		if (existing) return { task: existing, existed: true };
		const rule = { ...emptyRule() };
		if (kind === "address") rule.senders = [term.toLowerCase()];
		else if (kind === "domain") rule.domains = [term.toLowerCase().replace(/^@/, "")];
		else rule.anyOf = [term];
		const title = kind === "text" ? term : `Emails from ${kind === "domain" ? "@" + rule.domains[0] : rule.senders[0]}`;
		const task = newTask(title, new Date(), { rule, include: [email.record.id] });
		this.store.tasks.push(task);
		recheckTaskHits(this.store.records, [task]);
		this.rescanImported(emails);
		await this.store.save();
		return { task, existed: false };
	}

	/**
	 * Make a task move to `status` when an email says `phrase`, or tick a milestone at it.
	 * Returns the default phrases the task stopped using (see addStatusPhrase).
	 */
	async addTaskPhrase(taskId: string, kind: TaskStatus | "milestone", phrase: string, emails: ImportedEmail[]): Promise<string[] | null> {
		if (!(await this.ensureUnlocked())) return null;
		const task = this.store.tasks.find((t) => t.id === taskId);
		if (!task) return null;
		let dropped: string[] = [];
		if (kind === "milestone") addMilestone(task, phrase);
		else dropped = addStatusPhrase(task, this.store.taskSettings, kind, phrase);
		this.rescanImported(emails);
		await this.store.save();
		return dropped;
	}

	/**
	 * Stop tracking a task. Its emails stay. A template's tasks stand on their own afterwards, or
	 * go too with `withChildren`. A task stopped in a template isn't started again for its ID.
	 */
	async deleteTask(id: string, withChildren = false): Promise<void> {
		const task = this.store.tasks.find((t) => t.id === id);
		if (!task) return;
		const gone = new Set([id]);
		if (task.template) {
			for (const t of this.store.tasks) {
				if (t.parentId !== id) continue;
				if (withChildren) gone.add(t.id);
				else delete t.parentId;
			}
		}
		const parent = task.parentId ? this.store.tasks.find((t) => t.id === task.parentId) : undefined;
		if (parent?.template) parent.template.skipped = [...new Set([...parent.template.skipped, ...task.rule.anyOf])].slice(0, 500);
		this.store.tasks = this.store.tasks.filter((t) => !gone.has(t.id));
		for (const r of this.store.records) r.taskHits = r.taskHits.filter((h) => !gone.has(h));
		await this.store.save();
	}

	/**
	 * Save task settings. ID labels are looked for again in stored subjects, and IDs no task
	 * has yet start their own task.
	 */
	async saveTaskSettings(settings: TaskSettings): Promise<string[]> {
		this.store.taskSettings = settings;
		this.rescanIdLabels();
		// Templates that use the default labels may find new IDs.
		const fromTemplates = this.applyTemplates(this.store.records);
		const started = newIdTasks(this.store.tasks, this.store.records, settings);
		this.store.tasks.push(...started);
		recheckTaskHits(this.store.records, started);
		await this.store.save();
		if (started.length) fromTemplates.push(`Started ${started.length} task${started.length === 1 ? "" : "s"} from emails with a task ID.`);
		return fromTemplates;
	}

	// ── Notes ───────────────────────────────────────────────────────────────

	private notesListFor(target: NoteTarget): string[] | null {
		if (target.kind === "task") return this.store.tasks.find((t) => t.id === target.taskId)?.notes ?? null;
		let entry = this.store.tagNotes.find((n) => n.tagId === target.tagId);
		if (!entry) {
			entry = { tagId: target.tagId, notes: [] };
			this.store.tagNotes.push(entry);
		}
		return entry.notes;
	}

	async linkNote(target: NoteTarget, path: string): Promise<void> {
		if (!(await this.ensureUnlocked())) return;
		const list = this.notesListFor(target);
		if (!list) return;
		if (!list.includes(path)) list.push(path);
		await this.store.save();
		await this.updateFrontmatter(path, target, true);
	}

	async unlinkNote(target: NoteTarget, path: string): Promise<void> {
		if (!(await this.ensureUnlocked())) return;
		if (target.kind === "task") {
			const task = this.store.tasks.find((t) => t.id === target.taskId);
			if (task) task.notes = task.notes.filter((p) => p !== path);
		} else {
			const entry = this.store.tagNotes.find((n) => n.tagId === target.tagId);
			if (entry) entry.notes = entry.notes.filter((p) => p !== path);
			this.store.tagNotes = this.store.tagNotes.filter((n) => n.notes.length);
		}
		await this.store.save();
		await this.updateFrontmatter(path, target, false);
	}

	/** Show a linked note somewhere else: on a tag instead of one task, or the other way round. */
	async moveNote(path: string, from: NoteTarget, to: NoteTarget): Promise<void> {
		await this.unlinkNote(from, path);
		await this.linkNote(to, path);
	}

	/** Add or remove the task or tag in the note's frontmatter, if that setting is on. */
	private async updateFrontmatter(path: string, target: NoteTarget, add: boolean): Promise<void> {
		if (!this.settings.noteFrontmatter) return;
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) return;
		const key = target.kind === "task" ? FM_TASKS : FM_TAGS;
		try {
			await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
				const value = fm[key];
				const current = Array.isArray(value) ? value.map(String) : typeof value === "string" ? [value] : [];
				const next = add ? [...new Set([...current, target.label])] : current.filter((t) => t !== target.label);
				if (next.length) fm[key] = next;
				else delete fm[key];
			});
		} catch {
			new Notice("The note was linked, but its frontmatter couldn't be updated.");
		}
	}

	/** Create a note from the template, link it, and open it. */
	async createNote(target: NoteTarget, name: string, vars: { task: string; tags: string }): Promise<TFile | null> {
		if (!(await this.ensureUnlocked())) return null;
		const { vault } = this.app;
		const folder = this.settings.noteFolder.trim().replace(/^\/+|\/+$/g, "");
		if (folder && !vault.getAbstractFileByPath(normalizePath(folder))) await vault.createFolder(normalizePath(folder));
		// Characters that break file names or [[links]]: "#^[]|" are dropped, the rest become dashes.
		const base =
			name
				.replace(/[#^[\]|]/g, "")
				.replace(/[\\/:*?"<>]/g, "-")
				.replace(/\s+/g, " ")
				.trim() || "Note";
		const pathFor = (n: number) => normalizePath(`${folder ? folder + "/" : ""}${base}${n > 1 ? ` ${n}` : ""}.md`);
		let n = 1;
		while (vault.getAbstractFileByPath(pathFor(n))) n++;

		let template = DEFAULT_NOTE_TEMPLATE;
		const templateFile = this.settings.noteTemplate ? vault.getAbstractFileByPath(this.settings.noteTemplate) : null;
		if (templateFile instanceof TFile) template = await vault.read(templateFile);
		else if (this.settings.noteTemplate) new Notice("The note template wasn't found, so the default was used.");
		// Values are escaped: a task named after an email's subject can't add links, images or HTML.
		const body = fillNoteTemplate(template, { title: base, task: vars.task, tags: vars.tags, date: localIsoDate(new Date()) });

		const file = await vault.create(pathFor(n), body);
		await this.linkNote(target, file.path);
		await this.app.workspace.getLeaf("tab").openFile(file);
		return file;
	}

	private async onVaultRename(path: string, oldPath: string): Promise<void> {
		if (this.store.locked) {
			this.pendingRenames.push([oldPath, path]);
			return;
		}
		if (this.applyRename(oldPath, path)) await this.store.save();
	}

	private async applyPendingRenames(): Promise<void> {
		let changed = false;
		for (const [from, to] of this.pendingRenames.splice(0)) changed = this.applyRename(from, to) || changed;
		if (changed) await this.store.save();
	}

	/** Update linked note paths after a file or folder rename. Returns true if any changed. */
	private applyRename(oldPath: string, path: string): boolean {
		let changed = false;
		const move = (p: string) => {
			const next = p === oldPath ? path : p.startsWith(oldPath + "/") ? path + p.slice(oldPath.length) : p;
			if (next !== p) changed = true;
			return next;
		};
		for (const t of this.store.tasks) t.notes = t.notes.map(move);
		for (const n of this.store.tagNotes) n.notes = n.notes.map(move);
		return changed;
	}

	async rerunFilters(): Promise<void> {
		if (!(await this.ensureUnlocked())) return;
		const moved = reclassify(this.store.records, this.tags, this.idLabels());
		recheckTaskHits(this.store.records, this.store.tasks);
		await this.store.save();
		new Notice(`Re-tagged ${moved} email${moved === 1 ? "" : "s"}. Emails you tagged by hand were left alone.`);
	}

	// ── Data ────────────────────────────────────────────────────────────────

	async exportCsv(): Promise<void> {
		if (!(await this.ensureUnlocked())) return;
		const write = async () => {
			const csv = toCsv(this.store.records, this.tags, this.categories, this.store.tasks, this.store.taskSettings);
			const base = `Email tracker export ${localIsoDate(new Date())}`;
			let path = `${base}.csv`;
			for (let n = 2; await this.app.vault.adapter.exists(path); n++) path = `${base} (${n}).csv`;
			await this.app.vault.create(path, csv);
			new Notice(`Exported ${this.store.records.length} records to "${path}". This file is not encrypted: delete it when you no longer need it.`, 10000);
		};
		if (!this.store.encrypted) return write();
		new ConfirmModal(
			this.app,
			"Export without encryption?",
			"Your tracker is encrypted, but the CSV file will be plain text in the vault root. Delete it when you're done with it.",
			"Export",
			write,
			false,
		).open();
	}

	/** Start over: every email, task, tag, category and filter goes, and preferences go back to their defaults. */
	async confirmResetEverything(): Promise<void> {
		if (!(await this.ensureUnlocked())) return;
		const s = this.store;
		new ConfirmModal(
			this.app,
			"Reset everything?",
			`This permanently deletes all ${s.records.length} tracked emails, ${s.tasks.length} tasks, ${s.tags.length} tags and ` +
				`${s.categories.length} categories with their filters, unlinks notes from tags, and puts the task settings, chart presets and ` +
				"other preferences back to their defaults. Encryption and your passphrase are unchanged.",
			"Reset everything",
			async () => {
				// Encryption isn't a preference: it stays as it is, and so does the warning if it disappears.
				Object.assign(this.settings, structuredClone(DEFAULT_SETTINGS), { encryptionExpected: this.settings.encryptionExpected });
				await this.saveSettings();
				// Saved second, so its change event redraws everything with the new preferences too.
				s.purge();
				s.resetSettings();
				await s.save();
				new Notice("Everything was reset.");
			},
		).open();
	}
}
