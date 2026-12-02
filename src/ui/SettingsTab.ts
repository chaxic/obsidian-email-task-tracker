import { App, Notice, PluginSettingTab, type Setting, type SettingDefinition, type SettingDefinitionItem } from "obsidian";
import type EmailTrackerPlugin from "../main";
import { DEFAULT_STATUS_RULES, type Tag, type TaskSettings, type TrackerSettings } from "../types";
import { byName, categoriesOfTag, inCategory, tagsOfCategory } from "../classify/engine";
import { CategoryModal } from "./CategoryModal";
import { TagModal } from "./TagModal";
import { MIN_LENGTH, PassphraseModal } from "./PassphraseModal";
import { RecoveryKeyModal } from "./RecoveryKeyModal";
import { categoryDot, tagPill } from "./icons";
import { confirmDeleteCategory, confirmDeleteTag, openCategoryMenu, openTagMenu } from "./tagActions";

/** Settings bound directly to a control; everything else is rendered by hand. */
type ControlKey = keyof Pick<
	TrackerSettings,
	"storeSubject" | "keywordCount" | "gmailLinks" | "autoLockMinutes" | "dropDiagnostics" | "noteFrontmatter" | "previewOnImport"
>;

/**
 * Declarative settings (Obsidian 1.13+), so every setting shows up in Obsidian's settings search.
 * Definitions are rebuilt by `update()` whenever records, tags, categories or the lock state change.
 */
export class TrackerSettingTab extends PluginSettingTab {
	constructor(
		app: App,
		private plugin: EmailTrackerPlugin,
	) {
		super(app, plugin);
		plugin.register(
			plugin.store.onChange((reason) => {
				// Plain preference changes come through the bound controls, which refresh themselves.
				if (reason !== "settings") this.update();
			}),
		);
	}

	getControlValue(key: string): unknown {
		const value = this.plugin.settings[key as ControlKey];
		// The dropdown works in strings; the setting is a number of minutes.
		return key === "autoLockMinutes" ? String(value) : value;
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		const s = this.plugin.settings as unknown as Record<ControlKey, unknown>;
		s[key as ControlKey] = key === "autoLockMinutes" ? Number(value) : value;
		await this.plugin.saveSettings();
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		return [
			this.categoriesGroup(),
			this.tagsGroup(),
			this.tasksGroup(),
			{ type: "group", heading: "Notes", items: this.noteItems() },
			{ type: "group", heading: "Privacy and storage", items: this.privacyItems() },
			{ type: "group", heading: "Encryption", items: this.encryptionItems() },
			{ type: "group", heading: "Data", items: this.dataItems() },
		];
	}

	// ── Tags and categories ─────────────────────────────────────────────────

	private lockedGroup(heading: string): SettingDefinitionItem {
		return {
			type: "group",
			heading,
			items: [
				{
					name: `${heading} are encrypted`,
					desc: "Unlock to see and manage your tags, categories and filters.",
					render: (s) => {
						s.addButton((b) =>
							b
								.setButtonText("Unlock")
								.setCta()
								.onClick(() => void this.plugin.ensureUnlocked()),
						);
					},
				},
			],
		};
	}

	/** Undo what a row added: Obsidian reuses the row element across re-renders. */
	private withMenu(row: Setting, onMenu: (e: MouseEvent) => void): () => void {
		const el = row.settingEl;
		const handler = (e: MouseEvent) => {
			e.preventDefault();
			onMenu(e);
		};
		el.addEventListener("contextmenu", handler);
		return () => el.removeEventListener("contextmenu", handler);
	}

	private tagsGroup(): SettingDefinitionItem {
		const store = this.plugin.store;
		if (store.locked) return this.lockedGroup("Tags");
		const tags = byName(this.plugin.tags);
		const items: SettingDefinition[] = [];
		if (!tags.length) {
			items.push({
				name: "No tags yet",
				desc: "Emails stay Untagged until a tag's filter matches. Use + to add one.",
				searchable: false,
			});
		} else {
			items.push({
				name: "About tags",
				desc: "A tag's filter picks its emails; an email can have several. Right-click a row for more.",
				searchable: false,
			});
			for (const t of tags) items.push(this.tagRow(t, store.records.filter((r) => r.tags.includes(t.id)).length));
		}
		return {
			type: "group",
			heading: "Tags",
			cls: "ett-cat-tree",
			extraButtons: [
				(b) =>
					b
						.setIcon("plus")
						.setTooltip("Add tag")
						.onClick(() => new TagModal(this.plugin).open()),
			],
			items,
		};
	}

