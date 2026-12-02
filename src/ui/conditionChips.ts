import { Menu, setIcon } from "obsidian";
import type { Condition, ConditionField, Strictness } from "../types";
import { addressIn, cleanFieldLabel } from "../classify/rules";

export const FIELD_NAMES: Record<ConditionField, string> = { subject: "Subject", from: "From", to: "To / Cc", body: "Body", any: "Anywhere" };

const STRICT_NAMES: Record<Strictness, string> = { loose: "Loose", exact: "Exact", field: "Label → value" };
const STRICT_HELP: Record<Strictness, string> = {
	loose: "Loose: the same letters and digits in order. Case, spacing and punctuation don't matter.",
	exact: "Exact: the same characters as a whole phrase, punctuation included. Only case and the amount of spacing don't matter.",
	field: "Label → value: a label and its whole value, such as a table row “Status | Active” or a line “Status: Active”. The same words in a sentence don't count.",
};

/**
 * Run `commit` when the box is left after a change, or on Enter. Not when focus moves to a
 * button: drawing the panel again then would swallow that button's click, and the button acts
 * on the typed text anyway.
 */
export function commitOnLeave(el: HTMLInputElement, commit: () => void): void {
	let changed = false;
	el.addEventListener("input", () => (changed = true));
	el.addEventListener("keydown", (e) => {
		if (e.key === "Enter") {
			e.preventDefault();
			el.blur();
		}
	});
	el.addEventListener("focusout", (e) => {
		if (!changed) return;
		if (e.relatedTarget instanceof HTMLElement && e.relatedTarget.closest("button, select")) return;
		changed = false;
		commit();
	});
}

/** Body, To and label/value conditions need text that isn't stored. */
export function checkedAtImport(c: Condition): boolean {
	return c.strict === "field" || c.field === "body" || c.field === "to";
}

export const IMPORT_ONLY_HELP = "Checked when an email is imported. Older emails can't be checked: their text isn't stored. Import them again to include them.";

/** Split "Status: Active" (or "Status Active") into a label and a value. */
export function splitField(text: string): { label: string; value: string } {
	const m = /^(.{1,60}?)\s*[:|=]\s*(.+)$/.exec(text.trim()) ?? /^(\S+)\s+(.+)$/.exec(text.trim());
	return m ? { label: m[1].trim(), value: m[2].trim() } : { label: text.trim(), value: "" };
}

/** A condition switched to another strictness, keeping what it looks for. */
export function withStrictness(c: Condition, strict: Strictness): Condition {
	if (strict === c.strict) return c;
	if (strict === "field") {
		const { label, value } = splitField(c.text);
		return { field: "body", strict, text: `${label}: ${value}`, label, value };
	}
	const text = c.strict === "field" ? `${c.label ?? ""} ${c.value ?? ""}`.trim() : c.text;
	return { field: c.field, strict, text };
}

/** How a condition reads in a sentence: "the subject mentions “ExampleDesk”". */
export function conditionSentence(c: Condition): string {
	if (c.strict === "field") return `the body's “${c.label ?? ""}” is “${c.value ?? ""}”`;
	const verb = c.strict === "exact" ? "contains exactly" : "mentions";
	switch (c.field) {
		case "subject":
			return `the subject ${verb} “${c.text}”`;
		case "from": {
			const address = c.strict === "exact" ? addressIn(c.text) : null;
			return address ? `it's from ${address}` : c.strict === "exact" ? `it's from “${c.text}”` : `the sender mentions “${c.text}”`;
		}
		case "to":
			return `To or Cc ${verb} “${c.text}”`;
		case "body":
			return `the body ${verb} “${c.text}”`;
		case "any":
			return `it ${verb} “${c.text}” anywhere`;
	}
}

/**
 * The conditions as editable rows: where to look, the text (or label and value), how strictly,
 * and a remove button. `onChange` runs after a change is complete (a pick, or leaving a box).
 */
