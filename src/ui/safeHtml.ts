/**
 * Show an HTML email as a safe copy that looks like it does in a mail client. The source is
 * parsed into an inert DOMParser document (nothing in it loads or runs), and a new copy is built
 * element by element from an allowlist: paragraphs, tables, lists, emphasis. Images, links,
 * forms, frames, scripts and style sheets are never copied; a link shows as its text and an image
 * as its alt text.
 *
 * The email's own styling (its <style> rules, inline styles and old-style attributes) is read
 * and only plain values are carried over: hex colours, sizes in px, alignment, local font names.
 * Nothing that can reference anything (url(), var(), @import, @font-face) survives. In a dark
 * theme colours are adapted the way Outlook's dark mode does it: lightness flipped, hue kept.
 */
import { isReplyHeader } from "../ingest/text";

/** Elements copied as they are (or as the element named). */
const KEEP: Record<string, string> = {
	p: "p",
	div: "div",
	span: "span",
	br: "br",
	hr: "hr",
	b: "b",
	strong: "strong",
	i: "i",
	em: "em",
	u: "u",
	s: "s",
	strike: "s",
	del: "del",
	ins: "ins",
	sub: "sub",
	sup: "sup",
	small: "small",
	big: "span",
	font: "span",
	center: "div",
	code: "code",
	tt: "code",
	pre: "pre",
	blockquote: "blockquote",
	h1: "h4",
	h2: "h4",
	h3: "h5",
	h4: "h5",
	h5: "h6",
	h6: "h6",
	ul: "ul",
	ol: "ol",
	li: "li",
	dl: "dl",
	dt: "dt",
	dd: "dd",
	table: "table",
	thead: "thead",
	tbody: "tbody",
	tfoot: "tfoot",
	tr: "tr",
	td: "td",
	th: "th",
	caption: "caption",
	a: "span",
	address: "div",
};

/** Elements dropped with everything inside them. Anything not listed here or in KEEP is unwrapped: its content stays. */
const DROP = new Set([
	"script", "style", "head", "title", "meta", "link", "base", "img", "picture", "source", "iframe", "frame",
	"frameset", "object", "embed", "applet", "svg", "math", "form", "input", "button", "select", "option",
	"textarea", "video", "audio", "track", "canvas", "template", "noscript", "map", "area", "dialog", "portal", "xml",
]);

const TABLE_PARTS = new Set(["table", "thead", "tbody", "tfoot", "tr"]);
const CELLS = new Set(["td", "th"]);
const SPACED = new Set(["p", "div", "table", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "blockquote", "pre", "dl"]);
const MAX_NODES = 20000;
const MAX_DEPTH = 120;

/** What the email's styling says about one element. Every value is already vetted. */
export interface BoxStyle {
	bg?: string;
	fg?: string;
	bold?: boolean;
	italic?: boolean;
	underline?: boolean;
	/** A bottom (or all-round) border: drawn as a theme-coloured line. */
	border?: boolean;
	align?: "left" | "center" | "right";
	valign?: "top" | "middle" | "bottom";
	nowrap?: boolean;
	/** "13px" or "1.2em". */
	fontSize?: string;
	fontFamily?: string;
	/** "90px" or "100%". */
	width?: string;
	/** "3px 6px". */
	padding?: string;
	marginTop?: number;
	marginBottom?: number;
}

// ── Values ─────────────────────────────────────────────────────────────

const NAMED: Record<string, string> = {
	white: "#ffffff", black: "#000000", red: "#ff0000", maroon: "#800000", orange: "#ffa500", yellow: "#ffff00",
	green: "#008000", lime: "#00ff00", blue: "#0000ff", navy: "#000080", teal: "#008080", purple: "#800080",
	gray: "#808080", grey: "#808080", silver: "#c0c0c0", lightgray: "#d3d3d3", lightgrey: "#d3d3d3",
	whitesmoke: "#f5f5f5", gainsboro: "#dcdcdc", darkred: "#8b0000", darkblue: "#00008b", darkgreen: "#006400",
};

