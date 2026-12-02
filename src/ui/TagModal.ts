import { Modal, Notice, Setting, type ButtonComponent, type TextAreaComponent, type TextComponent } from "obsidian";
import type EmailTrackerPlugin from "../main";
import { emptyRule, type Category, type EmailRecord, type MatchField, type Tag } from "../types";
import { byName, classify, filterTagsOf, findNameClash, handTag, hasTag, inputFromRecord, withHandTags } from "../classify/engine";
import { hasConditions, unique } from "../classify/rules";
import { tokenize } from "../ingest/keywords";
import { categoryDot, tagChoices } from "./icons";
import { newCategory } from "./CategoryModal";
import { confirmDeleteTag } from "./tagActions";
import { closeOnLock } from "./lockGuard";

export type ListKey = "anyOf" | "allOf" | "noneOf" | "senders" | "domains";

/** Word suggestions shown at first when making a tag from an email. */
const WORDS_SHOWN = 10;

export function newTag(): Tag {
	return {
		id: crypto.randomUUID(),
		name: "",
		rule: emptyRule(),
		requires: [],
	};
}

function parseList(value: string): string[] {
	return unique(
		value
			.split(/[,\n]/)
			.map((s) => s.trim())
			.filter(Boolean),
	);
}

export interface TagModalOptions {
	/** Edit this tag. */
	tag?: Tag;
	/** Create a new tag in this category. */
	categoryId?: string;
	/** Build a filter from this email: shows suggestion chips and a target picker. */
	fromRecord?: EmailRecord;
	/** Start with this in the filter, e.g. text highlighted in the import window. Kept when "Add to" picks a tag. */
	prefill?: { key: ListKey; value: string };
	/** Runs after saving, before checking whether the email now matches (e.g. to check bodies still in memory). */
	afterSave?: () => Promise<void>;
}

export class TagModal extends Modal {
	private draft!: Tag;
	private isNew = true;
	/** Categories the tag will be in. */
	private memberOf = new Set<string>();
	/** New categories typed into the Categories section, created on Save. */
	private pending: Category[] = [];
	private lists = new Map<ListKey, TextComponent | TextAreaComponent>();
	/** "More conditions", opened when a suggestion adds something inside it. */
	private moreEl: HTMLDetailsElement | null = null;
	private previewEl!: HTMLElement;
	private formEl!: HTMLElement;
	private catsEl!: HTMLElement;
	/** Says "Create tag" or "Save", which can change when "Add to" picks an existing tag. */
	private saveButton: ButtonComponent | null = null;

	constructor(
		private plugin: EmailTrackerPlugin,
		private opts: TagModalOptions = {},
	) {
		super(plugin.app);
		this.startFrom(opts.tag, opts.categoryId);
	}

	private applyPrefill(): void {
		const p = this.opts.prefill;
		if (!p) return;
		const list = this.draft.rule[p.key];
		if (!list.some((v) => v.toLowerCase() === p.value.toLowerCase())) this.draft.rule[p.key] = [...list, p.value];
		// A keyword filter with nowhere to look would never find it.
		if ((p.key === "anyOf" || p.key === "allOf") && !this.draft.rule.fields.length) this.draft.rule.fields = ["subject", "body"];
	}

	private startFrom(existing: Tag | undefined, categoryId?: string): void {
		this.isNew = !existing;
		this.draft = existing ? structuredClone(existing) : newTag();
		this.memberOf = new Set(
			existing ? this.plugin.categories.filter((c) => c.tagIds.includes(existing.id)).map((c) => c.id) : categoryId ? [categoryId] : [],
		);
		this.pending = [];
		this.applyPrefill();
	}

	/** All tags as they will be after Save. */
	private workingTags(): Tag[] {
		return this.isNew ? [...this.plugin.tags, this.draft] : this.plugin.tags.map((t) => (t.id === this.draft.id ? this.draft : t));
	}