export function renderConditionChips(parent: HTMLElement, conditions: Condition[], onChange: () => void): void {
	const list = parent.createDiv({ cls: "ett-conds" });
	conditions.forEach((c, i) => {
		const row = list.createDiv({ cls: `ett-cond ett-cond-${c.strict === "field" ? "field" : c.field}` });

		const field = row.createEl("select", { cls: "dropdown ett-cond-where", attr: { "aria-label": "Where to look" } });
		const choices: ConditionField[] = c.strict === "field" ? ["body"] : ["subject", "from", "to", "body", "any"];
		for (const f of choices) field.createEl("option", { value: f, text: FIELD_NAMES[f] });
		field.value = c.field;
		field.disabled = c.strict === "field";
		field.addEventListener("change", () => {
			conditions[i] = { ...c, field: field.value as ConditionField };
			onChange();
		});

		const text = row.createDiv({ cls: "ett-cond-text" });
		const input = (value: string, label: string, set: (v: string) => void, cls = "") => {
			const el = text.createEl("input", { type: "text", cls, value, attr: { "aria-label": label, spellcheck: "false" } });
			el.addEventListener("input", () => set(el.value));
			commitOnLeave(el, onChange);
			return el;
		};
		if (c.strict === "field") {
			input(c.label ?? "", "Label", (v) => {
				c.label = cleanFieldLabel(v);
				c.text = `${c.label}: ${c.value ?? ""}`;
			}, "ett-cond-label");
			text.createSpan({ cls: "ett-cond-eq", text: "=" });
			input(c.value ?? "", "Value", (v) => {
				c.value = v.trim();
				c.text = `${c.label ?? ""}: ${c.value}`;
			}, "ett-cond-value");
		} else input(c.text, "Text to find", (v) => (c.text = v.trim()));

		const strict = row.createDiv({ cls: "ett-seg", attr: { role: "group", "aria-label": "How strictly" } });
		const options: Strictness[] = c.field === "body" || c.strict === "field" ? ["loose", "exact", "field"] : ["loose", "exact"];
		for (const s of options) {
			const b = strict.createEl("button", { text: STRICT_NAMES[s], attr: { type: "button", "aria-pressed": String(s === c.strict), title: STRICT_HELP[s] } });
			b.toggleClass("is-active", s === c.strict);
			b.addEventListener("click", () => {
				conditions[i] = withStrictness(c, s);
				onChange();
			});
		}

		if (checkedAtImport(c)) {
			const note = row.createSpan({ cls: "ett-cond-import", attr: { "aria-label": IMPORT_ONLY_HELP, title: IMPORT_ONLY_HELP } });
			setIcon(note, "history");
		}
		const remove = row.createEl("button", { cls: "clickable-icon ett-cond-remove", attr: { type: "button", "aria-label": "Remove this condition" } });
		setIcon(remove, "x");
		remove.addEventListener("click", () => {
			conditions.splice(i, 1);
			onChange();
		});
	});
}

const SHORT_FIELD: Record<ConditionField, string> = { subject: "Subject", from: "From", to: "To", body: "Body", any: "Any" };

/** A condition in a few words: "ExampleDesk", "helpdesk@example.test" or "Status = Active". */
export function conditionShort(c: Condition): string {
	if (c.strict === "field") return `${c.label ?? ""} = ${c.value ?? ""}`;
	return (c.field === "from" && c.strict === "exact" ? addressIn(c.text) : null) ?? c.text;
}

/**
 * The conditions as compact chips: where it looks, the text, and how strictly. Clicking a chip
 * opens a menu to change where it looks or how strictly, edit it or remove it.
 */
