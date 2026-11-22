import { App, Notice, PluginSettingTab, type Setting, type SettingDefinition, type SettingDefinitionItem } from "obsidian";
import type EmailTrackerPlugin from "../main";
import type { Category, TrackerSettings } from "../types";
import { childrenOf, pathLabel } from "../classify/engine";
import { CategoryModal } from "./CategoryModal";
import { MIN_LENGTH, PassphraseModal } from "./PassphraseModal";
import { RecoveryKeyModal } from "./RecoveryKeyModal";
import { taskIcon } from "./icons";
import { swatch } from "./charts";
import { confirmDeleteCategory, openCategoryMenu } from "./categoryActions";

/** Settings bound directly to a control; everything else is rendered by hand. */
type ControlKey = keyof Pick<TrackerSettings, "storeSubject" | "keywordCount" | "gmailLinks" | "autoLockMinutes" | "dropDiagnostics">;

/**
 * Declarative settings (Obsidian 1.13+), so every setting shows up in Obsidian's settings search.
 * Definitions are rebuilt by `update()` whenever records, categories or the lock state change.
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
			{ type: "group", heading: "Privacy and storage", items: this.privacyItems() },
			{ type: "group", heading: "Encryption", items: this.encryptionItems() },
			{ type: "group", heading: "Data", items: this.dataItems() },
		];
	}

	// ── Categories ──────────────────────────────────────────────────────────

	private categoriesGroup(): SettingDefinitionItem {
		const store = this.plugin.store;
		if (store.locked) {
			return {
				type: "group",
				heading: "Categories",
				items: [
					{
						name: "Categories are encrypted",
						desc: "Unlock to see and manage your categories and filters.",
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
		const cats = this.plugin.categories;
		const items: SettingDefinition[] = [];
		if (!cats.length) {
			items.push({
				name: "No categories yet",
				desc: "Every imported email goes to Uncategorized until you add one. Use + above to add a category.",
				searchable: false,
			});
		} else {
			items.push({
				name: "About categories",
				desc: "A category ticked under several parents appears under each of them. Right-click a row for more options.",
				searchable: false,
			});
			const count = (id: string) => store.records.filter((r) => r.paths.some((p) => p.includes(id))).length;
			const walk = (parentId: string | null, chain: string[]) => {
				for (const c of childrenOf(cats, parentId)) {
					if (chain.includes(c.id)) continue;
					const path = [...chain, c.id];
					items.push(this.categoryRow(c, parentId, path, count(c.id)));
					walk(c.id, path);
				}
			};
			walk(null, []);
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
						.onClick(() => new CategoryModal(this.plugin, { parentId: null }).open()),
			],
			items,
		};
	}

	private categoryRow(c: Category, parentId: string | null, path: string[], emails: number): SettingDefinition {
		const rule = c.rule;
		const parts = [
			rule.anyOf.length && `any of ${rule.anyOf.length} keywords`,
			rule.allOf.length && `all of ${rule.allOf.length}`,
			rule.noneOf.length && `${rule.noneOf.length} excluded`,
			rule.senders.length && `${rule.senders.length} senders`,
			rule.domains.length && `${rule.domains.length} domains`,
		].filter(Boolean);
		const extras = [c.trackAsTask && "task", c.parentIds.length > 1 && `shared by ${c.parentIds.length} parents`].filter(Boolean);
		return {
			// The full path keeps rows unique when a category sits under several parents,
			// and tells search results apart. The row itself shows the short name.
			name: pathLabel(this.plugin.categories, path),
			desc: [`${emails} emails`, parts.join(", ") || "group (no filter)", ...extras].join(" · "),
			render: (row) => {
				row.setName(c.name)
					.addExtraButton((b) =>
						b
							.setIcon("plus")
							.setTooltip("Add child category")
							.onClick(() => new CategoryModal(this.plugin, { parentId: c.id }).open()),
					)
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
				row.nameEl.prepend(swatch(row.nameEl, c.color));
				taskIcon(row.nameEl, c);
				// The row element is reused across re-renders, so undo what was added to it.
				const el = row.settingEl;
				const onMenu = (e: MouseEvent) => {
					e.preventDefault();
					openCategoryMenu(e, this.plugin, c, parentId);
				};
				el.addClass("ett-setting-nested");
				el.setCssProps({ "--ett-depth": String(path.length - 1) });
				el.addEventListener("contextmenu", onMenu);
				return () => {
					el.removeEventListener("contextmenu", onMenu);
					el.removeClass("ett-setting-nested");
					el.setCssProps({ "--ett-depth": "" });
				};
			},
		};
	}

	// ── Privacy ─────────────────────────────────────────────────────────────

	private privacyItems(): SettingDefinition[] {
		return [
			{
				name: "What is stored",
				desc:
					"Email bodies, recipients and attachments are never saved. The plugin never connects to the internet, " +
					`never uses the clipboard, and only reads the email files you give it. Categories and records are stored in ${this.plugin.pluginDir()}/records.json inside this vault.`,
				searchable: false,
			},
			{
				name: "Store subject lines",
				desc: "Helps you find the original email. Turn off to keep only sender, date and keywords for new imports.",
				control: { type: "toggle", key: "storeSubject" },
			},
			{
				name: "Keywords kept per email",
				desc: "Single words (no numbers) used to re-run filters on past emails. Set to zero to keep none.",
				control: { type: "slider", key: "keywordCount", min: 0, max: 50, step: 1 },
			},
			{
				name: "Gmail search links",
				desc: "Adds a button that opens Gmail in your browser, searching for the email by its message ID. Only opens when you click it.",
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
			desc:
				"Encrypts records.json, including your categories and filters (AES-256-GCM). Explorer can still see the file, " +
				"but its contents are unreadable without your passphrase or recovery key. You unlock once per session.",
			searchable: false,
		};

		if (!store.encrypted) {
			return [
				intro,
				{
					name: "Encryption was on",
					desc:
						"records.json is now unencrypted or missing. If you didn't turn encryption off, the file may have been " +
						"replaced, e.g. by a sync conflict or an old backup. Restore it, or turn encryption on again below.",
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
					? `Created ${new Date(created).toLocaleDateString()}. Use it if you forget your passphrase. If you lose both, the data can't be recovered.`
					: "Not set. Without one, a forgotten passphrase means the data is gone.",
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
					"Once encryption is on, any unencrypted backup copies of the tracker file in the plugin folder are deleted.",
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
				desc: "Shows the file names, types and sizes a drop contains. Useful if dragging from Outlook doesn't work.",
				control: { type: "toggle", key: "dropDiagnostics" },
			},
			{
				name: "Export to CSV",
				desc: "Writes all records to a CSV file in the vault root. The file is not encrypted.",
				render: (row) => {
					row.addButton((b) => b.setButtonText("Export").onClick(() => void this.plugin.exportCsv()));
				},
			},
			{
				name: "Delete all records",
				desc: store.locked ? "Unlock first." : `Removes all ${store.records.length} tracked emails. Categories are kept.`,
				render: (row) => {
					row.addButton((b) =>
						b
							.setButtonText("Delete all")
							.setDestructive()
							.onClick(() => void this.plugin.confirmPurge()),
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
