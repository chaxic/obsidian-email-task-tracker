import { Modal, Notice, Setting } from "obsidian";
import type EmailTrackerPlugin from "../main";
import type { EmailRecord } from "../types";
import { byName, categoriesOfTag, handTag, hasHandTags } from "../classify/engine";
import { tagChoices } from "./icons";
import { TagModal } from "./TagModal";
import { closeOnLock } from "./lockGuard";

/**
 * Choose one email's tags by hand. Ticking a tag its filters don't give puts it on by hand;
 * unticking one they give takes it off by hand. Every other tag keeps following its filter.
 */
export class TagPickerModal extends Modal {
	private chosen: Set<string>;

	constructor(
		private plugin: EmailTrackerPlugin,
		private record: EmailRecord,
	) {
		super(plugin.app);
		this.chosen = new Set(record.tags);
	}

	onOpen(): void {
		closeOnLock(this, this.plugin);
		this.titleEl.setText("Tags for this email");
		const { contentEl } = this;
		contentEl.createDiv({ cls: "ett-muted", text: this.record.subject ?? this.record.from });
		const tags = byName(this.plugin.tags);
		// No tags to pick from: offer to make one from this email instead.
		if (!tags.length) {
			const make = contentEl.createEl("button", { cls: "ett-link-btn is-accent", text: "New tag from this email…", attr: { type: "button" } });
			make.addEventListener("click", () => {
				this.close();
				new TagModal(this.plugin, { fromRecord: this.record }).open();
			});
		}
		tagChoices(
			contentEl,
			tags,
			this.chosen,
			(ids) => (this.chosen = new Set(ids)),
			(t) => {
				const cats = categoriesOfTag(this.plugin.categories, t.id);
				const hand = handTag(this.record, t.id);
				const how = hand === "added" ? "put on by hand" : hand === "removed" ? "taken off by hand" : this.record.tags.includes(t.id) ? "by its filter" : "";
				const parts = [...(cats.length ? [`In ${cats.map((c) => c.name).join(", ")}`] : []), ...(how ? [how] : [])];
				return parts.length ? parts.join(" · ") : undefined;
			},
		).addClass("is-scroll");
		contentEl.createDiv({
			cls: "ett-muted",
			text: "Tick a tag to put it on by hand, even if its filter doesn't match. The other tags keep following their filters.",
		});

		const buttons = new Setting(contentEl);
		if (hasHandTags(this.record)) buttons.addButton((b) => b.setButtonText("Clear changes by hand").onClick(() => void this.automatic()));
		buttons
			.addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
			.addButton((b) =>
				b
					.setButtonText("Save")
					.setCta()
					.onClick(() => void this.save()),
			);
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private async save(): Promise<void> {
		await this.plugin.setRecordTags(this.record, [...this.chosen]);
		this.close();
	}

	private async automatic(): Promise<void> {
		await this.plugin.setRecordTags(this.record, null);
		new Notice(this.record.tags.length ? "Filters decide this email's tags again." : "No filter matches this email; it's now Untagged.");
		this.close();
	}
}
