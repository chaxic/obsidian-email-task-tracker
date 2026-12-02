import { Modal, Notice, Setting, type TextAreaComponent, type TextComponent } from "obsidian";
import type EmailTrackerPlugin from "../main";
import { DEFAULT_STATUS_RULES, type MatchField, type StatusRules, type Task } from "../types";
import { byName } from "../classify/engine";
import { hasConditions, unique } from "../classify/rules";
import { assignTasks, currentKeys, parentOf, storedTaskInput, taskMatches, templateLabels } from "../classify/tasks";
import { spawnTemplateTasks } from "../classify/templates";
import { cleanLabels, extractTaskIds, mergeIds } from "../classify/taskIds";
import { formatDateTime } from "../store/stats";
import { STATUS_LABEL, tagChoices } from "./icons";
import { ConfirmModal } from "./ConfirmModal";
import { closeOnLock } from "./lockGuard";
import { renderConditionChips } from "./conditionChips";

type ListKey = "anyOf" | "noneOf" | "senders" | "domains";

function parseList(value: string): string[] {
	return unique(
		value
			.split(/[,\n]/)
			.map((s) => s.trim())
			.filter(Boolean),
	);
}

export interface TaskModalOptions {
	/** True for a task that doesn't exist yet. */
	isNew?: boolean;
	onSaved?: (id: string) => void;
}

/** Edit how a task finds its emails and follows its status. Viewing a task happens on the dashboard. */
export class TaskModal extends Modal {
	private draft: Task;
	private previewEl!: HTMLElement;
	private statusEl!: HTMLElement;
	private previewTimer: number | null = null;

	constructor(
		private plugin: EmailTrackerPlugin,
		task: Task,
		private opts: TaskModalOptions = {},
	) {
		super(plugin.app);
		this.draft = structuredClone(task);
	}

	onOpen(): void {
		closeOnLock(this, this.plugin);
		this.modalEl.addClass("ett-modal");
		this.renderForm();
	}

