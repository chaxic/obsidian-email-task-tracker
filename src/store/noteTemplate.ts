/**
 * Filling the note template. Task names can come from an email's subject, so every value is
 * escaped as plain Markdown text: a subject such as `![](https://…)` or `<img src=…>` must
 * show as text, never become an image Obsidian would load, a link or HTML.
 */

/** The template's placeholders. {{issue}}, {{tag}} and {{category}} are older names for {{tags}}. */
export interface NoteValues {
	title: string;
	task: string;
	tags: string;
	date: string;
}

/** `text` as inline Markdown that renders as itself: punctuation that Markdown or HTML acts on is backslash-escaped. */
export function escapeMarkdownInline(text: string): string {
	return text.replace(/\r\n?|\n/g, " ").replace(/[\\`*_[\]()<>!#|~=$%^{}]/g, "\\$&");
}

/** The template with each placeholder replaced by its escaped value, in one pass (values are never expanded again). */
export function fillNoteTemplate(template: string, values: NoteValues): string {
	const map: Record<string, string> = {
		title: values.title,
		task: values.task,
		tags: values.tags,
		issue: values.tags,
		tag: values.tags,
		category: values.tags,
		date: values.date,
	};
	return template.replace(/\{\{\s*(title|task|tags|issue|tag|category|date)\s*\}\}/g, (_, k: string) => escapeMarkdownInline(map[k] ?? ""));
}
