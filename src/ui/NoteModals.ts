import { SuggestModal, prepareFuzzySearch, setIcon, type TFile } from "obsidian";
import type EmailTrackerPlugin from "../main";
import { closeOnLock } from "./lockGuard";

type NoteChoice = { kind: "create"; name: string } | { kind: "file"; file: TFile };

const MAX_RESULTS = 50;

/**
 * One picker for notes: type a name to create a note from the template, or pick an
 * existing note to link it.
 */
export class NoteSuggestModal extends SuggestModal<NoteChoice> {
	constructor(
		private plugin: EmailTrackerPlugin,
		private initial: string,
		private onCreate: (name: string) => void,
		private onLink: (file: TFile) => void,
	) {
		super(plugin.app);
		const folder = plugin.settings.noteFolder || "the vault root";
		this.setPlaceholder("Name a new note, or find one to link");
		this.setInstructions([
			{ command: "↵", purpose: "create or link" },
			{ command: "", purpose: `New notes go in ${folder}` },
		]);
	}

	onOpen(): void {
		closeOnLock(this, this.plugin);
		void super.onOpen();
		this.inputEl.value = this.initial;
		this.inputEl.select();
		// Show suggestions for the prefilled name straight away.
		this.inputEl.dispatchEvent(new Event("input"));
	}

	getSuggestions(query: string): NoteChoice[] {
		const q = query.trim();
		const files = this.app.vault.getMarkdownFiles();
		let matches: TFile[];
		if (!q) {
			matches = [...files].sort((a, b) => b.stat.mtime - a.stat.mtime);
		} else {
			const search = prepareFuzzySearch(q);
			matches = files
				.map((file) => ({ file, score: search(file.path)?.score }))
				.filter((m): m is { file: TFile; score: number } => m.score !== undefined)
				.sort((a, b) => b.score - a.score)
				.map((m) => m.file);
		}
		const exact = matches.some((f) => f.basename.toLowerCase() === q.toLowerCase());
		const out: NoteChoice[] = q && !exact ? [{ kind: "create", name: q }] : [];
		return [...out, ...matches.slice(0, MAX_RESULTS).map((file) => ({ kind: "file" as const, file }))];
	}

	renderSuggestion(c: NoteChoice, el: HTMLElement): void {
		el.addClass("ett-note-suggestion");
		setIcon(el.createSpan({ cls: "ett-note-icon" }), c.kind === "create" ? "file-plus" : "file-text");
		const text = el.createDiv();
		if (c.kind === "create") {
			text.createDiv({ text: `Create “${c.name}”` });
			text.createDiv({ cls: "ett-muted", text: "New note from your template, linked to this task" });
		} else {
			text.createDiv({ text: c.file.basename });
			if (c.file.parent && c.file.parent.path !== "/") text.createDiv({ cls: "ett-muted", text: c.file.parent.path });
		}
	}

	onChooseSuggestion(c: NoteChoice): void {
		if (c.kind === "create") this.onCreate(c.name);
		else this.onLink(c.file);
	}
}