	private tagRow(t: Tag, emails: number): SettingDefinition {
		const rule = t.rule;
		const parts = [
			rule.anyOf.length && `any of ${rule.anyOf.length} keywords`,
			rule.allOf.length && `all of ${rule.allOf.length}`,
			rule.noneOf.length && `${rule.noneOf.length} excluded`,
			rule.senders.length && `${rule.senders.length} senders`,
			rule.domains.length && `${rule.domains.length} domains`,
		].filter(Boolean);
		const cats = categoriesOfTag(this.plugin.categories, t.id).map((c) => c.name);
		const needs = t.requires.map((id) => this.plugin.tags.find((x) => x.id === id)?.name).filter(Boolean);
		const extras = [cats.length && `in ${cats.join(", ")}`, needs.length && `only with ${needs.join(" or ")}`].filter(Boolean) as string[];
		return {
			name: t.name,
			desc: [`${emails} emails`, parts.join(", ") || "added by hand (no filter)", ...extras].join(" · "),
			render: (row) => {
				row.addExtraButton((b) =>
					b
						.setIcon("pencil")
						.setTooltip("Edit")
						.onClick(() => new TagModal(this.plugin, { tag: t }).open()),
				).addExtraButton((b) =>
					b
						.setIcon("trash-2")
						.setTooltip("Delete")
						.onClick(() => confirmDeleteTag(this.plugin, t)),
				);
				// Tags show as pills everywhere, so they read as smaller than categories.
				row.nameEl.empty();
				tagPill(row.nameEl, t);
				return this.withMenu(row, (e) => openTagMenu(e, this.plugin, t, null));
			},
		};
	}

	private categoriesGroup(): SettingDefinitionItem {
		const store = this.plugin.store;
		if (store.locked) return this.lockedGroup("Categories");
		const cats = byName(this.plugin.categories);
		const items: SettingDefinition[] = [];
		if (!cats.length) {
			items.push({
				name: "No categories yet",
				desc: "Categories group tags, e.g. Acme and Weekly Digest under Newsletters. Use + to add one.",
				searchable: false,
			});
		}
		for (const c of cats) {
			const tags = tagsOfCategory(this.plugin.tags, c);
			const emails = store.records.filter((r) => inCategory(r, c)).length;
			items.push({
				name: c.name,
				desc: `${emails} emails${tags.length ? "" : " · no tags yet"}`,
				render: (row) => {
					row.settingEl.addClass("ett-setting-category");
					if (tags.length) {
						const pills = row.descEl.createDiv({ cls: "ett-pill-row" });
						for (const t of tags) tagPill(pills, t);
					}
					row
						.addExtraButton((b) =>
							b
								.setIcon("pencil")
								.setTooltip("Edit")
								.onClick(() => new CategoryModal(this.plugin, { category: c }).open()),
						)
						.addExtraButton((b) =>
							b
								.setIcon("trash-2")
								.setTooltip("Delete")
								.onClick(() => confirmDeleteCategory(this.plugin, c)),
						);
					row.nameEl.prepend(categoryDot(row.nameEl, c.color));
					return this.withMenu(row, (e) => openCategoryMenu(e, this.plugin, c));
				},
			});
		}
		return {
			type: "group",
			heading: "Categories",
			cls: "ett-cat-tree",
			extraButtons: [
				(b) =>
					b
						.setIcon("plus")
						.setTooltip("Add category")
						.onClick(() => new CategoryModal(this.plugin).open()),
			],
			items,
		};
	}

	// ── Tasks ──────────────────────────────────────────────────────────────