	/** The whole form; drawn again when Per ID is switched on or off. */
	private renderForm(): void {
		const el = this.contentEl;
		el.empty();
		const d = this.draft;
		const isTemplate = !!d.template;
		const parent = parentOf(d, this.plugin.store.tasks);
		const noun = "task";
		this.titleEl.setText(parent ? `${this.opts.isNew ? "New" : "Edit"} ID of “${parent.title || "Untitled"}”` : `${this.opts.isNew ? "New" : "Edit"} task`);

		new Setting(el).setName("Name").addText((t) => {
			t.setPlaceholder(isTemplate ? "ExampleDesk" : parent ? `${parent.title} 30551` : "ExampleDesk: 30551")
				.setValue(d.title)
				.onChange((v) => (d.title = v));
			t.inputEl.addClass("ett-wide-input");
		});

		// Only a task with no emails of its own (a new one) can be split by ID; one split by ID can always go back.
		if (!parent && (isTemplate || this.opts.isNew)) {
			new Setting(el)
				.setName("Per ID")
				.setDesc("Track each ID on its own: ExampleDesk 20117 and 10482 each get their own status, under this one task.")
				.addToggle((t) =>
					t.setValue(isTemplate).onChange((on) => {
						if (on) d.template = { idLabels: [], skipped: [] };
						else delete d.template;
						this.renderForm();
					}),
				);
		}
		// One ID of a per-ID task: what it tracks comes from that task, so only its ID is set here.
		if (parent) {
			const note = el.createDiv({ cls: "ett-muted ett-template-note" });
			note.createSpan({ text: `One ID of “${parent.title || "Untitled"}”: its status phrases, milestones, tags and replies setting apply here. ` });
			const open = note.createEl("button", { cls: "ett-link-btn is-accent", text: `Edit “${parent.title || "Untitled"}”`, attr: { type: "button" } });
			open.addEventListener("click", () => {
				this.close();
				new TaskModal(this.plugin, parent).open();
			});
		}

		el.createEl("h4", { text: parent ? "Its ID" : "Find emails" });
		// Built on a tag: the tag's conditions decide, and change with it.
		const onTags = this.plugin.store.tags.filter((t) => d.rule.tagIds?.includes(t.id));
		if (onTags.length) {
			el.createDiv({ cls: "ett-muted ett-template-note", text: `Emails tagged ${onTags.map((t) => `“${t.name}”`).join(" or ")}. Change what that means in the tag (or in the import window's builder, under Tag).` });
		}
		// Conditions made in the import window: each looks in one part of the email.
		if (d.rule.conditions?.length) {
			el.createDiv({ cls: "ett-muted", text: "All of these must match, along with anything below." });
			const conds = el.createDiv();
			const drawConds = () => {
				conds.empty();
				renderConditionChips(conds, d.rule.conditions!, () => {
					drawConds();
					this.schedulePreview();
				});
			};
			drawConds();
		}
		// The preview says what an empty filter means, so it isn't said here too.
		const spec = d.template?.idSpec;
		if (isTemplate && spec) {
			new Setting(el)
				.setName("Task ID")
				.setDesc(`The ${spec.shape === "digits" ? "digits" : "letters and digits"}${spec.length ? ` (exactly ${spec.length})` : ""} after “${spec.label}”, in the ${spec.field === "any" ? "subject or body" : spec.field}. Set in the import window.`)
				.addButton((b) =>
					b.setButtonText("Use ID labels instead").onClick(() => {
						delete d.template!.idSpec;
						this.renderForm();
					}),
				);
		} else if (isTemplate) {
			el.createDiv({ cls: "ett-muted", text: "An email that matches and carries an ID starts that ID's task. Later emails with the ID join it even without these words. Separate entries with commas." });
			const global = cleanLabels(this.plugin.store.taskSettings.idLabels);
			new Setting(el)
				.setName("ID labels")
				.setDesc(global.length ? `What comes before each ID. Leave empty to use the ones in settings: ${global.join(", ")}.` : "What comes before each ID, e.g. “ExampleDesk:” or “Job#”.")
				.addText((t) => {
					t.setPlaceholder(global.length ? global.join(", ") : "ExampleDesk, Job#")
						.setValue(d.template!.idLabels.join(", "))
						.onChange((v) => {
							d.template!.idLabels = cleanLabels(parseList(v)).slice(0, 10);
							this.schedulePreview();
						});
					t.inputEl.addClass("ett-wide-input");
				});
		} else el.createDiv({ cls: "ett-muted", text: "Emails that match join the task on their own. Separate entries with commas." });
		this.listSetting(
			el,
			"anyOf",
			isTemplate ? "Emails must mention any of" : parent ? "The ID, as emails write it" : "Mentions any of",
			isTemplate ? "sync error" : parent ? `${parent.title} 30551` : "ExampleDesk: 30551, REQ-12AB3",
			isTemplate
				? "Words or phrases that mark the kind of problem. Spacing and punctuation don't matter."
				: "IDs or phrases. Spacing and punctuation inside an ID don't matter: “REQ-12AB3” also finds “req 12ab3”.",
		);
		if (!parent) {
			new Setting(el)
				.setName(isTemplate ? "Its IDs include replies" : "Include replies")
				.setDesc("Replies with the same subject as one of its emails join too, even without the ID.")
				.addToggle((t) =>
					t.setValue(d.followReplies).onChange((v) => {
						d.followReplies = v;
						this.schedulePreview();
					}),
				);
		}

		// Senders, exclusions and where to look are rarely needed: tucked away unless already set.
		const r = d.rule;
		const defaultFields = r.fields.length === 2 && r.fields.includes("subject") && r.fields.includes("body");
		const more = (parent ? createDiv() : el).createEl("details", { cls: "ett-advanced" });
		more.open = !!(r.senders.length || r.domains.length || r.noneOf.length || !defaultFields);
		more.createEl("summary", { text: "More conditions" });
		this.listSetting(more, "senders", "From these addresses", "helpdesk@example.com", "", true);
		this.listSetting(more, "domains", "From these domains", "example.com", "", true);
		this.listSetting(more, "noneOf", "Never if it contains", "newsletter", "", true);
		const fields = new Setting(more).setName("Look in");
		for (const [field, label] of [["subject", "Subject"], ["body", "Body"], ["from", "Sender name"]] as [MatchField, string][]) {
			fields.addToggle((t) => {
				t.setTooltip(label)
					.setValue(d.rule.fields.includes(field))
					.onChange((on) => {
						d.rule.fields = on ? unique([...d.rule.fields, field]) : d.rule.fields.filter((f) => f !== field);
						this.schedulePreview();
					});
				t.toggleEl.parentElement?.createSpan({ cls: "ett-toggle-label", text: label });
			});
		}
		if (!isTemplate) this.renderByHand(el);
		// Right under the filter, so you see what it finds while you change it.
		this.previewEl = el.createDiv({ cls: "ett-preview" });
		this.updatePreview();

		// An ID takes its tags and progress from its task.
		if (parent) {
			this.renderButtons(el);
			return;
		}
		el.createEl("h4", { text: isTemplate ? "Tags for its IDs" : "Tags" });
		this.renderTags(el);

		// Most tasks use the default phrases and no milestones: tucked away unless this one doesn't.
		const status = el.createEl("details", { cls: "ett-advanced" });
		status.open = d.statusRules !== null || d.milestones.length > 0 || !!d.statusFields?.length;
		status.createEl("summary", { text: isTemplate ? "Status and milestones for each ID" : "Status and milestones" });
		new Setting(status)
			.setName("Use the default status phrases")
			.setDesc(`Turn off to give this ${noun} its own phrases instead of the defaults.`)
			.addToggle((t) =>
				t.setValue(d.statusRules === null).onChange((v) => {
					d.statusRules = v ? null : structuredClone(this.plugin.store.taskSettings.statusRules);
					this.renderStatus();
				}),
			);
		this.renderStatusFields(status);
		this.statusEl = status.createDiv();
		this.renderStatus();
		new Setting(status)
			.setName("Milestones")
			.setDesc("Steps in order. Each is ticked off, with its date, the first time one of its emails mentions it.")
			.addTextArea((ta) => {
				ta.setPlaceholder("Approved, ordered, delivered")
					.setValue(d.milestones.join(", "))
					.onChange((v) => (d.milestones = parseList(v)));
				ta.inputEl.rows = 2;
			});

		this.renderButtons(el);
	}

