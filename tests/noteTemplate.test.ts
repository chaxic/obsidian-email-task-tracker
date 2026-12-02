import { describe, expect, it } from "vitest";
import { escapeMarkdownInline, fillNoteTemplate } from "../src/store/noteTemplate";

const values = (task: string, tags = "Helpdesk") => ({ title: "Note", task, tags, date: "2026-11-01" });

describe("note template", () => {
	it("fills every placeholder, old names included", () => {
		const out = fillNoteTemplate("{{title}}|{{ task }}|{{tags}}|{{issue}}|{{tag}}|{{category}}|{{date}}", values("Report", "Sync"));
		expect(out).toBe("Note|Report|Sync|Sync|Sync|Sync|2026-11-01");
	});

	it("keeps a task named after an email subject from adding an image, HTML or a link", () => {
		const image = fillNoteTemplate("Task: {{task}}", values("![](https://x.example/p.png)"));
		expect(image).toBe("Task: \\!\\[\\]\\(https://x.example/p.png\\)");
		const html = fillNoteTemplate("{{task}}", values('<img src="https://x.example/p.png">'));
		expect(html).not.toMatch(/(^|[^\\])</);
		const wiki = fillNoteTemplate("{{task}}", values("[[Secret note]]"));
		expect(wiki).toBe("\\[\\[Secret note\\]\\]");
	});

	it("never expands a placeholder that's inside a value", () => {
		expect(fillNoteTemplate("{{task}}", values("{{tags}}", "Sync"))).toBe("\\{\\{tags\\}\\}");
	});

	it("puts a value on one line", () => {
		expect(escapeMarkdownInline("a\n# heading\r\nb")).toBe("a \\# heading b");
	});
});
