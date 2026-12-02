import { Menu } from "obsidian";
import type { Category, DateGranularity, EmailRecord, PanelConfig, PanelType, Tag, TagNotes } from "../types";
import {
	UNCAT_KEY,
	countBy,
	countByBucket,
	countByDay,
	countByWeekdayHour,
	formatDuration,
	hasOverlap,
	localIsoDate,
	seriesKeysFor,
	topSenders,
	type Series,
} from "../store/stats";
import { byName, catKey, parseKey, tagKey, tagsOfCategory, ungroupedTags } from "../classify/engine";
import type { TaskInfo } from "../classify/tasks";
import { NO_TAG, realTasks, tagStats } from "../store/issues";
import { STATUS_LABEL } from "./icons";
import {
	CATEGORY_COLORS,
	OTHER_COLOR,
	STATUS_COLORS,
	UNCATEGORIZED_COLOR,
	overlapNote,
	renderCalendar,
	renderDonut,
	renderHeatmap,
	renderRankedBars,
	renderTimeChart,
	type TimeStyle,
} from "./charts";

export interface PanelContext {
	records: EmailRecord[];
	/** Every record, unfiltered: task status must not depend on the chosen period. */
	allRecords: EmailRecord[];
	tags: Tag[];
	categories: Category[];
	/** What's chosen in the page title: ALL_KEY, UNCAT_KEY or "cat:<id>". */
	selected: string;
	/** Tags filtered on, if any: charts then split by these tags. */
	tagFilter: string[];
	buckets: string[];
	granularity: DateGranularity;
	bucketLabel: (key: string) => string;
	rangeStart: Date;
	/** Drill down to a selection key ("cat:<id>" or "tag:<id>"). */
	onSelect: (key: string) => void;
	/** Tasks under the current selection (any status, any period). */
	tasks: TaskInfo[];
	tagNotes: TagNotes[];
	onSelectTask: (id: string) => void;
	/** Show the tasks with this tag (a tag id, or NO_TAG). */
	onSelectTaskTag: (tagId: string) => void;
}

interface PanelDef {
	label: string;
	/** What the chart shows, as a tooltip on its title so it doesn't take a line. */
	hint?: string;
	styles?: [string, string][];
	render(el: HTMLElement, ctx: PanelContext, style: string | undefined): void;
}

const OTHER_KEY = "__other__";

/** How many series a chart may show before the rest fold into "Other". */
const MAX_SERIES = CATEGORY_COLORS.length;

interface SeriesInfo {
	key: string;
	label: string;
	color: string;
}

/**
 * Chart colours for tags. Tags have no colour of their own, so each chart gives them palette
 * colours in name order, skipping colours already used by categories in the same chart.
 */
function tagSeries(tags: Tag[], used: string[] = []): SeriesInfo[] {
	const taken = new Set(used.map((c) => c.toLowerCase()));
	const free = CATEGORY_COLORS.filter((c) => !taken.has(c.toLowerCase()));
	const palette = free.length ? free : CATEGORY_COLORS;
	return byName(tags).map((t, i) => ({ key: tagKey(t.id), label: t.name, color: palette[i % palette.length] }));
}

/** What the selection splits into: categories and loose tags for everything, a category's tags, or the tag itself. */
function seriesCandidates(ctx: PanelContext): SeriesInfo[] {
	if (ctx.tagFilter.length) return tagSeries(ctx.tags.filter((t) => ctx.tagFilter.includes(t.id)));
	const sel = parseKey(ctx.selected);
	if (sel.kind === "all") {
		const cats = byName(ctx.categories).map((c) => ({ key: catKey(c.id), label: c.name, color: c.color }));
		return [...cats, ...tagSeries(ungroupedTags(ctx.tags, ctx.categories), cats.map((c) => c.color))];
	}
	if (sel.kind === "cat") {
		const cat = ctx.categories.find((c) => c.id === sel.id);
		return cat ? tagSeries(tagsOfCategory(ctx.tags, cat)) : [];
	}
	if (sel.kind === "tag") {
		const cat = ctx.categories.find((c) => c.tagIds.includes(sel.id));
		return tagSeries(ctx.tags.filter((t) => t.id === sel.id)).map((s) => ({ ...s, color: cat?.color ?? s.color }));
	}
	return [];
}

