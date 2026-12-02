import type { Category, EmailRecord, Tag, Task, TaskSettings } from "../types";
import { defaultTaskSettings } from "../types";
import { categoriesOfRecord, tagsOfRecord } from "../classify/engine";
import { buildTaskIndex, rulesFor, signalFor } from "../classify/tasks";

const COLUMNS = ["date", "tags", "categories", "from", "subject", "task", "task_status", "signal", "matched_keywords", "message_id"];

export function toCsv(
	records: EmailRecord[],
	tags: Tag[],
	categories: Category[],
	tasks: Task[] = [],
	settings: TaskSettings = defaultTaskSettings(),
): string {
	const index = buildTaskIndex(tasks, records, settings);
	const rows = records.map((r) => {
		const mine = index.ofRecord.get(r.id) ?? [];
		const sig = mine.length ? signalFor(r, rulesFor(mine[0].effective, settings), mine[0].effective.statusFields) : null;
		return [
			r.date,
			tagsOfRecord(tags, r)
				.map((t) => t.name)
				.join("; "),
			categoriesOfRecord(categories, r)
				.map((c) => c.name)
				.join("; "),
			r.from,
			r.subject ?? "",
			mine.map((t) => t.title).join("; "),
			mine.map((t) => (mine.length > 1 ? `${t.title}: ${t.state.status}` : t.state.status)).join("; "),
			sig ? `${sig.status} (${sig.phrase})` : "",
			r.matchedKeywords.join("; "),
			r.messageId ?? "",
		];
	});
	return [COLUMNS, ...rows].map((row) => row.map(cell).join(",")).join("\r\n");
}

function cell(value: string): string {
	// Prefix formula-looking values so spreadsheet apps don't execute them.
	const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
	return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
