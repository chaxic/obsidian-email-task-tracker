import { App, Modal, Setting } from "obsidian";

/** Shows a new recovery key once. It is never stored in readable form. */
export class RecoveryKeyModal extends Modal {
	constructor(app: App, private recoveryKey: string) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		this.titleEl.setText("Your recovery key");
		contentEl.createEl("p", {
			text:
				"If you forget your passphrase, this key unlocks your tracker and lets you set a new one. " +
				"It's shown only now. Type it into your password manager or write it down, and keep it away from this computer.",
		});
		contentEl.createDiv({ cls: "ett-recovery-key", text: this.recoveryKey });
		contentEl.createEl("p", {
			cls: "ett-muted",
			text:
				"Anyone with this key can unlock your tracker. If you lose both the key and your passphrase, the data can't be recovered. " +
				"Avoid copying it if Windows clipboard history or clipboard sync is on.",
		});

		let done!: import("obsidian").ButtonComponent;
		const confirm = contentEl.createEl("label", { cls: "ett-parent-option ett-confirm" });
		const box = confirm.createEl("input", { type: "checkbox" });
		confirm.createSpan({ text: "I've stored my recovery key safely" });
		box.addEventListener("change", () => {
			done.setDisabled(!box.checked);
		});

		new Setting(contentEl).addButton((b) => {
			done = b;
			b.setButtonText("Done")
				.setCta()
				.setDisabled(true)
				.onClick(() => this.close());
		});
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
