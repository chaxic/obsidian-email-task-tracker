import { Modal, Notice, Setting, type ColorComponent } from "obsidian";
import type EmailTrackerPlugin from "../main";
import type { Category } from "../types";
import { byName, categoriesOfTag, findNameClash } from "../classify/engine";
import { CATEGORY_COLORS, OTHER_COLOR } from "./charts";
import { tagChoices } from "./icons";
import { closeOnLock } from "./lockGuard";
import { confirmDeleteCategory } from "./tagActions";

/** Names for the ready-made colours, for screen readers. */
const COLOR_NAMES = ["Blue", "Orange", "Teal", "Yellow", "Pink", "Green", "Purple", "Red"];

/** A new category gets the first ready-made colour no other category uses. */
export function newCategory(categories: Category[]): Category {
	const used = new Set(categories.map((c) => c.color.toLowerCase()));
	const color = CATEGORY_COLORS.find((c) => !used.has(c.toLowerCase())) ?? CATEGORY_COLORS[categories.length % CATEGORY_COLORS.length] ?? OTHER_COLOR;
	return { id: crypto.randomUUID(), name: "", color, tagIds: [] };
}

export interface CategoryModalOptions {
	/** Edit this category. */
	category?: Category;
	/** Tags a new category starts with. */
	tagIds?: string[];
}

/** A category is a named group of tags. It has no filter of its own. */
export class CategoryModal extends Modal {
	private draft: Category;
	private isNew: boolean;

	constructor(
		private plugin: EmailTrackerPlugin,
		opts: CategoryModalOptions = {},
	) {
		super(plugin.app);
		this.isNew = !opts.category;
		this.draft = opts.category ? structuredClone(opts.category) : { ...newCategory(plugin.categories), tagIds: [...(opts.tagIds ?? [])] };
	}

	onOpen(): void {
		closeOnLock(this, this.plugin);
		this.modalEl.addClass("ett-modal");
		this.titleEl.setText(this.isNew ? "New category" : "Edit category");
		const el = this.contentEl;
		const d = this.draft;

		new Setting(el).setName("Name").addText((t) => {
			t.setPlaceholder("Newsletters")
				.setValue(d.name)
				.onChange((v) => (d.name = v.trim()));
			window.setTimeout(() => t.inputEl.focus(), 0);
		});
		this.renderColour(el);

		el.createEl("h4", { text: "Tags" });
		el.createDiv({
			cls: "ett-muted",
			text: "An email is in this category when it has any of these tags. A tag can be in several categories, e.g. Acme in Newsletters and Vendors.",
		});
		const tags = byName(this.plugin.tags);
		if (!tags.length) el.createDiv({ cls: "ett-muted", text: "No tags yet. Make one from Filter › New tag on the dashboard." });
		tagChoices(
			el,
			tags,
			d.tagIds,
			(ids) => (d.tagIds = ids),
			(t) => {
				const elsewhere = categoriesOfTag(this.plugin.categories, t.id).filter((c) => c.id !== d.id);
				return elsewhere.length ? `Also in ${elsewhere.map((c) => c.name).join(", ")}` : undefined;
			},
		);

		const row = new Setting(el);
		if (!this.isNew) {
			row.addButton((b) =>
				b
					.setButtonText("Delete")
					.setDestructive()
					.onClick(() => confirmDeleteCategory(this.plugin, d, () => this.close())),
			);
		}
		row.addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()));
		row.addButton((b) =>
			b
				.setButtonText(this.isNew ? "Create category" : "Save")
				.setCta()
				.onClick(() => void this.save()),
		);
	}

	onClose(): void {
		this.contentEl.empty();
	}

	/** A row of ready-made colours, plus a picker for any other. */
	private renderColour(el: HTMLElement): void {
		const d = this.draft;
		const setting = new Setting(el).setName("Colour");
		const choices = setting.controlEl.createDiv({ cls: "ett-color-choices" });
		const buttons: [string, HTMLElement][] = [];
		const draw = () => {
			for (const [c, b] of buttons) {
				const on = c.toLowerCase() === d.color.toLowerCase();
				b.toggleClass("is-on", on);
				b.setAttr("aria-pressed", String(on));
			}
		};
		let picker: ColorComponent | null = null;
		CATEGORY_COLORS.forEach((c, i) => {
			const b = choices.createEl("button", { cls: "ett-color-choice", attr: { type: "button", "aria-label": COLOR_NAMES[i] ?? c } });
			b.setCssProps({ "--ett-cat-color": c });
			b.addEventListener("click", () => {
				d.color = c;
				picker?.setValue(c);
				draw();
			});
			buttons.push([c, b]);
		});
		setting.addColorPicker((p) => {
			picker = p;
			p.setValue(d.color).onChange((v) => {
				d.color = v;
				draw();
			});
		});
		draw();
	}

	private async save(): Promise<void> {
		const d = this.draft;
		if (!d.name) {
			new Notice("Give the category a name.");
			return;
		}
		const clash = findNameClash(this.plugin.categories, d.id, d.name);
		if (clash) {
			new Notice(`There's already a category called "${clash.name}".`);
			return;
		}
		const others = this.plugin.categories.filter((c) => c.id !== d.id);
		await this.plugin.saveCategories(this.isNew ? [...others, d] : this.plugin.categories.map((c) => (c.id === d.id ? d : c)));
		new Notice(`Saved "${d.name}".`);
		this.close();
	}
}
