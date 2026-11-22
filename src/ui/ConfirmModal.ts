import { App, Modal, Setting } from "obsidian";

export class ConfirmModal extends Modal {
	constructor(
		app: App,
		private heading: string,
		private message: string,
		private confirmText: string,
		private onConfirm: () => void | Promise<void>,
		/** Red button for actions that delete or are hard to undo; false gives a normal primary button. */
		private destructive = true,
	) {
		super(app);
	}

	onOpen(): void {
		this.titleEl.setText(this.heading);
		this.contentEl.createEl("p", { text: this.message });
		new Setting(this.contentEl)
			.addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
			.addButton((b) => {
				b.setButtonText(this.confirmText).onClick(async () => {
					this.close();
					await this.onConfirm();
				});
				if (this.destructive) b.setDestructive();
				else b.setCta();
			});
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
