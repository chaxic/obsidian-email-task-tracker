import { Modal, Setting } from "obsidian";
import type EmailTrackerPlugin from "../main";
import type { EmailRecord } from "../types";
import { closeOnLock } from "./lockGuard";
import { localIsoDate } from "../store/stats";

/**
 * Outlook search text for the original email: sender, subject and the day it arrived, so replies in
 * the same thread narrow to that day. Outlook can't search by time, so the time is named alongside.
 */
export function mailSearchQuery(r: Pick<EmailRecord, "from" | "subject" | "date">): string {
	const parts = [`from:${r.from}`];
	if (r.subject) parts.push(`subject:"${r.subject.replace(/"/g, "")}"`);
	parts.push(`received:${localIsoDate(new Date(r.date))}`);
	return parts.join(" ");
}

/** "10:07 AM", the time to look for among that day's results. */
export function mailTime(r: Pick<EmailRecord, "date">): string {
	return new Date(r.date).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

/**
 * Shows the search text for one email, selected for you to copy yourself. Used when copying it
 * on click isn't allowed.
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
		this.contentEl.createEl("p", { text: `Search for this text in Outlook, then pick the email from ${mailTime(this.record)}.` });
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