/** A colour as "#rrggbb", or null. Only hex, rgb() and a few names: nothing that can load anything. */
export function safeColor(value: string | null | undefined): string | null {
	const v = (value ?? "").trim().toLowerCase().replace(/\s*!important$/, "");
	if (NAMED[v]) return NAMED[v];
	let m = /^#([0-9a-f]{3})$/.exec(v);
	if (m) return `#${[...m[1]].map((c) => c + c).join("")}`;
	m = /^#([0-9a-f]{6})$/.exec(v);
	if (m) return v;
	m = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(v);
	if (m) {
		if (m[4] !== undefined && Number(m[4]) < 0.5) return null;
		return `#${[m[1], m[2], m[3]].map((x) => Math.min(255, Number(x)).toString(16).padStart(2, "0")).join("")}`;
	}
	return null;
}

const UNIT_PX: Record<string, number> = { px: 1, pt: 4 / 3, em: 13, rem: 13, cm: 37.8, mm: 3.78, in: 96, "": 1 };

/** A length in px ("10pt" → 13.3), or null. */
function lengthPx(value: string): number | null {
	const m = /^(-?\d*\.?\d+)(px|pt|em|rem|cm|mm|in|)$/.exec(value.trim());
	return m ? Number(m[1]) * UNIT_PX[m[2]] : null;
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const spacing = (n: number) => Math.round(clamp(n, 0, 40) * 10) / 10;
const px = (n: number) => `${Math.round(n * 10) / 10}px`;

const FONT_KEYWORDS: Record<string, number> = { "xx-small": 9, "x-small": 10, small: 13, medium: 16, large: 18, "x-large": 24, "xx-large": 32 };
const FONT_SIZE_ATTR = [0, 10, 13, 16, 18, 24, 32, 32];

function fontSize(value: string): string | undefined {
	const v = value.trim();
	if (FONT_KEYWORDS[v]) return px(FONT_KEYWORDS[v]);
	const rel = /^(\d*\.?\d+)(%|em)$/.exec(v);
	if (rel) return `${clamp(Number(rel[1]) / (rel[2] === "%" ? 100 : 1), 0.6, 2.5)}em`;
	const n = lengthPx(v);
	return n === null || /^\d*\.?\d+$/.test(v) ? undefined : px(clamp(n, 9, 32));
}

/** Local font names only: letters, digits, spaces, commas, quotes and dashes. */
function fontFamily(value: string): string | undefined {
	const v = value.trim();
	return /^[\w\s,'"-]{1,100}$/.test(v) ? v : undefined;
}

function width(value: string): string | undefined {
	const v = value.trim();
	const pct = /^(\d*\.?\d+)%$/.exec(v);
	if (pct) return `${clamp(Number(pct[1]), 1, 100)}%`;
	const n = lengthPx(v);
	return n === null || n <= 0 ? undefined : px(clamp(n, 1, 800));
}

/** CSS box shorthand ("0 0 12px 0") as [top, right, bottom, left] in px; null if any part isn't a length. */
function box(value: string): [number, number, number, number] | null {
	const parts = value.trim().split(/\s+/).map((p) => (p === "auto" ? 0 : lengthPx(p)));
	if (!parts.length || parts.length > 4 || parts.some((p) => p === null)) return null;
	const [t, r = t, b = t, l = r] = parts as number[];
	return [t, r, b, l];
}

/** What a CSS declaration list ("color: red; font-weight: bold") says about a box. */
export function parseDeclarations(css: string): BoxStyle {
	const out: BoxStyle = {};
	for (const decl of css.split(";")) {
		const i = decl.indexOf(":");
		if (i < 0) continue;
		const prop = decl.slice(0, i).trim().toLowerCase();
		const value = decl.slice(i + 1).trim().replace(/\s*!important$/i, "");
		const lower = value.toLowerCase();
		if (/url\(|var\(|expression|\\/.test(lower)) continue;
		switch (prop) {
			case "background":
			case "background-color": {
				const c = lower.match(/#[0-9a-f]{3,6}\b|rgba?\([^)]*\)|[a-z]+/g)?.map(safeColor).find((x) => x);
				if (c) out.bg = c;
				break;
			}
			case "color": {
				const c = safeColor(lower);
				if (c) out.fg = c;
				break;
			}
			case "font-weight":
				out.bold = lower === "bold" || lower === "bolder" || Number(lower) >= 600;
				break;
			case "font-style":
				out.italic = lower === "italic" || lower === "oblique";
				break;
			case "text-decoration":
			case "text-decoration-line":
				out.underline = lower.includes("underline");
				break;
			case "font-size": {
				const s = fontSize(lower);
				if (s) out.fontSize = s;
				break;
			}
			case "font-family": {
				const f = fontFamily(value);
				if (f) out.fontFamily = f;
				break;
			}
			case "text-align":
				if (lower === "left" || lower === "center" || lower === "right") out.align = lower;
				break;
			case "vertical-align":
				if (lower === "top" || lower === "middle" || lower === "bottom") out.valign = lower;
				break;
			case "white-space":
				out.nowrap = lower === "nowrap";
				break;
			case "width": {
				const w = width(lower);
				if (w) out.width = w;
				break;
			}
			case "padding": {
				const b = box(lower);
				if (b) out.padding = b.map((n) => px(clamp(n, 0, 24))).join(" ");
				break;
			}
			case "margin": {
				const b = box(lower);
				if (b) [out.marginTop, out.marginBottom] = [spacing(b[0]), spacing(b[2])];
				break;
			}
			case "margin-top":
			case "margin-bottom": {
				const n = lengthPx(lower);
				if (n !== null) out[prop === "margin-top" ? "marginTop" : "marginBottom"] = spacing(n);
				break;
			}
			case "border":
			case "border-bottom":
			case "border-top":
				out.border = !/^(none|0|0px|hidden)\b/.test(lower);
				break;
			default:
				break;
		}
	}
	return out;
}

// ── Style sheet rules ──────────────────────────────────────────────────

interface Compound {
	tag?: string;
	id?: string;
	classes: string[];
}

export interface StyleRule {
	/** Outermost first; descendant and child combinators are both read as descendant. */
	chain: Compound[];
	decl: BoxStyle;
	specificity: number;
	order: number;
}

/** An element and its ancestors, as the rule matcher sees them. */
export interface PathNode {
	tag: string;
	id: string;
	classes: string[];
	parent: PathNode | null;
}

function parseCompound(s: string): Compound | null {
	const m = /^([a-z][a-z0-9]*)?((?:[.#][\w-]+)*)$/i.exec(s);
	if (!m || !s) return null;
	const out: Compound = { tag: m[1]?.toLowerCase(), classes: [] };
	for (const part of m[2].matchAll(/([.#])([\w-]+)/g)) {
		if (part[1] === "#") out.id = part[2];
		else out.classes.push(part[2]);
	}
	return out;
}

/** Rules from a <style> block. Selectors with pseudo-classes, attributes or * are skipped; @-rules are dropped. */
export function parseRules(css: string, start = 0): StyleRule[] {
	const clean = css
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/<!--|-->/g, "")
		.replace(/@[\w-]+[^{;]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, "")
		.replace(/@[\w-]+[^{;]*;/g, "");
	const out: StyleRule[] = [];
	let order = start;
	for (const m of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
		const decl = parseDeclarations(m[2]);
		if (!Object.keys(decl).length) continue;
		for (const selector of m[1].split(",")) {
			const sel = selector.trim();
			if (!sel || /[:[\]*@]/.test(sel)) continue;
			const chain = sel.split(/\s*[>+~]\s*|\s+/).map(parseCompound);
			if (chain.some((c) => !c)) continue;
			const compounds = chain as Compound[];
			const specificity = compounds.reduce((n, c) => n + (c.id ? 100 : 0) + c.classes.length * 10 + (c.tag ? 1 : 0), 0);
			out.push({ chain: compounds, decl, specificity, order: order++ });
		}
	}
	return out;
}

function compoundMatches(c: Compound, node: PathNode): boolean {
	return (!c.tag || c.tag === node.tag) && (!c.id || c.id === node.id) && c.classes.every((x) => node.classes.includes(x));
}

export function ruleMatches(rule: StyleRule, node: PathNode): boolean {
	const chain = rule.chain;
	if (!compoundMatches(chain[chain.length - 1], node)) return false;
	let i = chain.length - 2;
	for (let a = node.parent; a && i >= 0; a = a.parent) if (compoundMatches(chain[i], a)) i--;
	return i < 0;
}

/** The style sheet's say for one element: matching rules by specificity, then source order. */
export function sheetStyle(rules: StyleRule[], node: PathNode): BoxStyle {
	return rules
		.filter((r) => ruleMatches(r, node))
		.sort((a, b) => a.specificity - b.specificity || a.order - b.order)
		.reduce<BoxStyle>((acc, r) => ({ ...acc, ...r.decl }), {});
}

/** Old-style HTML attributes (bgcolor, align, width, <font color size face>). They lose to CSS. */
function attributeStyle(el: Element, tag: string): BoxStyle {
	const out: BoxStyle = {};
	const attr = (n: string) => el.getAttribute(n)?.trim() ?? "";
	const bg = safeColor(attr("bgcolor"));
	if (bg) out.bg = bg;
	const fg = safeColor(tag === "body" ? attr("text") : attr("color"));
	if (fg) out.fg = fg;
	const align = attr("align").toLowerCase();
	if (align === "left" || align === "center" || align === "right") out.align = align;
	if (tag === "center") out.align = "center";
	const valign = attr("valign").toLowerCase();
	if (valign === "top" || valign === "middle" || valign === "bottom") out.valign = valign;
	if (el.hasAttribute("nowrap")) out.nowrap = true;
	if (attr("width")) {
		const w = width(/^\d+$/.test(attr("width")) ? `${attr("width")}px` : attr("width"));
		if (w) out.width = w;
	}
	if (tag === "font") {
		const size = Number(attr("size"));
		if (Number.isInteger(size) && size >= 1 && size <= 7) out.fontSize = px(FONT_SIZE_ATTR[size]);
		const face = fontFamily(attr("face"));
		if (face) out.fontFamily = face;
	}
	if (tag === "table" && Number(attr("border")) > 0) out.border = true;
	return out;
}

// ── Colours ────────────────────────────────────────────────────────────

function hexToRgb(hex: string): [number, number, number] {
	return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];
}

function luminance(hex: string): number {
	const [r, g, b] = hexToRgb(hex).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
	const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
	return (x + 0.05) / (y + 0.05);
}

function toHsl(hex: string): [number, number, number] {
	const [r, g, b] = hexToRgb(hex);
	const max = Math.max(r, g, b);
	const min = Math.min(r, g, b);
	const l = (max + min) / 2;
	if (max === min) return [0, 0, l];
	const d = max - min;
	const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
	const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
	return [h / 6, s, l];
}

function fromHsl(h: number, s: number, l: number): string {
	const hue = (p: number, q: number, t: number) => {
		const u = t < 0 ? t + 1 : t > 1 ? t - 1 : t;
		if (u < 1 / 6) return p + (q - p) * 6 * u;
		if (u < 1 / 2) return q;
		if (u < 2 / 3) return p + (q - p) * (2 / 3 - u) * 6;
		return p;
	};
	const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
	const p = 2 * l - q;
	const rgb = s === 0 ? [l, l, l] : [hue(p, q, h + 1 / 3), hue(p, q, h), hue(p, q, h - 1 / 3)];
	return `#${rgb.map((c) => Math.round(clamp(c, 0, 1) * 255).toString(16).padStart(2, "0")).join("")}`;
}

/** The colour as shown: in a dark theme its lightness is flipped and its hue kept, like Outlook's dark mode. */
export function adaptColor(hex: string, dark: boolean): string {
	if (!dark) return hex;
	const [h, s, l] = toHsl(hex);
	return fromHsl(h, s, 1 - l);
}

/** Text colour nudged lighter or darker, keeping its hue, until it reads on `bg` (contrast ≥ min). */
export function readableOn(fg: string, bg: string, min = 4.5): string {
	if (contrast(fg, bg) >= min) return fg;
	const [h, s, l0] = toHsl(fg);
	const up = luminance(bg) < 0.4;
	for (let l = l0; up ? l <= 1 : l >= 0; l += up ? 0.04 : -0.04) {
		const c = fromHsl(h, s, clamp(l, 0, 1));
		if (contrast(c, bg) >= min) return c;
	}
	return up ? "#ffffff" : "#000000";
}

// ── Rendering ──────────────────────────────────────────────────────────

interface Inherited {
	/** Background the text sits on, as shown. */
	bg: string;
	/** Text colour as shown. */
	fg: string;
	/** cellpadding of the nearest table, for its cells. */
	cellPadding?: string;
}

export interface RenderOptions {
	/** Show the email's own colours untouched, as sent (on a white page). */
	exact: boolean;
	/** Without `exact`: adapt colours to a dark theme, like Outlook's dark mode. */
	dark: boolean;
	/** Theme background and text colour behind the copy. */
	themeBg: string;
	themeFg: string;
	/**
	 * Writes each piece of text instead of adding it as is, e.g. to highlight words. `quoted` is
	 * true inside a blockquote or after a reply header (Outlook's, Gmail's or "On … wrote:").
	 */
	onText?: (to: HTMLElement, text: string, quoted: boolean) => void;
}

/** Elements that start a reply's quoted history: everything from here on is quoted. */
const QUOTE_START_IDS = new Set(["divrplyfwdmsg", "x_divrplyfwdmsg", "appendonsend"]);
/** Elements that hold quoted history. */
const QUOTE_CLASSES = ["gmail_quote", "yahoo_quoted", "moz-cite-prefix"];

/** Copy a cleaned version of `html` into `parent`. */
export function renderSafeHtml(parent: HTMLElement, html: string, opts: RenderOptions): void {
	const src = new DOMParser().parseFromString(html, "text/html");
	const rules: StyleRule[] = [];
	src.querySelectorAll("style").forEach((s) => rules.push(...parseRules(s.textContent ?? "", rules.length)));
	const root = parent.createDiv({ cls: "ett-email-html" });
	const htmlNode: PathNode = { tag: "html", id: "", classes: [], parent: null };
	const bodyNode = pathNode(src.body, "body", htmlNode);
	const bodyStyle = { ...sheetStyle(rules, htmlNode), ...styleOf(src.body, "body", bodyNode, rules) };
	const top = apply(root, "body", bodyStyle, { bg: opts.themeBg, fg: opts.themeFg }, opts);
	let budget = MAX_NODES;
	// Set once the reply's quoted history starts; it runs to the end.
	let restQuoted = false;

	const walk = (from: Node, to: HTMLElement, path: PathNode, inh: Inherited, depth: number, quoted = false): void => {
		for (const child of Array.from(from.childNodes)) {
			if (--budget < 0) return;
			if (child.nodeType === Node.TEXT_NODE) {
				const text = child.textContent ?? "";
				if (TABLE_PARTS.has(to.tagName.toLowerCase()) && !text.trim()) continue;
				if (!opts.onText) to.appendText(text);
				else {
					if (!restQuoted && isReplyHeader(text)) restQuoted = true;
					opts.onText(to, text, quoted || restQuoted);
				}
				continue;
			}
			if (child.nodeType !== Node.ELEMENT_NODE) continue;
			const el = child as Element;
			const tag = el.tagName.toLowerCase();
			if (DROP.has(tag)) {
				const alt = tag === "img" ? el.getAttribute("alt")?.trim() : "";
				if (alt) to.createSpan({ cls: "ett-email-image", text: `[${alt.slice(0, 80)}]` });
				continue;
			}
			const node = pathNode(el, tag, path);
			const as = KEEP[tag];
			if (QUOTE_START_IDS.has(el.id.toLowerCase())) restQuoted = true;
			const inQuote = quoted || tag === "blockquote" || QUOTE_CLASSES.some((c) => el.classList.contains(c));
			if (depth > MAX_DEPTH) {
				to.appendText(el.textContent ?? "");
				continue;
			}
			if (!as) {
				// Unknown wrappers (e.g. Outlook's <o:p>) keep their content.
				walk(el, to, node, inh, depth + 1, inQuote);
				continue;
			}
			const made = to.createEl(as as keyof HTMLElementTagNameMap);
			const style = styleOf(el, tag, node, rules);
			if (CELLS.has(tag) && !style.padding && inh.cellPadding) style.padding = inh.cellPadding;
			if (CELLS.has(tag)) {
				for (const attr of ["colspan", "rowspan"]) {
					const n = Number(el.getAttribute(attr));
					if (Number.isInteger(n) && n > 1) made.setAttr(attr, String(Math.min(n, 50)));
				}
			}
			const next = apply(made, tag, style, inh, opts);
			if (tag === "table") {
				const pad = el.getAttribute("cellpadding");
				next.cellPadding = pad !== null && /^\d+$/.test(pad.trim()) ? px(clamp(Number(pad), 0, 24)) : undefined;
			}
			walk(el, made, node, next, depth + 1, inQuote);
		}
	};
	walk(src.body, root, bodyNode, top, 0);
}

function pathNode(el: Element, tag: string, parent: PathNode): PathNode {
	return { tag, id: el.id, classes: Array.from(el.classList), parent };
}

function styleOf(el: Element, tag: string, node: PathNode, rules: StyleRule[]): BoxStyle {
	return { ...attributeStyle(el, tag), ...sheetStyle(rules, node), ...parseDeclarations(el.getAttribute("style") ?? "") };
}

/**
 * The colours an element shows, and which of them it has to set. As sent (`exact`), the email's
 * colours are used untouched. Otherwise they're adapted to the theme: near-white page
 * backgrounds give way to the theme's, a dark theme flips lightness, and text is nudged until
 * it reads.
 */
export function shownColors(
	style: Pick<BoxStyle, "bg" | "fg">,
	inh: { bg: string; fg: string },
	opts: Pick<RenderOptions, "exact" | "dark">,
): { bg: string; fg: string; setBg?: string; setFg?: string } {
	if (opts.exact) return { bg: style.bg ?? inh.bg, fg: style.fg ?? inh.fg, setBg: style.bg, setFg: style.fg };
	let { bg, fg } = inh;
	let setBg: string | undefined;
	if (style.bg && luminance(style.bg) <= 0.85) bg = setBg = adaptColor(style.bg, opts.dark);
	if (style.fg) fg = adaptColor(style.fg, opts.dark);
	const shown = readableOn(fg, bg);
	const setFg = style.fg || shown !== fg || setBg ? shown : undefined;
	return { bg, fg: shown, setBg, setFg };
}

/** Put a vetted style on the copied element. Returns what its children inherit. */
function apply(made: HTMLElement, tag: string, style: BoxStyle, inh: Inherited, opts: RenderOptions): Inherited {
	const props: Record<string, string> = {};
	const { bg, fg, setBg, setFg } = shownColors(style, inh, opts);
	if (setBg) props["background-color"] = setBg;
	if (setFg) props.color = setFg;

	if (style.bold || tag === "th") props["font-weight"] = "bold";
	else if (style.bold === false) props["font-weight"] = "normal";
	if (style.italic) props["font-style"] = "italic";
	if (style.underline || tag === "a") props["text-decoration"] = "underline";
	if (style.fontSize) props["font-size"] = style.fontSize;
	if (style.fontFamily) props["font-family"] = style.fontFamily;
	if (style.align) props["text-align"] = style.align;
	if (style.valign && CELLS.has(tag)) props["vertical-align"] = style.valign;
	if (style.nowrap) props["white-space"] = "nowrap";
	if (style.width && (tag === "table" || CELLS.has(tag))) props.width = style.width;
	if (style.padding && CELLS.has(tag)) props.padding = style.padding;
	if (SPACED.has(tag)) {
		if (style.marginTop !== undefined) props["margin-top"] = px(style.marginTop);
		if (style.marginBottom !== undefined) props["margin-bottom"] = px(style.marginBottom);
	}
	if (style.border) made.addClass("ett-lined");
	if (tag === "a") made.addClass("ett-email-link");
	if (Object.keys(props).length) made.setCssProps(props);
	return { bg, fg, cellPadding: inh.cellPadding };
}