	onClose(): void {
		if (this.previewTimer !== null) window.clearTimeout(this.previewTimer);
		this.contentEl.empty();
	}

	/** A comma-separated list: a two-line box, or with `line` a single-line field. */
	private listSetting(el: HTMLElement, key: ListKey, name: string, placeholder: string, desc = "", line = false): void {
		const setting = new Setting(el).setName(name).setDesc(desc);
		const bind = <T extends TextComponent | TextAreaComponent>(c: T): T => {
			c.setPlaceholder(placeholder)
				.setValue(this.draft.rule[key].join(", "))
				.onChange((v) => {
					this.draft.rule[key] = parseList(v);
					this.schedulePreview();
				});
			return c;
		};
		if (line) setting.addText((t) => bind(t).inputEl.addClass("ett-wide-input"));
		else {
			setting.addTextArea((ta) => {
				bind(ta).inputEl.rows = 2;
			});
		}
	}

	/** Emails added or removed by hand, each of which can be undone. */
	private renderByHand(parent: HTMLElement): void {
		const d = this.draft;
		const el = parent.createDiv();
		const draw = () => {
			el.empty();
			const byId = new Map(this.plugin.store.records.map((r) => [r.id, r]));
			const row = (id: string, list: "include" | "exclude") => {
				const r = byId.get(id);
				if (!r) return;
				const line = el.createDiv({ cls: "ett-note-row" });
				line.createSpan({ text: `${list === "include" ? "Added" : "Removed"}: ${r.subject ?? r.from}`, cls: "ett-muted" });
				line.createSpan({ cls: "ett-muted", text: formatDateTime(new Date(r.date)) });
				const undo = line.createEl("button", { text: list === "include" ? "Remove" : "Let it rejoin" });
				undo.addEventListener("click", () => {
					d[list] = d[list].filter((x) => x !== id);
					draw();
					this.schedulePreview();
				});
			};
			for (const id of d.include) row(id, "include");
			for (const id of d.exclude) row(id, "exclude");
		};
		draw();
	}

