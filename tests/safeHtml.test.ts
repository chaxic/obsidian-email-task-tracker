import { describe, expect, it } from "vitest";
import { adaptColor, contrast, parseDeclarations, parseRules, readableOn, ruleMatches, safeColor, sheetStyle, shownColors, type PathNode } from "../src/ui/safeHtml";
import { htmlFromRtf } from "../src/ingest/rtf";

describe("safeColor", () => {
	it("accepts only plain colours, as #rrggbb", () => {
		expect(safeColor("#E38A1E")).toBe("#e38a1e");
		expect(safeColor("#fff")).toBe("#ffffff");
		expect(safeColor("rgb(31, 58, 110)")).toBe("#1f3a6e");
		expect(safeColor("White")).toBe("#ffffff");
		for (const bad of ["url(https://x.test/a.png)", "var(--x)", "expression(alert(1))", "#12", "rgba(0,0,0,0)", ""]) expect(safeColor(bad)).toBeNull();
	});
});

/** A fake element path, innermost given last: node("table.job", "td.lbl"). */
function node(...specs: string[]): PathNode {
	let parent: PathNode | null = null;
	for (const spec of specs) {
		const [tag, ...classes] = spec.split(".");
		parent = { tag, id: "", classes, parent };
	}
	return parent!;
}

const SHEET = `
	body { font-family: Verdana, Tahoma, sans-serif; font-size: 10pt; color: #1f3a8a; }
	.job td { font-family: Arial, sans-serif; font-size: 9pt; padding: 3px 6px; border-bottom: 1px solid #d0d7e2; }
	.job td.lbl { background: #1f3a6e; color: #ffffff; font-weight: bold; width: 90px; white-space: nowrap; }
	td { color: #ff0000; }
	a:hover { color: red; }
	.hero { background: url(https://tracker.test/p.gif) #000; }
	@media (max-width: 600px) { .lbl { display: none; } }
	@import url(https://tracker.test/x.css);`;

describe("email style sheet", () => {
	const rules = parseRules(SHEET);

	it("matches rules through ancestors, most specific last", () => {
		const lbl = sheetStyle(rules, node("html", "body", "table.job", "tr", "td.lbl"));
		expect(lbl).toMatchObject({ bg: "#1f3a6e", fg: "#ffffff", bold: true, width: "90px", nowrap: true, fontFamily: "Arial, sans-serif", fontSize: "12px", padding: "3px 6px 3px 6px", border: true });
		const plain = sheetStyle(rules, node("html", "body", "table.job", "tr", "td"));
		expect(plain.fg).toBe("#ff0000");
		expect(plain.bg).toBeUndefined();
		expect(sheetStyle(rules, node("html", "body", "table", "tr", "td")).fontFamily).toBeUndefined();
		expect(sheetStyle(rules, node("html", "body"))).toMatchObject({ fontFamily: "Verdana, Tahoma, sans-serif", fontSize: "13.3px", fg: "#1f3a8a" });
	});

	it("drops pseudo-classes, @-rules and anything with url()", () => {
		expect(rules.some((r) => r.chain.some((c) => c.classes.includes("hero")))).toBe(false);
		expect(sheetStyle(rules, node("body", "a")).fg).toBeUndefined();
		// Outside a .job table, a .lbl cell only gets the plain td rule; the @media rule is gone.
		expect(sheetStyle(rules, node("body", "td.lbl"))).toEqual({ fg: "#ff0000" });
		expect(rules.some((r) => ruleMatches(r, node("body", "span.lbl")))).toBe(false);
	});
});

describe("parseDeclarations", () => {
	it("keeps only vetted values", () => {
		expect(parseDeclarations("background:#e38a1e;color:#ffffff;")).toEqual({ bg: "#e38a1e", fg: "#ffffff" });
		expect(parseDeclarations("margin:0 0 12px 0;font-size:13pt")).toEqual({ marginTop: 0, marginBottom: 12, fontSize: "17.3px" });
		expect(parseDeclarations("font-size: 200px; vertical-align: top; text-align: center; border: none")).toEqual({ fontSize: "32px", valign: "top", align: "center", border: false });
		expect(parseDeclarations("font-size: 120%; width: 100%; padding: 4px")).toEqual({ fontSize: "1.2em", width: "100%", padding: "4px 4px 4px 4px" });
		expect(parseDeclarations("margin: 0cm 0cm 0.0001pt; font-family: \"Calibri\", sans-serif")).toEqual({ marginTop: 0, marginBottom: 0, fontFamily: "\"Calibri\", sans-serif" });
		for (const bad of ["font-family: x;}body{color:red", "font-family: url(https://x.test/f)", "color: var(--x)", "width: calc(100% - 1px)", "font-family: \\75rl(x)"]) {
			expect(Object.values(parseDeclarations(bad)).every((v) => !String(v).includes("url") && !String(v).includes("var") && !String(v).includes("calc"))).toBe(true);
		}
	});
});

