/** Elements with this class open or close a popover themselves, so clicking them doesn't count as "outside". */
export const POP_ANCHOR = "ett-pop-anchor";

/**
 * A panel that drops down under a button, like a menu that can hold anything.
 * Closes on a click outside it, on Escape, and when the page scrolls.
 */
export class Popover {
	readonly el: HTMLElement;
	private disposers: (() => void)[] = [];
	private closed = false;

	constructor(
		anchor: HTMLElement,
		cls: string,
		private onClose: () => void,
	) {
		const doc = anchor.doc;
		// Opened inside a dialog, clicks elsewhere in that dialog still close it; other dialogs (opened from inside) don't.
		const home = anchor.closest(".modal-container");
		const otherDialog = (el: Element | null | undefined) => {
			const modal = el?.closest(".modal-container");
			return !!modal && modal !== home;
		};
		this.el = doc.body.createDiv({ cls: `ett-popover ${cls}`, attr: { role: "dialog" } });
		this.place(anchor);
		const listen = <K extends keyof DocumentEventMap>(target: Document | Window, type: K, fn: (e: DocumentEventMap[K]) => void) => {
			target.addEventListener(type, fn as EventListener, true);
			this.disposers.push(() => target.removeEventListener(type, fn as EventListener, true));
		};
		listen(doc, "mousedown", (e) => {
			const t = e.target as HTMLElement | null;
			if (t && (this.el.contains(t) || t.closest(`.${POP_ANCHOR}`))) return;
			// Obsidian's own menus (opened from inside the popover) sit outside it.
			if (t?.closest(".menu") || otherDialog(t)) return;
			this.close();
		});
		listen(doc, "keydown", (e) => {
			// A menu or dialog opened from inside gets Escape first.
			if (e.key !== "Escape" || doc.querySelector(".menu") || [...doc.querySelectorAll(".modal-container")].some((m) => m !== home)) return;
			e.stopPropagation();
			this.close();
		});
		listen(doc, "scroll", (e) => {
			if (e.target instanceof Node && this.el.contains(e.target)) return;
			this.close();
		});
		listen(anchor.win, "resize", () => this.close());
		// A dialog opened from inside (e.g. Edit tag from a chip's menu) takes over: get out of its way.
		const observer = new MutationObserver((changes) => {
			if (changes.some((c) => [...c.addedNodes].some((n) => n.instanceOf(HTMLElement) && n.hasClass("modal-container")))) this.close();
		});
		observer.observe(doc.body, { childList: true });
		this.disposers.push(() => observer.disconnect());
	}

	/** Put the popover under the anchor, kept inside the window. */
	place(anchor: HTMLElement): void {
		const r = anchor.getBoundingClientRect();
		const win = anchor.win;
		const width = Math.min(this.el.offsetWidth || 320, win.innerWidth - 16);
		const left = Math.max(8, Math.min(r.left, win.innerWidth - width - 8));
		this.el.setCssProps({ "--ett-pop-top": `${Math.round(r.bottom + 6)}px`, "--ett-pop-left": `${Math.round(left)}px` });
	}

	get isOpen(): boolean {
		return !this.closed;
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		for (const d of this.disposers) d();
		this.el.remove();
		this.onClose();
	}
}