	private renderTags(el: HTMLElement): void {
		const d = this.draft;
		el.createDiv({ cls: "ett-muted", text: "The task also has every tag its emails have." });
		const tags = byName(this.plugin.tags);
		if (!tags.length) el.createDiv({ cls: "ett-muted", text: "No tags yet." });
		tagChoices(el, tags, d.tags, (ids) => (d.tags = ids));
	}

	/** Status fields set in the import window: they win over phrases. Removable here; added there. */
	private renderStatusFields(parent: HTMLElement): void {
		const d = this.draft;
		if (!d.statusFields?.length) return;
		const el = parent.createDiv({ cls: "ett-status-fields" });
		const draw = () => {
			el.empty();
			const fields = d.statusFields ?? [];
			if (!fields.length) return;
			el.createDiv({ cls: "ett-muted", text: "Status fields: a label and its whole value in an email's body. They win over any phrase." });
			for (const f of fields) {
				const row = el.createDiv({ cls: "ett-note-row" });
				row.createSpan({ text: `${STATUS_LABEL[f.status]} when “${f.label}” is “${f.value}”` });
				const remove = row.createEl("button", { text: "Remove" });
				remove.addEventListener("click", () => {
					d.statusFields = fields.filter((x) => x !== f);
					draw();
				});
			}
		};
		draw();
	}

	private renderStatus(): void {
		const el = this.statusEl;
		el.empty();
		const rules = this.draft.statusRules;
		if (!rules) return;
		el.createDiv({
			cls: "ett-muted",
			text: "Status follows the newest email with one of these phrases. The longest phrase wins, so “not resolved” beats “resolved”.",
		});
		const area = (name: string, key: keyof StatusRules) =>
			new Setting(el).setName(name).addTextArea((ta) => {
				ta.setPlaceholder(DEFAULT_STATUS_RULES[key].join(", "))
					.setValue(rules[key].join(", "))
					.onChange((v) => (rules[key] = parseList(v)));
				ta.inputEl.rows = 2;
			});
		area("Mark done when an email says", "done");
		area("Mark waiting when an email says", "waiting");
		area("Reopen when an email says", "open");
	}

	private schedulePreview(): void {
		if (this.previewTimer !== null) window.clearTimeout(this.previewTimer);
		this.previewTimer = window.setTimeout(() => this.updatePreview(), 200);
	}

	/** Which stored emails the task would hold with these settings; for a template, which tasks it would start. */
	private updatePreview(): void {
		const el = this.previewEl;
		if (!el) return;
		el.empty();
		const d = this.draft;
		if (d.template) return this.templatePreview(el);
		const records = this.plugin.store.records.map((r) => ({ ...r, taskHits: taskMatches(d, storedTaskInput(r), r.taskHits.includes(d.id)) ? [d.id] : [] }));
		const parent = parentOf(d, this.plugin.store.tasks);
		const ids = new Set([...assignTasks(parent ? [d, parent] : [d], records)].filter(([, ts]) => ts.length).map(([id]) => id));
		const hits = this.plugin.store.records.filter((r) => ids.has(r.id)).sort((a, b) => b.date.localeCompare(a.date));
		if (!hasConditions(d.rule) && !d.include.length) {
			el.createDiv({ cls: "ett-preview-title", text: "No filter yet: add emails by hand from their ⋯ menu, or say what they mention above." });
			return;
		}
		const title = el.createDiv({ cls: "ett-preview-title", text: `Would track ${hits.length} email${hits.length === 1 ? "" : "s"}` });
		title.title = "Past emails are checked against their stored subject, sender, keywords and task IDs. New emails are checked in full.";
		const list = el.createEl("ul");
		for (const r of hits.slice(0, 8)) list.createEl("li", { text: `${r.subject ?? "(no subject stored)"} — ${r.from}` });
		if (hits.length > 8) list.createEl("li", { cls: "ett-muted", text: `…and ${hits.length - 8} more` });
	}