export function renderConditionTokens(
	parent: HTMLElement,
	conditions: Condition[],
	onChange: () => void,
	onFocus?: (c: Condition) => void,
	onHover?: (c: Condition | null) => void,
): void {
	const list = parent.createDiv({ cls: "ett-tokens" });
	conditions.forEach((c, i) => {
		const chip = list.createDiv({ cls: `ett-token ett-cond-${c.strict === "field" ? "field" : c.field}` });
		const hint = onFocus ? "Click to show it in the email; ▾ or right-click to change it." : "Click to change.";
		const main = chip.createEl("button", { cls: "ett-token-main", attr: { type: "button", title: `${conditionSentence(c)}. ${STRICT_HELP[c.strict]} ${hint}` } });
		main.createSpan({ cls: "ett-token-where", text: SHORT_FIELD[c.field] });
		main.createSpan({ cls: "ett-token-text", text: conditionShort(c) });
		if (c.strict !== "field") main.createSpan({ cls: "ett-token-strict", text: c.strict });
		if (checkedAtImport(c)) setIcon(main.createSpan({ cls: "ett-token-import", attr: { title: IMPORT_ONLY_HELP } }), "history");
		const openMenu = (e: MouseEvent) => {
			const menu = new Menu();
			const set = (next: Condition) => {
				conditions[i] = next;
				onChange();
			};
			if (c.strict !== "field") {
				menu.addItem((it) => it.setTitle("Look in").setIsLabel(true));
				for (const f of ["subject", "from", "to", "body", "any"] as ConditionField[]) {
					menu.addItem((it) => it.setTitle(FIELD_NAMES[f]).setChecked(c.field === f).onClick(() => set({ ...c, field: f })));
				}
				menu.addSeparator();
			}
			menu.addItem((it) => it.setTitle("Match").setIsLabel(true));
			const options: Strictness[] = c.field === "body" || c.strict === "field" ? ["loose", "exact", "field"] : ["loose", "exact"];
			for (const s of options) menu.addItem((it) => it.setTitle(STRICT_NAMES[s]).setChecked(c.strict === s).onClick(() => set(withStrictness(c, s))));
			menu.addSeparator();
			menu.addItem((it) => it.setTitle("Edit…").setIcon("pencil").onClick(() => editInPlace(chip, c, onChange)));
			menu.addItem((it) => it.setTitle("Remove").setIcon("trash").onClick(() => {
				conditions.splice(i, 1);
				onChange();
			}));
			menu.showAtMouseEvent(e);
		};
		if (onHover) {
			chip.addEventListener("mouseenter", () => onHover(c));
			chip.addEventListener("mouseleave", () => onHover(null));
		}
		if (onFocus) {
			main.addEventListener("click", () => onFocus(c));
			const more = chip.createEl("button", { cls: "ett-token-x ett-token-more", attr: { type: "button", "aria-label": "Change this condition" } });
			setIcon(more, "chevron-down");
			more.addEventListener("click", openMenu);
		} else main.addEventListener("click", openMenu);
		chip.addEventListener("contextmenu", (e) => {
			e.preventDefault();
			openMenu(e);
		});
		const remove = chip.createEl("button", { cls: "ett-token-x", attr: { type: "button", "aria-label": "Remove this condition" } });
		setIcon(remove, "x");
		remove.addEventListener("click", () => {
			conditions.splice(i, 1);
			onChange();
		});
	});
}

/** Turn a chip into boxes to edit its text (or label and value) in place. */
function editInPlace(chip: HTMLElement, c: Condition, onChange: () => void): void {
	chip.empty();
	chip.addClass("is-editing");
	const box = (value: string, label: string, set: (v: string) => void) => {
		const el = chip.createEl("input", { type: "text", value, attr: { "aria-label": label, spellcheck: "false" } });
		el.addEventListener("input", () => set(el.value));
		el.addEventListener("keydown", (e) => {
			if (e.key === "Enter" || e.key === "Escape") {
				e.preventDefault();
				e.stopPropagation();
				el.blur();
			}
		});
		// Done when focus leaves the chip (moving between its two boxes doesn't count).
		el.addEventListener("focusout", (e) => {
			if (e.relatedTarget instanceof Node && chip.contains(e.relatedTarget)) return;
			onChange();
		});
		return el;
	};
	if (c.strict === "field") {
		const first = box(c.label ?? "", "Label", (v) => {
			c.label = cleanFieldLabel(v);
			c.text = `${c.label}: ${c.value ?? ""}`;
		});
		chip.createSpan({ cls: "ett-token-eq", text: "=" });
		box(c.value ?? "", "Value", (v) => {
			c.value = v.trim();
			c.text = `${c.label ?? ""}: ${c.value}`;
		});
		first.focus();
	} else box(c.text, "Text to find", (v) => (c.text = v.trim())).focus();
}