/** Series for the current selection: the busiest ones, then Other, then Untagged. */
function seriesInfo(ctx: PanelContext): { infos: SeriesInfo[]; keysOf: (r: EmailRecord) => string[] } {
	const filter = new Set(ctx.tagFilter);
	const raw = filter.size
		? (r: EmailRecord) => r.tags.filter((id) => filter.has(id)).map(tagKey)
		: (r: EmailRecord) => seriesKeysFor(r, ctx.selected, ctx.categories);
	const counts = countBy(ctx.records, raw);
	const shown = seriesCandidates(ctx)
		.sort((a, b) => (counts.get(b.key) ?? 0) - (counts.get(a.key) ?? 0) || a.label.localeCompare(b.label))
		.slice(0, MAX_SERIES - 1);
	const shownKeys = new Set(shown.map((s) => s.key));
	const keysOf = (r: EmailRecord) => [...new Set(raw(r).map((k) => (k === UNCAT_KEY || shownKeys.has(k) ? k : OTHER_KEY)))];
	const infos: SeriesInfo[] = [
		...shown,
		{ key: OTHER_KEY, label: "Other", color: OTHER_COLOR },
		{ key: UNCAT_KEY, label: "Untagged", color: UNCATEGORIZED_COLOR },
	];
	return { infos, keysOf };
}

function timeSeries(ctx: PanelContext): { series: Series[]; overlap: boolean } {
	const { infos, keysOf } = seriesInfo(ctx);
	const counts = countByBucket(ctx.records, ctx.buckets, ctx.granularity, keysOf);
	const series = infos
		.filter((i) => counts.get(i.key)?.some(Boolean))
		.map((i) => ({ ...i, values: counts.get(i.key)! }));
	return { series, overlap: hasOverlap(ctx.records, keysOf) };
}

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** Real tasks whose first email falls in the chosen period. */
function tasksInPeriod(ctx: PanelContext): TaskInfo[] {
	return realTasks(ctx.tasks).filter((t) => t.state.opened && t.state.opened >= ctx.rangeStart);
}

