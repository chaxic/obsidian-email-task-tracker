import { emptyRule, type EmailRecord, type Task, type TaskSettings } from "../types";
import { hasConditions, matchesFlexibly } from "./rules";
import { displayKey, labelAnchor, splitIdKey, withoutIds, type IdLabel } from "./taskIds";
import { currentKeys, filterTakes, idText, newTask, templateLabels, threadSubjectTitle } from "./tasks";

const MAX_TITLE = 200;

export interface SpawnResult {
	/** New tasks, each with `parentId` set to its template. */
	created: Task[];
	/** Tasks you made before the template that track one of its IDs: they join it. */
	adopted: { task: Task; parent: Task }[];
}

/** "ExampleDesk 10482 · Report not updating": the ID, then the subject without it. */
export function templateTaskTitle(display: string, subject: string | null, labels: IdLabel[]): string {
	const rest = subject ? withoutIds(threadSubjectTitle(subject), labels) : "";
	return (rest ? `${display} · ${rest}` : display).slice(0, MAX_TITLE);
}

/**
 * What a template's task for an ID looks for and is called. With an ID spec, the label may be a
 * long prefix such as "[EXTERNAL] ExampleDesk:", so the task looks for its last word and the ID
 * ("ExampleDesk 10482") and is named after the template: "ExampleDesk 10482 · Report not updating".
 */
export function templateChild(template: Task, labels: IdLabel[], key: string, subject: string | null): { match: string; title: string } {
	const spec = template.template?.idSpec;
	if (!spec) {
		const display = displayKey(labels, key);
		return { match: display, title: templateTaskTitle(display, subject, labels) };
	}
	const { value } = splitIdKey(key);
	const anchor = labelAnchor(spec.label);
	const match = anchor ? `${anchor} ${value}` : value;
	const name = template.title.trim() || anchor;
	const strip: IdLabel[] = anchor ? [...labels, { ...spec, label: anchor }] : labels;
	return { match, title: templateTaskTitle(name ? `${name} ${value}` : value, subject, strip) };
}

/** Has the template been told not to start a task for this ID again? */
function skipped(template: Task, key: string): boolean {
	const text = idText(key);
	return (template.template?.skipped ?? []).some((term) => matchesFlexibly(text, term));
}

/**
 * Tasks the templates start: for each email a template's filter matched (its `taskHits`), the
 * email's first ID for the template's labels gets a task of its own, unless a task already
 * tracks that ID. A task without a template that does is adopted instead; one in another
 * template is left there (the first template wins). Nothing passed in is changed.
 *
 * `onlyTemplates` limits which templates run, e.g. the one just saved.
 */
export function spawnTemplateTasks(
	tasks: Task[],
	records: EmailRecord[],
	settings: TaskSettings,
	now: Date = new Date(),
	onlyTemplates?: Task[],
): SpawnResult {
	const templates = (onlyTemplates ?? tasks).filter((t) => t.template && hasConditions(t.rule));
	const all = tasks.filter((t) => !t.template);
	const created: Task[] = [];
	const adopted: SpawnResult["adopted"] = [];
	const adoptedIds = new Set<string>();
	// Oldest first, so a task is named after the email that started it.
	const sorted = [...records].sort((a, b) => a.date.localeCompare(b.date));
	for (const template of templates) {
		const labels = templateLabels(template, settings);
		if (!labels.length) continue;
		for (const r of sorted) {
			if (!filterTakes(template, r)) continue;
			const key = currentKeys(r, labels)[0];
			if (!key || skipped(template, key)) continue;
			const text = idText(key);
			const owner = all.find((t) => t.rule.anyOf.some((term) => matchesFlexibly(text, term)));
			if (owner) {
				if (!owner.parentId && !adoptedIds.has(owner.id) && !created.includes(owner)) {
					adoptedIds.add(owner.id);
					adopted.push({ task: owner, parent: template });
				}
				continue;
			}
			const child = templateChild(template, labels, key, r.subject);
			const task = newTask(child.title, now, {
				rule: { ...emptyRule(), anyOf: [child.match] },
				parentId: template.id,
			});
			all.push(task);
			created.push(task);
		}
	}
	return { created, adopted };
}

/** A new task in a template drafted from one email: the email's ID for the template's labels, holding the email. */
export function taskInTemplate(record: EmailRecord, template: Task, settings: TaskSettings, now: Date = new Date()): Task {
	const labels = templateLabels(template, settings);
	const key = currentKeys(record, labels)[0];
	const child = key ? templateChild(template, labels, key, record.subject) : null;
	const title = child ? child.title : record.subject ? threadSubjectTitle(record.subject) : "";
	return newTask(title || "New task", now, {
		rule: { ...emptyRule(), anyOf: child ? [child.match] : [] },
		include: [record.id],
		parentId: template.id,
	});
}

/** One ID of a per-ID task, without the task's name: "10482 · Report not updating". */
export function idTitle(child: Task, parent: Task): string {
	const title = child.title || "Untitled";
	const name = parent.title.trim();
	return name && title.toLowerCase().startsWith(`${name.toLowerCase()} `) ? title.slice(name.length + 1) : title;
}