	private tasksGroup(): SettingDefinitionItem {
		if (this.plugin.store.locked) return this.lockedGroup("Tasks");
		const current = () => this.plugin.store.taskSettings;
		const parse = (v: string) => [...new Set(v.split(/[,\n]/).map((x) => x.trim()).filter(Boolean))];
		const save = (change: (t: TaskSettings) => void) => {
			const next = structuredClone(current());
			change(next);
			void this.plugin.saveTaskSettings(next).then((lines) => {
				if (lines.length) new Notice(lines.join("\n"), 8000);
			});
		};
		/** A comma-separated list, saved when you leave the field. */
		const list = (get: (t: TaskSettings) => string[], set: (t: TaskSettings, v: string[]) => void, placeholder: string, area = true) => (s: Setting) => {
			const bind = (input: HTMLInputElement | HTMLTextAreaElement) => {
				input.value = get(current()).join(", ");
				input.placeholder = placeholder;
				input.addEventListener("blur", () => {
					const v = parse(input.value);
					if (v.join("|") !== get(current()).join("|")) save((t) => set(t, v));
				});
			};
			if (area) {
				s.addTextArea((ta) => {
					ta.inputEl.rows = 2;
					bind(ta.inputEl);
				});
			} else s.addText((t) => bind(t.inputEl));
		};
		return {
			type: "group",
			heading: "Tasks",
			items: [
				{
					name: "About tasks",
					desc:
						"Defaults for all tasks; give one task its own filter with Edit task. The longest phrase wins (“not resolved” beats " +
						"“resolved”), and quoted replies are ignored. Past emails are rechecked by subject and keywords only; drop one in again to rescan its body.",
					searchable: false,
				},
				{
					name: "Task ID labels",
					desc: "Text before an ID, e.g. Job# finds “Job# 20117”. Each new ID starts a task; later emails with it join. Comma-separated.",
					render: list((t) => t.idLabels, (t, v) => (t.idLabels = v), "Job#, ticket #", false),
				},
				{
					name: "Show emails after import",
					desc:
						"Preview dropped emails so you can highlight an ID or phrase and right-click to track it. The text isn't saved. " +
						"On the dashboard, drop on the top half to preview, the bottom half to just import.",
					control: { type: "toggle", key: "previewOnImport" },
				},
				{
					name: "Default: mark done when an email says",
					desc: "",
					render: list((t) => t.statusRules.done, (t, v) => (t.statusRules.done = v), DEFAULT_STATUS_RULES.done.join(", ")),
				},
				{
					name: "Default: mark waiting when an email says",
					desc: "",
					render: list((t) => t.statusRules.waiting, (t, v) => (t.statusRules.waiting = v), DEFAULT_STATUS_RULES.waiting.join(", ")),
				},
				{
					name: "Default: reopen when an email says",
					desc: "",
					render: list((t) => t.statusRules.open, (t, v) => (t.statusRules.open = v), DEFAULT_STATUS_RULES.open.join(", ")),
				},
			],
		};
	}

	// ── Notes ──────────────────────────────────────────────────────────────

	private noteItems(): SettingDefinition[] {
		const text = (key: "noteFolder" | "noteTemplate", placeholder: string) => (s: Setting) => {
			s.addText((t) => {
				t.setPlaceholder(placeholder).setValue(this.plugin.settings[key]);
				// Save when you leave the field, so a half-typed path isn't used.
				t.inputEl.addEventListener("blur", () => {
					const v = t.getValue().trim().replace(/^\/+|\/+$/g, "");
					if (v.split("/").includes("..")) {
						new Notice("Use a folder inside this vault.");
						return;
					}
					if (key === "noteTemplate" && v && !/\.md$/i.test(v)) {
						new Notice("The template must be a note, ending in .md.");
						return;
					}
					this.plugin.settings[key] = v;
					void this.plugin.saveSettings();
				});
			});
		};
		return [
			{
				name: "About notes",
				desc: "Link notes to a task, or to a tag to show them on all its tasks. Links follow renames. Notes aren't encrypted.",
				searchable: false,
			},
			{ name: "Folder for new notes", desc: "Leave empty for the vault root.", render: text("noteFolder", "Task notes") },
			{
				name: "Template",
				desc: "Optional. Can use {{title}}, {{task}}, {{tags}} and {{date}}.",
				render: text("noteTemplate", "Templates/Task note.md"),
			},
			{
				name: "Write tasks and tags into linked notes",
				desc: "Adds email-tracker-tasks or email-tracker-tags to the note's frontmatter for search and queries.",
				control: { type: "toggle", key: "noteFrontmatter" },
			},
		];
	}

