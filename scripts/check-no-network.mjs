// Privacy guard: fails the build if the bundled plugin contains anything that can make a
// network request, read the clipboard (it may only write to it), or use the file system outside
// Obsidian's vault API.
// It scans main.js after bundling, so third-party dependencies are covered too.
import { readFileSync } from "fs";

const code = readFileSync("main.js", "utf8");

const forbidden = [
	[/\bfetch\s*\(/, "fetch()"],
	[/\bXMLHttpRequest\b/, "XMLHttpRequest"],
	[/\bWebSocket\b/, "WebSocket"],
	[/\bEventSource\b/, "EventSource"],
	[/\bsendBeacon\b/, "navigator.sendBeacon"],
	[/\brequestUrl\b/, "Obsidian requestUrl"],
	[/require\(\s*["'](node:)?(http|https|http2|net|tls|dgram|dns|child_process)["']\s*\)/, "Node network/process module"],
	[/require\(\s*["']electron["']\s*\)/, "electron"],
	[/\bnew\s+Image\s*\(/, "new Image()"],
	[/\bimportScripts\b/, "importScripts"],
	[/\bimport\s*\(/, "dynamic import()"],
	[/\bRTCPeerConnection\b/, "RTCPeerConnection"],
	[/\bnew\s+(?:Shared)?Worker\s*\(/, "Web Worker"],
	[/\.src\s*=(?!=)/, "src assignment"],
	[/\burl\s*\(\s*["']?(?:[a-z]+:)?\/\//i, "CSS url() to a remote host"],
	// Clipboard: write-only, for the search text when you click a subject. Reading it, or any other
	// clipboard API, fails the build.
	[/\bnavigator\s*\.\s*clipboard\b(?!\s*\.\s*writeText\s*\()/, "navigator.clipboard other than writeText()"],
	[/\bclipboard\s*\.\s*read(?:Text)?\b/, "clipboard read"],
	[/\bClipboardItem\b/, "ClipboardItem"],
	[/execCommand\s*\(\s*["'](?:copy|cut|paste)["']/i, "document.execCommand copy/cut/paste"],
	// File system: everything the plugin stores goes through Obsidian's vault adapter.
	[/require\(\s*["'](node:)?(fs|fs\/promises|path|os)["']\s*\)/, "Node file system module"],
];

// The only URL the plugin may contain: the optional, click-only Gmail search link.
// Anything else listed here is plain text in a dependency's error message, never requested.
const allowedUrls = new Set([
	"https://mail.google.com/mail/u/0/#search/rfc822msgid%3A",
	"https://github.com/ashtuchkin/iconv-lite/wiki/Use-Buffers-when-decoding",
]);
const allowedPrefixes = ["http://www.w3.org/"];

const problems = [];
for (const [re, label] of forbidden) {
	const m = re.exec(code);
	if (m) problems.push(`${label} near: ${code.slice(Math.max(0, m.index - 60), m.index + 60).replace(/\s+/g, " ")}`);
}
// window.open is only for the Gmail link: a second call could open a URL built at run time,
// which the URL scan below can't see.
const opens = code.match(/\bwindow\s*\.\s*open\s*\(/g) ?? [];
if (opens.length > 1) problems.push(`window.open() is called ${opens.length} times; only the Gmail link may use it`);
for (const m of code.matchAll(/(?:https?|wss?|ftp):\/\/[^\s"'`)$]*/g)) {
	if (!allowedUrls.has(m[0]) && !allowedPrefixes.some((p) => m[0].startsWith(p))) problems.push(`URL: ${m[0]}`);
}

if (problems.length) {
	console.error("Privacy guard FAILED. The bundle contains:\n  " + problems.join("\n  "));
	process.exit(1);
}
console.log(`Privacy guard passed (${(code.length / 1024).toFixed(0)} KB scanned).`);
