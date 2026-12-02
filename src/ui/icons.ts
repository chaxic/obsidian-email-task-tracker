import { setIcon } from "obsidian";
import type { Tag, TaskStatus } from "../types";

export const TASK_ICON = "clipboard-check";

export const STATUS_LABEL: Record<TaskStatus, string> = { open: "Open", waiting: "Waiting", done: "Done" };

/** Status pill: colour always comes with its label, or with text that names the status. */
export function statusBadge(parent: HTMLElement, status: TaskStatus, text?: string): HTMLElement {
	const el = parent.createSpan({ cls: `ett-badge is-${status}` });
	el.createSpan({ cls: "ett-badge-dot" });
	el.createSpan({ text: text ?? STATUS_LABEL[status] });
	return el;
}

/** A tag: a plain grey chip. Tags have no colour; only categories do. A clickable one is a button, so the keyboard reaches it. */
export function tagPill(parent: HTMLElement, tag: Pick<Tag, "name">, onClick?: (e: MouseEvent) => void): HTMLElement {
	if (!onClick) return parent.createSpan({ cls: "ett-tag-pill", text: tag.name });
	const el = parent.createEl("button", { cls: "ett-tag-pill is-link", text: tag.name, attr: { type: "button" } });
	el.addEventListener("click", onClick);
	return el;
}

/** A category's colour, as a small dot. */
export function categoryDot(parent: HTMLElement, color: string): HTMLElement {
	const el = parent.createSpan({ cls: "ett-cat-dot" });
	el.setCssProps({ "--ett-cat-color": color });
	return el;
}

/** A category's icon, in its colour: used where a category is chosen or shown large. */
export function categoryIcon(parent: HTMLElement, color: string): HTMLElement {
	const el = parent.createSpan({ cls: "ett-cat-icon" });
	el.setCssProps({ "--ett-cat-color": color });
	setIcon(el, "folder");
	return el;
}

/** Chips you click to turn on and off; chosen ones show a tick. */
export function tagChoices(
	parent: HTMLElement,
	tags: Pick<Tag, "id" | "name">[],
	chosen: Iterable<string>,
	onChange: (ids: string[]) => void,
	hint?: (tag: Pick<Tag, "id" | "name">) => string | undefined,
	count?: (tag: Pick<Tag, "id" | "name">) => number,
): HTMLElement {
	const on = new Set(chosen);
	const wrap = parent.createDiv({ cls: "ett-tag-choices" });
	for (const t of tags) {
		const chip = wrap.createEl("button", { cls: "ett-tag-pill is-toggle", attr: { type: "button" } });
		const tick = chip.createSpan({ cls: "ett-pill-check" });
		chip.createSpan({ text: t.name });
		if (count) chip.createSpan({ cls: "ett-pill-count", text: String(count(t)) });
		const title = hint?.(t);
		if (title) chip.title = title;
		const draw = () => {
			const active = on.has(t.id);
			chip.toggleClass("is-on", active);
			chip.setAttr("aria-pressed", String(active));
			tick.empty();
			if (active) setIcon(tick, "check");
		};
		draw();
		chip.addEventListener("click", () => {
			if (on.has(t.id)) on.delete(t.id);
			else on.add(t.id);
			draw();
			onChange([...on]);
		});
	}
	return wrap;
}