	// ── Privacy ─────────────────────────────────────────────────────────────

	private privacyItems(): SettingDefinition[] {
		return [
			{
				name: "What is stored",
				desc:
					"Never saved: email bodies, recipients, attachments, or numbers other than task IDs. No internet access, " +
					`and the clipboard is only written when you click a subject. Data lives in ${this.plugin.pluginDir()}/records.json.`,
				searchable: false,
			},
			{
				name: "Store subject lines",
				desc: "Helps find the original email. Off: new imports keep only sender, date and keywords.",
				control: { type: "toggle", key: "storeSubject" },
			},
			{
				name: "Keywords kept per email",
				desc: "Words (no numbers) kept so filters can re-run on past emails. 0 keeps none.",
				control: { type: "slider", key: "keywordCount", min: 0, max: 50, step: 1 },
			},
			{
				name: "Gmail search links",
				desc: "On: clicking a subject opens the message in Gmail. Off: it copies Outlook search text instead.",
				control: { type: "toggle", key: "gmailLinks" },
			},
		];
	}

	// ── Encryption ──────────────────────────────────────────────────────────

	private encryptionItems(): SettingDefinition[] {
		const store = this.plugin.store;
		const s = this.plugin.settings;
		const intro: SettingDefinition = {
			name: "About encryption",
			desc: "Encrypts records.json, filters included (AES-256-GCM). Unlock once per session with your passphrase or recovery key.",
			searchable: false,
		};

		if (!store.encrypted) {
			return [
				intro,
				{
					name: "Encryption was on",
					desc:
						"records.json is now unencrypted or missing, perhaps replaced by a sync conflict or old backup. " +
						"Restore it, or turn encryption on again below.",
					visible: () => this.plugin.settings.encryptionExpected,
					render: (row) => {
						row.addButton((b) =>
							b.setButtonText("Keep it off").onClick(async () => {
								s.encryptionExpected = false;
								await this.plugin.saveSettings();
								this.update();
							}),
						);
						return warnDesc(row);
					},
				},
				{
					name: "Encrypt tracker data",
					desc: "Off. Data is stored as plain JSON.",
					render: (row) => {
						row.addButton((b) =>
							b
								.setButtonText("Turn on…")
								.setCta()
								.onClick(() => this.turnOnEncryption()),
						);
					},
				},
			];
		}

		const created = store.recoveryKeyCreatedAt;
		const unlocked = () => !this.plugin.store.locked;
		return [
			intro,
			{
				name: "Status",
				desc: store.locked ? "Encrypted and locked." : "Encrypted and unlocked for this session.",
				render: (row) => {
					row.addButton((b) =>
						store.locked
							? b
									.setButtonText("Unlock")
									.setCta()
									.onClick(() => void this.plugin.ensureUnlocked())
							: b.setButtonText("Lock now").onClick(() => void this.plugin.lock()),
					);
				},
			},
			{
				name: "Lock automatically",
				desc: "After this long without using Obsidian.",
				control: {
					type: "dropdown",
					key: "autoLockMinutes",
					options: { "0": "Never", "15": "15 minutes", "30": "30 minutes", "60": "1 hour" },
				},
			},
			{
				name: "Recovery key",
				desc: created
					? `Created ${new Date(created).toLocaleDateString()}. Unlocks if you forget your passphrase; lose both and the data is gone.`
					: "Not set. Forget your passphrase and the data is gone.",
				render: (row) => {
					if (store.locked) return created ? undefined : warnDesc(row);
					row.addButton((b) => {
						b.setButtonText(created ? "Create new key…" : "Create recovery key…").onClick(() =>
							this.confirmSecret(
								created
									? "Your current recovery key will stop working. Your passphrase is unchanged."
									: "A recovery key unlocks your tracker if you forget your passphrase.",
								created ? "Create new key" : "Create recovery key",
								async () => new RecoveryKeyModal(this.app, await store.regenerateRecoveryKey()).open(),
							),
						);
						if (!created) b.setCta();
					});
					return created ? undefined : warnDesc(row);
				},
			},
			{
				name: "Change passphrase",
				desc: "Your recovery key keeps working.",
				visible: unlocked,
				render: (row) => {
					row.addButton((b) =>
						b.setButtonText("Change…").onClick(() =>
							this.confirmSecret("Confirm it's you before choosing a new passphrase.", "Continue", () =>
								new PassphraseModal(
									this.app,
									"set",
									async (pass) => {
										await store.changePassphrase(pass);
										new Notice("Passphrase changed.");
									},
									undefined,
									{ submitLabel: "Change passphrase" },
								).open(),
							),
						),
					);
				},
			},
			{
				name: "Turn off encryption",
				desc: "Rewrites the data as plain JSON.",
				visible: unlocked,
				render: (row) => {
					row.addButton((b) =>
						b
							.setButtonText("Turn off…")
							.setDestructive()
							.onClick(() =>
								this.confirmSecret(
									"Your categories, filters and email references will be saved as plain text in the vault.",
									"Turn off encryption",
									async () => {
										await store.disableEncryption();
										s.encryptionExpected = false;
										await this.plugin.saveSettings();
										new Notice("Encryption is off.");
									},
								),
							),
					);
				},
			},
		];
	}

