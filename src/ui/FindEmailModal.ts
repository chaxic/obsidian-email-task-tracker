import { Modal, Setting } from "obsidian";
import type EmailTrackerPlugin from "../main";
import type { EmailRecord } from "../types";
import { closeOnLock } from "./lockGuard";

/** Search text that finds the original email in Outlook or Gmail. */
export function mailSearchQuery(r: Pick<EmailRecord, "from" | "subject">): string {
	return r.subject ? `from:${r.from} subject:"${r.subject.replace(/"/g, "")}"` : `from:${r.from}`;
}

/**
 * Shows the search text for one email. The plugin never touches the clipboard:
 * the text is selected for you to copy yourself.
 */
export class FindEmailModal extends Modal {
	constructor(
		private plugin: EmailTrackerPlugin,
		private record: EmailRecord,
	) {
		super(plugin.app);
	}

	onOpen(): void {
		closeOnLock(this, this.plugin);
		this.titleEl.setText("Find this email");
		this.contentEl.createEl("p", { text: "Search for this text in Outlook or Gmail." });
		const field = this.contentEl.createEl("input", {
			type: "text",
			cls: "ett-find-query",
			attr: { readonly: "true", spellcheck: "false", "aria-label": "Search text" },
		});
		field.value = mailSearchQuery(this.record);
		field.addEventListener("focus", () => field.select());
		new Setting(this.contentEl).addButton((b) =>
			b
				.setButtonText("Done")
				.setCta()
				.onClick(() => this.close()),
		);
		window.setTimeout(() => field.focus(), 0);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