describe("shownColors", () => {
	const page = { bg: "#ffffff", fg: "#000000" };
	it("as sent: the email's own colours, untouched, white backgrounds included", () => {
		const exact = { exact: true, dark: false };
		expect(shownColors({ bg: "#1f3a6e", fg: "#ffffff" }, page, exact)).toEqual({ bg: "#1f3a6e", fg: "#ffffff", setBg: "#1f3a6e", setFg: "#ffffff" });
		expect(shownColors({ bg: "#ffffff" }, page, exact).setBg).toBe("#ffffff");
		// Even hard-to-read text stays as the email has it.
		expect(shownColors({ fg: "#eeeeee" }, page, exact).setFg).toBe("#eeeeee");
		expect(shownColors({}, page, exact)).toEqual({ ...page, setBg: undefined, setFg: undefined });
	});

	it("dark: flips lightness, drops white page backgrounds, keeps text readable", () => {
		const theme = { bg: "#262626", fg: "#dadada" };
		const dark = { exact: false, dark: true };
		const label = shownColors({ bg: "#1f3a6e", fg: "#ffffff" }, theme, dark);
		expect(label.setFg).toBe("#000000");
		expect(contrast(label.bg, label.fg)).toBeGreaterThan(4.5);
		expect(shownColors({ bg: "#ffffff" }, theme, dark).setBg).toBeUndefined();
		expect(contrast(shownColors({ fg: "#1f3a8a" }, theme, dark).fg, theme.bg)).toBeGreaterThanOrEqual(4.5);
	});
});

describe("theme colours", () => {
	it("leaves colours alone in a light theme", () => {
		expect(adaptColor("#1f3a6e", false)).toBe("#1f3a6e");
	});

	it("flips lightness in a dark theme, as Outlook does", () => {
		const label = adaptColor("#1f3a6e", true);
		expect(contrast(label, "#000000")).toBeGreaterThan(7); // navy label → light blue
		expect(adaptColor("#ffffff", true)).toBe("#000000"); // its white text → black
		expect(contrast(adaptColor("#1f3a8a", true), "#262626")).toBeGreaterThan(4.5); // blue body text stays readable
		expect(adaptColor("#808080", true)).toBe("#7f7f7f");
	});

	it("nudges unreadable text until it reads", () => {
		const fixed = readableOn("#1f3a8a", "#262626");
		expect(contrast(fixed, "#262626")).toBeGreaterThanOrEqual(4.5);
		expect(readableOn("#ffffff", "#000000")).toBe("#ffffff");
	});
});

describe("htmlFromRtf", () => {
	it("unwraps HTML that Outlook encapsulated in RTF", () => {
		const rtf =
			String.raw`{\rtf1\ansi\ansicpg1252\fromhtml1 \deff0{\fonttbl{\f0\fswiss Arial;}}` +
			String.raw`{\*\htmltag19 <html>}{\*\htmltag34 <td class="lbl">}\htmlrtf {\htmlrtf0 Status\htmlrtf }\htmlrtf0 ` +
			String.raw`{\*\htmltag92 </td>}{\*\htmltag34 <td>}Resolved caf\'e9 \{x\} \u8364?{\*\htmltag92 </td>}` +
			String.raw`\htmlrtf\par\htmlrtf0{\*\mhtmltag1 ignored}{\*\htmltag27 </html>}}`;
		expect(htmlFromRtf(rtf)).toBe('<html><td class="lbl">Status</td><td>Resolved café {x} €</td></html>');
	});

	it("returns null for RTF that wasn't made from HTML", () => {
		expect(htmlFromRtf(String.raw`{\rtf1\ansi Hello\par}`)).toBeNull();
	});
});
