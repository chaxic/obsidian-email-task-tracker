import { Menu, Notice } from "obsidian";
import type EmailTrackerPlugin from "../main";
import type { Category, Tag } from "../types";
import { byName } from "../classify/engine";
import { CategoryModal } from "./CategoryModal";
import { ConfirmModal } from "./ConfirmModal";
import { TagModal } from "./TagModal";

export function confirmDeleteTag(plugin: EmailTrackerPlugin, tag: Tag, after?: () => void): void {
	new ConfirmModal(
		plugin.app,
		`Delete tag "${tag.name}"?`,
		"Emails and tasks stay tracked but lose this tag. It's also removed from every category, and notes linked to it are unlinked.",
		"Delete",
		async () => {
			await plugin.deleteTag(tag.id);
			new Notice(`Deleted "${tag.name}".`);
			after?.();
		},
	).open();
}

export function confirmDeleteCategory(plugin: EmailTrackerPlugin, cat: Category, after?: () => void): void {
	new ConfirmModal(
		plugin.app,
		`Delete category "${cat.name}"?`,
		"Only the grouping goes. Its tags, and the emails that have them, stay as they are.",
		"Delete",
		async () => {
			await plugin.deleteCategory(cat.id);
			new Notice(`Deleted "${cat.name}".`);
			after?.();
		},
	).open();
}

/** Right-click menu for a tag. `categoryId` is the category it's shown under, if any. */
export function openTagMenu(evt: MouseEvent, plugin: EmailTrackerPlugin, tag: Tag, categoryId: string | null): void {
	const menu = new Menu();
	menu.addItem((i) => i.setTitle("Edit tag").setIcon("pencil").onClick(() => new TagModal(plugin, { tag }).open()));
	const shownIn = categoryId ? plugin.categories.find((c) => c.id === categoryId) : undefined;
	if (shownIn) {
		menu.addItem((i) =>
			i
				.setTitle(`Remove from "${shownIn.name}"`)
				.setIcon("unlink")
				.onClick(() => void plugin.setTagInCategory(tag.id, shownIn.id, false)),
		);
	}
	const others = byName(plugin.categories.filter((c) => !c.tagIds.includes(tag.id)));
	if (others.length) {
		menu.addSeparator();
		for (const c of others) {
			menu.addItem((i) =>
				i
					.setTitle(`Add to "${c.name}"`)
					.setIcon("folder-plus")
					.onClick(() => void plugin.setTagInCategory(tag.id, c.id, true)),
			);
		}
	}
	menu.addSeparator();
	menu.addItem((i) => i.setTitle("Delete tag").setIcon("trash-2").onClick(() => confirmDeleteTag(plugin, tag)));
	menu.showAtMouseEvent(evt);
}

export function openCategoryMenu(evt: MouseEvent, plugin: EmailTrackerPlugin, cat: Category): Menu {
	const menu = new Menu();
	menu.addItem((i) => i.setTitle("Edit category").setIcon("pencil").onClick(() => new CategoryModal(plugin, { category: cat }).open()));
	menu.addItem((i) => i.setTitle("New tag in this category").setIcon("tag").onClick(() => new TagModal(plugin, { categoryId: cat.id }).open()));
	menu.addSeparator();
	menu.addItem((i) => i.setTitle("Delete category").setIcon("trash-2").onClick(() => confirmDeleteCategory(plugin, cat)));
	menu.showAtMouseEvent(evt);
	return menu;
}
