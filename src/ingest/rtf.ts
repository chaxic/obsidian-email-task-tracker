import { decompressRTF } from "@kenjiuno/decompressrtf";

/**
 * The HTML that Outlook wrapped in a message's RTF body ("encapsulated HTML", MS-OXRTFEX).
 * Outlook .msg files often keep an HTML email only this way. Returns null when the RTF wasn't
 * made from HTML (a message written as rich text), or can't be read.
 */
export function htmlFromCompressedRtf(compressed: Uint8Array): string | null {
	try {
		const bytes = decompressRTF(Array.from(compressed));
		return htmlFromRtf(latin1(bytes));
	} catch {
		return null;
	}
}

/** Byte values as one latin-1 string, built in slices so large bodies don't overflow the call stack. */
function latin1(bytes: number[]): string {
	const parts: string[] = [];
	for (let i = 0; i < bytes.length; i += 32768) parts.push(String.fromCharCode(...bytes.slice(i, i + 32768)));
	return parts.join("");
}

/** RTF groups whose text is never part of the email: tables of fonts, colours, styles, metadata. */
const SKIPPED_DESTINATIONS = new Set([
	"fonttbl",
	"colortbl",
	"stylesheet",
	"info",
	"pict",
	"object",
	"header",
	"footer",
	"listtable",
	"listoverridetable",
	"rsidtbl",
	"generator",
	"xmlnstbl",
	"themedata",
	"colorschememapping",
	"latentstyles",
	"datastore",
	"filetbl",
	"revtbl",
]);

interface GroupState {
	/** Inside \htmlrtf … \htmlrtf0: RTF-only text that isn't part of the HTML. */
	rtfOnly: boolean;
	/** Inside {\*\htmltag …}: an HTML fragment, always kept. */
	tag: boolean;
	/** A group that's skipped entirely. */
	skip: boolean;
	/** Characters to skip after a \u escape. */
	uc: number;
}

/** Undo MS-OXRTFEX HTML encapsulation. `rtf` is the decompressed RTF as a latin-1 string. */
export function htmlFromRtf(rtf: string): string | null {
	if (!/\\fromhtml1/.test(rtf.slice(0, 4096))) return null;
	const codepage = /\\ansicpg(\d+)/.exec(rtf.slice(0, 4096))?.[1] ?? "1252";
	const decoder = makeDecoder(codepage);

	const out: string[] = [];
	let bytes: number[] = [];
	const flushBytes = () => {
		if (bytes.length) out.push(decoder(bytes));
		bytes = [];
	};
	const emit = (s: string) => {
		flushBytes();
		out.push(s);
	};

	let state: GroupState = { rtfOnly: false, tag: false, skip: false, uc: 1 };
	const stack: GroupState[] = [];
	let skipChars = 0;
	const keep = () => !state.skip && (state.tag || !state.rtfOnly);

	let i = 0;
	const n = rtf.length;
	while (i < n) {
		const ch = rtf[i];
		if (ch === "{") {
			stack.push(state);
			state = { ...state };
			i++;
			// {\*\htmltag …} holds HTML; any other {\* …} destination is ignorable.
			const dest = /^\\\*\\([a-z]+)(-?\d+)? ?/.exec(rtf.slice(i, i + 40));
			if (dest) {
				if (dest[1] === "htmltag") state.tag = true;
				else state.skip = true;
				i += dest[0].length;
			} else {
				const word = /^\\([a-z]+)/.exec(rtf.slice(i, i + 40));
				if (word && SKIPPED_DESTINATIONS.has(word[1])) state.skip = true;
			}
			continue;
		}
		if (ch === "}") {
			state = stack.pop() ?? state;
			i++;
			continue;
		}
		if (ch === "\r" || ch === "\n") {
			i++;
			continue;
		}
		if (ch !== "\\") {
			if (skipChars > 0) skipChars--;
			else if (keep()) emit(ch);
			i++;
			continue;
		}

		// A control symbol or word.
		const next = rtf[i + 1];
		if (next === "\\" || next === "{" || next === "}") {
			if (skipChars > 0) skipChars--;
			else if (keep()) emit(next);
			i += 2;
			continue;
		}
		if (next === "'") {
			const code = parseInt(rtf.slice(i + 2, i + 4), 16);
			if (skipChars > 0) skipChars--;
			else if (keep() && !Number.isNaN(code)) bytes.push(code);
			i += 4;
			continue;
		}
		if (next === "~") {
			if (keep()) emit(" ");
			i += 2;
			continue;
		}
		const m = /^\\([a-z]+)(-?\d+)? ?/.exec(rtf.slice(i, i + 48));
		if (!m) {
			// Other control symbols (\-, \_, \|, \:, \*) carry no text.
			i += 2;
			continue;
		}
		i += m[0].length;
		const [, word, param] = m;
		const value = param === undefined ? null : Number(param);
		switch (word) {
			case "htmlrtf":
				state.rtfOnly = value !== 0;
				break;
			case "par":
			case "line":
				if (keep()) emit("\r\n");
				break;
			case "tab":
				if (keep()) emit("\t");
				break;
			case "uc":
				state.uc = value ?? 1;
				break;
			case "u":
				if (value !== null) {
					if (keep()) emit(String.fromCharCode(value < 0 ? value + 65536 : value));
					skipChars = state.uc;
				}
				break;
			default:
				break;
		}
	}
	flushBytes();
	return out.join("");
}

function makeDecoder(codepage: string): (bytes: number[]) => string {
	const label = codepage === "65001" ? "utf-8" : `windows-${codepage}`;
	let decoder: TextDecoder;
	try {
		decoder = new TextDecoder(label);
	} catch {
		decoder = new TextDecoder("windows-1252");
	}
	return (bytes) => decoder.decode(new Uint8Array(bytes));
}