export const PANEL_TYPES: Record<PanelType, PanelDef> = {
	activity: {
		label: "Activity over time",
		styles: [
			["stacked", "Stacked bars"],
			["grouped", "Grouped bars"],
			["lines", "Lines"],
		],
		render(el, ctx, style) {
			const { series, overlap } = timeSeries(ctx);
			const chart = el.createDiv();
			renderTimeChart(chart, { buckets: ctx.buckets, bucketLabel: ctx.bucketLabel, series, style: (style ?? "stacked") as TimeStyle });
			if (overlap && (style ?? "stacked") === "stacked") overlapNote(el);
		},
	},
	share: {
		label: "Share by category and tag",
		styles: [
			["bars", "Ranked bars"],
			["donut", "Donut"],
		],
		render(el, ctx, style) {
			const { infos, keysOf } = seriesInfo(ctx);
			const counts = countBy(ctx.records, keysOf);
			const items = infos.map((i) => ({ ...i, value: counts.get(i.key) ?? 0 }));
			const chart = el.createDiv();
			if (style === "donut") {
				renderDonut(chart, items, ctx.records.length);
				if (hasOverlap(ctx.records, keysOf)) overlapNote(el);
			} else {
				renderRankedBars(
					chart,
					items
						.sort((a, b) => b.value - a.value)
						.map((i) => ({
							label: i.label,
							value: i.value,
							swatch: i.color,
							onClick:
								i.key !== ctx.selected && /^(cat|tag):/.test(i.key) && !ctx.tagFilter.some((id) => tagKey(id) === i.key)
									? () => ctx.onSelect(i.key)
									: undefined,
						})),
					ctx.records.length,
				);
			}
		},
	},
	matrix: {
		label: "Category × period heatmap",
		render(el, ctx) {
			const { series } = timeSeries(ctx);
			const every = Math.ceil(ctx.buckets.length / Math.max(1, Math.floor((el.clientWidth || 600) / 60)));
			renderHeatmap(el.createDiv(), {
				rows: series.map((s) => s.label),
				cols: ctx.buckets.map(ctx.bucketLabel),
				values: series.map((s) => s.values),
				colLabelEvery: every,
				rowLabelWidth: Math.min(160, 20 + Math.max(...series.map((s) => s.label.length), 4) * 6),
				cellTitle: (ri, ci, v) => `${series[ri].label} · ${ctx.bucketLabel(ctx.buckets[ci])} · ${v}`,
			});
		},
	},
	weekhour: {
		label: "Busiest days and hours",
		render(el, ctx) {
			const grid = countByWeekdayHour(ctx.records);
			renderHeatmap(el.createDiv(), {
				rows: WEEKDAYS,
				cols: Array.from({ length: 24 }, (_, h) => String(h).padStart(2, "0")),
				values: grid,
				colLabelEvery: 3,
				cellTitle: (ri, ci, v) => `${WEEKDAYS[ri]} ${String(ci).padStart(2, "0")}:00–${String(ci).padStart(2, "0")}:59 · ${v}`,
			});
		},
	},
	calendar: {
		label: "Calendar",
		render(el, ctx) {
			const now = new Date();
			const yearAgo = new Date(now.getFullYear() - 1, now.getMonth(), now.getDate() + 1);
			const from = ctx.rangeStart < yearAgo ? yearAgo : ctx.rangeStart;
			renderCalendar(el.createDiv(), countByDay(ctx.records), from, now, localIsoDate);
		},
	},
	senders: {
		label: "Top senders",
		styles: [
			["address", "By address"],
			["domain", "By domain"],
		],
		render(el, ctx, style) {
			const top = topSenders(ctx.records, style === "domain" ? "domain" : "address");
			renderRankedBars(el.createDiv(), top.map((t) => ({ label: t.label, value: t.count })), ctx.records.length);
		},
	},
	status: {
		label: "Tasks by status",
		hint: "Bars show emails per task in this period. Click a task to open it.",
		render(el, ctx) {
			const order = { open: 0, waiting: 1, done: 2 } as const;
			const inPeriod = new Set(ctx.records.map((r) => r.id));
			const rows = realTasks(ctx.tasks)
				.map((t) => ({ t, n: t.records.filter((r) => inPeriod.has(r.id)).length }))
				.sort((a, b) => order[a.t.state.status] - order[b.t.state.status] || b.n - a.n);
			if (!rows.length) {
				el.createDiv({ cls: "ett-empty", text: "No tasks here. Use “Make task” in an email’s ⋯ menu to start one." });
				return;
			}
			const counts = { open: 0, waiting: 0, done: 0 };
			for (const r of rows) counts[r.t.state.status]++;
			el.createDiv({
				cls: "ett-muted ett-chart-note",
				text: `${counts.open} open · ${counts.waiting} waiting · ${counts.done} done`,
			});
			renderRankedBars(
				el.createDiv(),
				rows.slice(0, 25).map(({ t, n }) => ({
					label: t.title,
					value: Math.max(n, 0.0001),
					barColor: STATUS_COLORS[t.state.status],
					valueText: `${STATUS_LABEL[t.state.status]} · ${n} email${n === 1 ? "" : "s"}`,
					onClick: () => ctx.onSelectTask(t.id),
				})),
			);
		},
	},
	issues: {
		label: "Recurring tags",
		hint: "Tasks started in this period, by tag. Click a tag to list its tasks.",
		render(el, ctx) {
			const tasks = tasksInPeriod(ctx);
			const stats = tagStats(tasks, ctx.tags, ctx.tagNotes);
			if (!stats.length) {
				el.createDiv({ cls: "ett-empty", text: "No tasks started in this period." });
				return;
			}
			const pain = stats.filter((s) => s.tagId !== NO_TAG && s.tasks.length > 1 && !s.hasNote);
			if (pain.length) el.createDiv({ cls: "ett-muted ett-chart-note", text: `⚠ ${pain.length} recurring with no note yet` });
			renderRankedBars(
				el.createDiv(),
				stats.map((s) => {
					const flag = s.tagId !== NO_TAG && s.tasks.length > 1 && !s.hasNote ? "⚠ " : "";
					const resolve = s.medianResolveMs !== null ? ` · median ${formatDuration(s.medianResolveMs)}` : "";
					return {
						label: `${flag}${s.label}`,
						value: s.tasks.length,
						valueText: `${s.tasks.length} task${s.tasks.length === 1 ? "" : "s"}${resolve} · ${s.open} open`,
						onClick: () => ctx.onSelectTaskTag(s.tagId),
					};
				}),
			);
		},
	},
	resolution: {
		label: "Time to resolve",
		hint: "Median time from first email to Done, slowest first. The longest are your pain points.",
		render(el, ctx) {
			const stats = tagStats(tasksInPeriod(ctx), ctx.tags, ctx.tagNotes).filter((s) => s.medianResolveMs !== null);
			if (!stats.length) {
				el.createDiv({ cls: "ett-empty", text: "No resolved tasks started in this period." });
				return;
			}
			renderRankedBars(
				el.createDiv(),
				stats
					.sort((a, b) => b.medianResolveMs! - a.medianResolveMs!)
					.map((s) => ({
						label: s.label,
						value: s.medianResolveMs!,
						valueText:
							`${formatDuration(s.medianResolveMs!)} (${s.resolved} resolved)` +
							(s.meanWaitingMs ? ` · ${formatDuration(s.meanWaitingMs)} waiting on avg` : "") +
							(s.reopens ? ` · ${s.reopens} reopened` : ""),
						onClick: () => ctx.onSelectTaskTag(s.tagId),
					})),
			);
		},
	},
	taskTrend: {
		label: "New tasks over time",
		styles: [
			["stacked", "Stacked bars"],
			["lines", "Lines"],
		],
		render(el, ctx, style) {
			const tasks = realTasks(ctx.tasks).filter((t) => t.state.opened);
			const stats = tagStats(tasks, ctx.tags, ctx.tagNotes).slice(0, MAX_SERIES);
			const known = new Set(ctx.tags.map((t) => t.id));
			const keysOf = (t: TaskInfo) => {
				const ids = t.tags.filter((id) => known.has(id));
				return ids.length ? ids : [NO_TAG];
			};
			const items = tasks.map((t) => ({ date: t.state.opened!.toISOString(), keys: keysOf(t) }));
			const counts = countByBucket(items, ctx.buckets, ctx.granularity, (i) => i.keys);
			const series = stats
				.map((s, i) => ({
					key: s.tagId,
					label: s.label,
					color: s.tagId === NO_TAG ? OTHER_COLOR : CATEGORY_COLORS[i % CATEGORY_COLORS.length],
					values: counts.get(s.tagId) ?? new Array<number>(ctx.buckets.length).fill(0),
				}))
				.filter((s) => s.values.some(Boolean));
			renderTimeChart(el.createDiv(), { buckets: ctx.buckets, bucketLabel: ctx.bucketLabel, series, style: (style ?? "stacked") as TimeStyle });
			if (tasks.some((t) => keysOf(t).length > 1) && (style ?? "stacked") === "stacked") overlapNote(el);
		},
	},
};

