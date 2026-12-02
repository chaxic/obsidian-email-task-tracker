import { FuzzySuggestModal } from "obsidian";
import type EmailTrackerPlugin from "../main";
import type { EmailRecord, Task } from "../types";
import { buildTaskIndex, type TaskInfo } from "../classify/tasks";
import { closeOnLock } from "./lockGuard";

type Choice = { kind: "new" } | { kind: "template"; template: Task } | { kind: "task"; task: TaskInfo };

/** Put one email on a task it isn't on yet, or (first in the list) make a new task from it. */
export class TaskPickerModal extends FuzzySuggestModal<Choice> {
	private choices: Choice[];

	constructor(
		private plugin: EmailTrackerPlugin,
		private record: EmailRecord,
		/** Opens the editor for a new task from this email, in a template if one is given. */
		private makeTask: (template?: Task) => void,
	) {
		super(plugin.app);
		const index = buildTaskIndex(plugin.store.tasks, plugin.store.records, plugin.store.taskSettings);
		const current = new Set((index.ofRecord.get(record.id) ?? []).map((t) => t.id));
		const tasks = index.tasks
			.filter((t) => !current.has(t.id))
			.sort((a, b) => (b.state.lastActivity?.getTime() ?? 0) - (a.state.lastActivity?.getTime() ?? 0));
		const templates = index.templates.map((t) => ({ kind: "template" as const, template: t.task }));
		this.choices = [{ kind: "new" }, ...templates, ...tasks.map((task) => ({ kind: "task" as const, task }))];
		this.setPlaceholder("Add this email to a task");
	}

	onOpen(): void {
		closeOnLock(this, this.plugin);
		void super.onOpen();
	}

	getItems(): Choice[] {
		return this.choices;
	}

	getItemText(c: Choice): string {
		if (c.kind === "new") return "Make task from this email…";
		if (c.kind === "template") return `New ID of “${c.template.title || "Untitled"}”…`;
		return c.task.parent ? `${c.task.title} (${c.task.parent.title})` : c.task.title;
	}

	onChooseItem(c: Choice): void {
		if (c.kind === "new") this.makeTask();
		else if (c.kind === "template") this.makeTask(c.template);
		else void this.plugin.addRecordToTask(this.record, c.task.id);
	}
}
