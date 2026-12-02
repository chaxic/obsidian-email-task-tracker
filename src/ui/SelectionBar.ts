import { setIcon } from "obsidian";

export interface BarAction {
	label: string;
	icon: string;
	/** What it does, for the tooltip. */
	title: string;
	run: (button: HTMLElement) => void;
}

/**
 * A small bar next to highlighted email text, offering where it can go. Clicking keeps the
 * highlight (the bar never takes focus), so an action can still read it.
 */
export class SelectionBar {
	private el: HTMLElement | null = null;

	/** `host` is the positioned element the bar sits in (the dialog). */
	constructor(private host: HTMLElement) {}

	show(rect: DOMRect, actions: BarAction[]): void {
		this.hide();
		if (!actions.length) return;
		const bar = this.host.createDiv({ cls: "ett-sel-bar", attr: { role: "toolbar", "aria-label": "Use the highlighted text" } });
		bar.addEventListener("mousedown", (e) => e.preventDefault());
		for (const a of actions) {
			const b = bar.createEl("button", { cls: "ett-sel-btn", attr: { type: "button", title: a.title, "aria-label": a.title } });
			setIcon(b.createSpan({ cls: "ett-sel-icon" }), a.icon);
			if (a.label) b.createSpan({ text: a.label });
			b.addEventListener("click", () => {
				a.run(b);
				this.hide();
			});
		}
		// Above the highlight, or below it when there's no room; kept inside the dialog.
		const box = this.host.getBoundingClientRect();
		const width = bar.offsetWidth;
		const height = bar.offsetHeight;
		const above = rect.top - box.top - height - 6;
		const top = above >= 4 ? above : rect.bottom - box.top + 6;
		const left = Math.max(4, Math.min(rect.left - box.left + rect.width / 2 - width / 2, box.width - width - 4));
		bar.setCssProps({ "--ett-sel-top": `${Math.round(top)}px`, "--ett-sel-left": `${Math.round(left)}px` });
		this.el = bar;
	}

	hide(): void {
		this.el?.remove();
		this.el = null;
	}
}