export function panelTitle(p: PanelConfig): string {
	const def = PANEL_TYPES[p.type];
	const style = def.styles?.find(([v]) => v === p.style)?.[1];
	return style && def.styles!.length > 1 ? `${def.label} · ${style}` : def.label;
}

export interface PanelActions {
	update(patch: Partial<PanelConfig>): void;
	move(delta: -1 | 1): void;
	remove(): void;
}

export function panelHint(p: PanelConfig): string | undefined {
	return PANEL_TYPES[p.type].hint;
}

export function openPanelMenu(evt: MouseEvent, p: PanelConfig, actions: PanelActions): void {
	const menu = new Menu();
	for (const [type, def] of Object.entries(PANEL_TYPES) as [PanelType, PanelDef][]) {
		menu.addItem((i) =>
			i
				.setTitle(def.label)
				.setChecked(p.type === type)
				.onClick(() => actions.update({ type, style: def.styles?.[0]?.[0] })),
		);
	}
	const styles = PANEL_TYPES[p.type].styles;
	if (styles) {
		menu.addSeparator();
		for (const [value, label] of styles) {
			menu.addItem((i) => i.setTitle(label).setChecked((p.style ?? styles[0][0]) === value).onClick(() => actions.update({ style: value })));
		}
	}
	menu.addSeparator();
	menu.addItem((i) =>
		i
			.setTitle(p.width === "full" ? "Half width" : "Full width")
			.setIcon(p.width === "full" ? "minimize-2" : "maximize-2")
			.onClick(() => actions.update({ width: p.width === "full" ? "half" : "full" })),
	);
	menu.addItem((i) => i.setTitle("Move up").setIcon("arrow-up").onClick(() => actions.move(-1)));
	menu.addItem((i) => i.setTitle("Move down").setIcon("arrow-down").onClick(() => actions.move(1)));
	menu.addItem((i) => i.setTitle("Hide chart").setIcon("eye-off").onClick(() => actions.update({ hidden: true })));
	menu.addItem((i) => i.setTitle("Remove chart").setIcon("trash-2").onClick(() => actions.remove()));
	menu.showAtMouseEvent(evt);
}