	/** The IDs a per-ID task would start, and older tasks it would take in, from the stored emails. */
	private templatePreview(el: HTMLElement): void {
		const d = this.draft;
		const { store } = this.plugin;
		const labels = templateLabels(d, store.taskSettings);
		if (!labels.length) {
			el.createDiv({ cls: "ett-preview-title", text: "Add an ID label above (or in settings) so the task knows what an ID looks like." });
			return;
		}
		if (!hasConditions(d.rule)) {
			el.createDiv({ cls: "ett-preview-title", text: "No filter yet: say what its emails mention above." });
			return;
		}
		// Stored subjects are checked for the labels too, as saving will.
		const records = store.records.map((r) => {
			const taskIds = r.subject ? mergeIds(r.taskIds, extractTaskIds(r.subject, "", labels)) : r.taskIds;
			const copy = { ...r, taskIds };
			return { ...copy, taskHits: taskMatches(d, storedTaskInput(copy), r.taskHits.includes(d.id)) ? [d.id] : [] };
		});
		const matched = records.filter((r) => r.taskHits.length);
		const withId = matched.filter((r) => currentKeys(r, labels).length);
		const others = store.tasks.filter((t) => t.id !== d.id);
		const { created, adopted } = spawnTemplateTasks([...others, d], records, store.taskSettings, new Date(), [d]);
		const existing = others.filter((t) => t.parentId === d.id).length;

		const parts = [`${matched.length} email${matched.length === 1 ? "" : "s"} match`];
		if (matched.length) parts.push(`${withId.length} with an ID`);
		const title = el.createDiv({ cls: "ett-preview-title", text: parts.join(", ") });
		title.title = "Past emails are checked against their stored subject, sender, keywords and task IDs. New emails are checked in full.";
		const lines: string[] = [];
		if (existing) lines.push(`It tracks ${existing} ID${existing === 1 ? "" : "s"} already.`);
		if (created.length) lines.push(`Saving starts ${created.length} ID${created.length === 1 ? "" : "s"}:`);
		el.createDiv({ text: lines.join(" ") || (withId.length ? "Every ID is already tracked." : "No IDs yet: new emails start them as they arrive.") });
		const list = el.createEl("ul");
		for (const t of created.slice(0, 8)) list.createEl("li", { text: t.title });
		if (created.length > 8) list.createEl("li", { cls: "ett-muted", text: `…and ${created.length - 8} more` });
		if (adopted.length) {
			el.createDiv({ text: `It takes in ${adopted.length} task${adopted.length === 1 ? "" : "s"} you already track for one of its IDs, as its IDs:` });
			const took = el.createEl("ul");
			for (const a of adopted.slice(0, 8)) took.createEl("li", { text: a.task.title || "Untitled task" });
		}
	}

	private renderButtons(el: HTMLElement): void {
		const row = new Setting(el);
		if (!this.opts.isNew) {
			row.addButton((b) =>
				b
					.setButtonText("Stop tracking")
					.setDestructive()
					.onClick(() =>
						new ConfirmModal(
							this.app,
							`Stop tracking “${this.draft.title}”?`,
							this.draft.template ? "The task goes; each of its IDs stays, as a task of its own." : "The task goes; its emails and linked notes stay.",
							"Stop tracking",
							async () => {
								await this.plugin.deleteTask(this.draft.id);
								this.close();
							},
						).open(),
					),
			);
		}
		row.addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()));
		row.addButton((b) =>
			b
				.setButtonText(this.opts.isNew ? "Create task" : "Save")
				.setCta()
				.onClick(() => void this.save()),
		);
	}

	private async save(): Promise<void> {
		const d = this.draft;
		const noun = "task";
		if (!d.title.trim()) {
			new Notice(`Give the ${noun} a name.`);
			return;
		}
		try {
			const lines = await this.plugin.saveTask(d);
			if (lines.length) new Notice(lines.join("\n"), 8000);
		} catch {
			new Notice(`Couldn't save the ${noun}. Try again.`);
			return;
		}
		this.close();
		this.opts.onSaved?.(d.id);
	}
}
