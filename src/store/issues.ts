import type { Tag, TagNotes } from "../types";
import type { TaskInfo } from "../classify/tasks";
import { mean, median } from "./stats";

/** Tasks with no tag are counted here, so untagged work stays visible. */
export const NO_TAG = "__none__";

const DAY = 86_400_000;

export interface TagStat {
	/** A tag id, or NO_TAG. */
	tagId: string;
	label: string;
	tasks: TaskInfo[];
	open: number;
	/** Tasks first seen in the last 30 and 90 days: how often it recurs. */
	last30: number;
	last90: number;
	lastSeen: Date | null;
	resolved: number;
	medianResolveMs: number | null;
	meanResolveMs: number | null;
	/** Average time a task spent Waiting, across all its tasks. */
	meanWaitingMs: number | null;
	meanEmails: number;
	reopens: number;
	/** At least one note is linked to the tag or one of its tasks. */
	hasNote: boolean;
}

/** Tasks that have emails. */
export function realTasks(tasks: TaskInfo[]): TaskInfo[] {
	return tasks.filter((t) => t.state.emailCount > 0);
}

/** Time from the first email to Done, for resolved tasks. */
export function resolveMs(t: TaskInfo): number | null {
	const { opened, resolvedAt } = t.state;
	return opened && resolvedAt ? Math.max(0, resolvedAt.getTime() - opened.getTime()) : null;
}

/**
 * Per tag: how often its tasks recur, how long they take to resolve, and whether a
 * note exists. A task with several tags counts in each. Most tasks first.
 */
export function tagStats(tasks: TaskInfo[], tags: Tag[], tagNotes: TagNotes[], now: Date = new Date()): TagStat[] {
	const byTag = new Map<string, TaskInfo[]>();
	const known = new Set(tags.map((t) => t.id));
	for (const t of realTasks(tasks)) {
		const ids = t.tags.filter((id) => known.has(id));
		for (const id of ids.length ? ids : [NO_TAG]) {
			const list = byTag.get(id);
			if (list) list.push(t);
			else byTag.set(id, [t]);
		}
	}
	const out: TagStat[] = [];
	for (const [tagId, list] of byTag) {
		const tag = tags.find((t) => t.id === tagId);
		const resolveTimes = list.map(resolveMs).filter((v): v is number => v !== null);
		const opened = list.map((t) => t.state.opened?.getTime() ?? 0);
		const tagHasNote = tagNotes.some((n) => n.tagId === tagId && n.notes.length);
		out.push({
			tagId,
			label: tag?.name ?? "(No tag)",
			tasks: list,
			open: list.filter((t) => t.state.status !== "done").length,
			last30: opened.filter((o) => now.getTime() - o <= 30 * DAY).length,
			last90: opened.filter((o) => now.getTime() - o <= 90 * DAY).length,
			lastSeen: list.reduce<Date | null>((m, t) => (t.state.lastActivity && (!m || t.state.lastActivity > m) ? t.state.lastActivity : m), null),
			resolved: resolveTimes.length,
			medianResolveMs: median(resolveTimes),
			meanResolveMs: mean(resolveTimes),
			meanWaitingMs: mean(list.map((t) => t.state.timeInStatus.waiting)),
			meanEmails: mean(list.map((t) => t.state.emailCount)) ?? 0,
			reopens: list.reduce((n, t) => n + t.state.reopenCount, 0),
			hasNote: tagHasNote || list.some((t) => t.task.notes.length > 0),
		});
	}
	return out.sort((a, b) => b.tasks.length - a.tasks.length || a.label.localeCompare(b.label));
}
