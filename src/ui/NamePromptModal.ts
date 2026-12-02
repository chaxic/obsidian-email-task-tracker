import { Modal, Setting, type App } from "obsidian";

/** Ask for a short name, e.g. for a chart preset. */
export class NamePromptModal extends Modal {
	constructor(
		app: App,
		private heading: string,
		private initial: string,
		private submitLabel: string,
		private onSubmit: (name: string) => void,
	) {
		super(app);
	}

	onOpen(): void {
		this.titleEl.setText(this.heading);
		let value = this.initial;
		const submit = () => {
			const v = value.trim();
			if (!v) return;
			this.close();
			this.onSubmit(v.slice(0, 60));
		};
		new Setting(this.contentEl).setName("Name").addText((t) => {
			t.setValue(value).onChange((v) => (value = v));
			t.inputEl.addClass("ett-wide-input");
			t.inputEl.addEventListener("keydown", (e) => {
				if (e.key === "Enter") {
					e.preventDefault();
					submit();
				}
			});
			window.setTimeout(() => t.inputEl.select(), 0);
		});
		new Setting(this.contentEl)
			.addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
			.addButton((b) => b.setButtonText(this.submitLabel).setCta().onClick(submit));
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