	private turnOnEncryption(): void {
		const store = this.plugin.store;
		new PassphraseModal(
			this.app,
			"set",
			async (pass) => {
				const recoveryKey = await store.enableEncryption(pass);
				this.plugin.settings.encryptionExpected = true;
				await this.plugin.saveSettings();
				new Notice("Encryption is on.");
				new RecoveryKeyModal(this.app, recoveryKey).open();
			},
			undefined,
			{
				submitLabel: "Turn on encryption",
				intro:
					`Use at least ${MIN_LENGTH} characters; a few unrelated words work well. ` +
					"Unencrypted backups in the plugin folder will be deleted.",
			},
		).open();
	}

	/**
	 * Sensitive changes need the current passphrase (or recovery key), not just an unlocked
	 * session, so someone at an unattended computer can't, say, mint their own recovery key.
	 */
	private confirmSecret(intro: string, submitLabel: string, then: () => void | Promise<void>): void {
		new PassphraseModal(
			this.app,
			"confirm",
			async (secret) => {
				await this.plugin.store.confirmSecret(secret);
				await then();
			},
			undefined,
			{ intro: `${intro} Enter your passphrase (or recovery key) to continue.`, submitLabel },
		).open();
	}

	// ── Data ────────────────────────────────────────────────────────────────

	private dataItems(): SettingDefinition[] {
		const store = this.plugin.store;
		return [
			{
				name: "Drop diagnostics",
				desc: "Lists the file names, types and sizes in a drop. Useful if dragging from Outlook fails.",
				control: { type: "toggle", key: "dropDiagnostics" },
			},
			{
				name: "Export to CSV",
				desc: "Writes all records to an unencrypted CSV in the vault root.",
				render: (row) => {
					row.addButton((b) => b.setButtonText("Export").onClick(() => void this.plugin.exportCsv()));
				},
			},
			{
				name: "Reset everything",
				desc: store.locked
					? "Unlock first."
					: `Deletes all ${store.records.length} tracked emails and their tasks, every tag, category and filter, and puts preferences back to their defaults. Encryption and your passphrase stay.`,
				render: (row) => {
					row.addButton((b) =>
						b
							.setButtonText("Reset everything…")
							.setDestructive()
							.onClick(() => void this.plugin.confirmResetEverything()),
					);
				},
			},
		];
	}
}

/** Colour a row's description as a warning; returns the cleanup for when the row is re-rendered. */
function warnDesc(row: Setting): () => void {
	row.descEl.addClass("ett-warning-text");
	return () => row.descEl.removeClass("ett-warning-text");
}