	/** All categories as they will be after Save. */
	private workingCategories(): Category[] {
		const id = this.draft.id;
		return [...this.plugin.categories, ...this.pending].map((c) => {
			const member = this.memberOf.has(c.id);
			if (member === c.tagIds.includes(id)) return c;
			return { ...c, tagIds: member ? [...c.tagIds, id] : c.tagIds.filter((t) => t !== id) };
		});
	}

	onOpen(): void {
		closeOnLock(this, this.plugin);
		this.modalEl.addClass("ett-modal");
		this.titleEl.setText(this.opts.fromRecord ? "New tag from this email" : this.isNew ? "New tag" : "Edit tag");
		if (this.opts.fromRecord) this.renderSource(this.opts.fromRecord);
		// As in Edit task: the filter, then what it finds, then where the tag is grouped.
		this.formEl = this.contentEl.createDiv();
		this.previewEl = this.contentEl.createDiv({ cls: "ett-preview" });
		const cats = this.contentEl.createDiv();
		cats.createEl("h4", { text: "Categories" });
		cats.createDiv({ cls: "ett-muted", text: "Optional. A tag can be in several categories, e.g. Acme in Newsletters and Vendors." });
		this.catsEl = cats.createDiv({ cls: "ett-tag-cats" });
		this.renderForm();
		this.renderButtons();
		this.updatePreview();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private renderSource(record: EmailRecord): void {
		const box = this.contentEl.createDiv({ cls: "ett-source" });
		box.createDiv({ cls: "ett-source-subject", text: record.subject ?? "(subject not stored)" });
		box.createDiv({ cls: "ett-muted", text: `${record.from} · ${new Date(record.date).toLocaleString()}` });

		new Setting(box)
			.setName("Add to")
			.setDesc("Start a new tag, or add these keywords to an existing one.")
			.addDropdown((dd) => {
				dd.addOption("", "New tag");
				for (const t of byName(this.plugin.tags)) dd.addOption(t.id, t.name);
				dd.onChange((id) => {
					this.startFrom(this.plugin.tags.find((t) => t.id === id));
					this.saveButton?.setButtonText(this.isNew ? "Create tag" : "Save");
					chips.querySelectorAll(".is-added").forEach((el) => el.removeClass("is-added"));
					this.renderForm();
					this.updatePreview();
				});
			});

		box.createDiv({ cls: "ett-muted", text: "Click a suggestion to add it to the filter." });
		const chips = box.createDiv({ cls: "ett-chips" });
		const addChip = (label: string, key: ListKey, value: string) => {
			const chip = chips.createEl("button", { cls: "ett-chip", text: label });
			chip.addEventListener("click", () => {
				const current = this.draft.rule[key];
				if (!current.includes(value)) this.draft.rule[key] = [...current, value];
				this.lists.get(key)?.setValue(this.draft.rule[key].join(", "));
				if (key !== "anyOf" && key !== "allOf" && this.moreEl) this.moreEl.open = true;
				chip.addClass("is-added");
				this.updatePreview();
			});
		};
		addChip(`from: ${record.from}`, "senders", record.from);
		addChip(`domain: ${record.fromDomain}`, "domains", record.fromDomain);
		// The subject's words come first; the rest wait behind "more".
		const words = unique([...tokenize(record.subject ?? ""), ...record.keywords]).slice(0, 30);
		for (const w of words.slice(0, WORDS_SHOWN)) addChip(w, "anyOf", w);
		if (words.length > WORDS_SHOWN) {
			const more = chips.createEl("button", { cls: "ett-chip is-more", text: `${words.length - WORDS_SHOWN} more words`, attr: { type: "button" } });
			more.addEventListener("click", () => {
				more.remove();
				for (const w of words.slice(WORDS_SHOWN)) addChip(w, "anyOf", w);
			});
		}
	}

	private renderForm(): void {
		const el = this.formEl;
		el.empty();
		this.lists.clear();
		const d = this.draft;

		new Setting(el).setName("Name").addText((t) =>
			t
				.setPlaceholder("Invoices")
				.setValue(d.name)
				.onChange((v) => (d.name = v.trim())),
		);

		this.renderCategories();

		el.createEl("h4", { text: "Filter" });
		el.createDiv({
			cls: "ett-muted",
			// The preview says what an empty filter means, so it isn't said here too.
			text: "Separate entries with commas; phrases are allowed. Every section you fill in must match.",
		});
		this.listSetting(el, "anyOf", "Contains any of", "invoice, receipt, payment due");
		this.listSetting(el, "allOf", "Contains all of", "order, shipped");

		// The rest is rarely needed: tucked away unless already set, as in Edit task.
		const r = d.rule;
		const defaultFields = r.fields.length === 2 && r.fields.includes("subject") && r.fields.includes("body");
		const more = el.createEl("details", { cls: "ett-advanced" });
		more.open = !!(r.noneOf.length || r.senders.length || r.domains.length || d.requires.length || !defaultFields);
		more.createEl("summary", { text: "More conditions" });
		this.moreEl = more;
		this.listSetting(more, "noneOf", "Never if it contains", "newsletter, unsubscribe", true);
		this.listSetting(more, "senders", "From these addresses", "someone@example.com", true);
		this.listSetting(more, "domains", "From these domains", "example.com", true);

		const fields = new Setting(more).setName("Look in");
		for (const [field, label] of [["subject", "Subject"], ["body", "Body"], ["from", "Sender name"]] as [MatchField, string][]) {
			fields.addToggle((t) => {
				t.setTooltip(label)
					.setValue(d.rule.fields.includes(field))
					.onChange((on) => {
						d.rule.fields = on ? unique([...d.rule.fields, field]) : d.rule.fields.filter((f) => f !== field);
						this.updatePreview();
					});
				t.toggleEl.parentElement?.createSpan({ cls: "ett-toggle-label", text: label });
			});
		}
		this.renderRequires(more);
	}

	/** "Only when also tagged": the filter only counts on emails that have one of these tags too. */
	private renderRequires(el: HTMLElement): void {
		const d = this.draft;
		const others = byName(this.plugin.tags.filter((t) => t.id !== d.id));
		if (!others.length && !d.requires.length) return;
		const setting = new Setting(el)
			.setName("Only when also tagged")
			.setDesc("Leave all unticked to tag every email the filter matches. Tick tags to only tag emails that also have one of them.");
		setting.settingEl.addClass("ett-setting-stacked");
		tagChoices(el, others, d.requires, (ids) => {
			d.requires = ids;
			this.updatePreview();
		}).addClass("ett-requires-list");
	}

	/** The categories this tag is in, as chips like tag choices elsewhere, and a field to make a new one. */
	private renderCategories(): void {
		const el = this.catsEl;
		if (!el) return;
		el.empty();
		const all = byName([...this.plugin.categories, ...this.pending]);
		const pendingIds = new Set(this.pending.map((p) => p.id));
		if (all.length) {
			const chips = tagChoices(el, all, this.memberOf, (ids) => {
				this.memberOf = new Set(ids);
				// Unticking a category typed in this dialog discards it.
				const kept = this.pending.filter((p) => this.memberOf.has(p.id));
				if (kept.length !== this.pending.length) {
					this.pending = kept;
					this.renderCategories();
				}
			});
			chips.querySelectorAll<HTMLElement>(".ett-tag-pill").forEach((chip, i) => {
				const c = all[i];
				// The colour dot goes after the tick, before the name.
				chip.insertBefore(categoryDot(chip, c.color), chip.children[1] ?? null);
				if (pendingIds.has(c.id)) chip.createSpan({ cls: "ett-new-tag", text: "new" });
			});
		}
		const add = el.createDiv({ cls: "ett-rel-new" });
		const input = add.createEl("input", { type: "text", placeholder: "New category" });
		const button = add.createEl("button", { text: "Add" });
		const go = () => {
			const name = input.value.trim();
			if (!name) return;
			const existing = findNameClash([...this.plugin.categories, ...this.pending], "", name);
			if (existing) this.memberOf.add(existing.id);
			else {
				const cat = { ...newCategory([...this.plugin.categories, ...this.pending]), name };
				this.pending.push(cat);
				this.memberOf.add(cat.id);
			}
			this.renderCategories();
		};
		button.addEventListener("click", go);
		input.addEventListener("keydown", (e) => {
			if (e.key === "Enter") {
				e.preventDefault();
				go();
			}
		});
	}

	/** A comma-separated list: a two-line box, or with `line` a single-line field. */
	private listSetting(el: HTMLElement, key: ListKey, name: string, placeholder: string, line = false): void {
		const setting = new Setting(el).setName(name);
		const bind = <T extends TextComponent | TextAreaComponent>(c: T): T => {
			this.lists.set(key, c);
			c.setPlaceholder(placeholder)
				.setValue(this.draft.rule[key].join(", "))
				.onChange((v) => {
					this.draft.rule[key] = parseList(v);
					this.updatePreview();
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

	private updatePreview(): void {
		if (!this.previewEl) return;
		const el = this.previewEl;
		el.empty();
		if (!hasConditions(this.draft.rule)) {
			el.createDiv({ cls: "ett-preview-title", text: "No filter: you add this tag to emails by hand." });
			return;
		}
		const tags = this.workingTags();
		const pool = this.plugin.store.records;
		const hits = pool.filter((r) => withHandTags(r, classify(tags, inputFromRecord(r), filterTagsOf(r)).tags).includes(this.draft.id));
		const title = el.createDiv({ cls: "ett-preview-title", text: `Would tag ${hits.length} of ${pool.length} email${pool.length === 1 ? "" : "s"}` });
		title.title = "Past emails are matched on their stored subject, sender and keywords. New imports use the full email. A tag you put on or took off an email by hand stays that way.";
		const list = el.createEl("ul");
		for (const r of hits.slice(0, 8)) list.createEl("li", { text: `${r.subject ?? "(no subject stored)"} — ${r.from}` });
		if (hits.length > 8) list.createEl("li", { cls: "ett-muted", text: `…and ${hits.length - 8} more` });
	}

	private renderButtons(): void {
		const row = new Setting(this.contentEl);
		if (!this.isNew && !this.opts.fromRecord) {
			row.addButton((b) =>
				b
					.setButtonText("Delete")
					.setDestructive()
					.onClick(() => confirmDeleteTag(this.plugin, this.draft, () => this.close())),
			);
		}
		row.addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()));
		row.addButton((b) => {
			this.saveButton = b;
			b.setButtonText(this.isNew ? "Create tag" : "Save")
				.setCta()
				.onClick(() => void this.save());
		});
	}

	private async save(): Promise<void> {
		const d = this.draft;
		if (!d.name) {
			new Notice("Give the tag a name.");
			return;
		}
		const clash = findNameClash(this.plugin.tags, d.id, d.name);
		if (clash) {
			new Notice(`There's already a tag called "${clash.name}".`);
			return;
		}
		const created = this.pending.length;
		const moved = await this.plugin.saveTags(this.workingTags(), this.workingCategories());
		await this.opts.afterSave?.();
		const parts = [`Saved "${d.name}".`];
		if (created) parts.push(`Created ${created} new categor${created === 1 ? "y" : "ies"}.`);
		if (moved) parts.push(`Re-tagged ${moved} email${moved === 1 ? "" : "s"}.`);
		const src = this.opts.fromRecord && this.plugin.store.get(this.opts.fromRecord.id);
		if (src && !hasTag(src, d.id)) {
			parts.push(handTag(src, d.id) === "removed" ? "You took this tag off this email by hand, so it stays off." : "This email still doesn't match; you can tag it by hand.");
		}
		new Notice(parts.join(" "));
		this.close();
	}
}
