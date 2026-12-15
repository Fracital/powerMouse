/**
 * Scans Stomp's src/{realm,vdom,devtools}/ codebase against the MDN Web API
 * catalog and produces structured coverage audits and P0/P1/P2 sweep plans.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatMdnUrl, loadCatalog } from './catalog.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = resolve(__dirname, '..', '..');

const SCAN_SUBDIRS = ['src/realm', 'src/vdom', 'src/devtools'];

// Maps Stomp implementation class names to the MDN Web API interfaces they back.
const CLASS_TO_MDN = {
	VirtualEvent: ['Event'],
	VirtualCustomEvent: ['CustomEvent'],
	VirtualEventTarget: ['EventTarget'],
	VirtualMutationObserver: ['MutationObserver'],
	VirtualNode: ['Node'],
	VirtualText: ['Text', 'CharacterData'],
	VirtualComment: ['Comment'],
	VirtualDocumentFragment: ['DocumentFragment'],
	VirtualTokenList: ['DOMTokenList'],
	VirtualStyleDeclaration: ['CSSStyleDeclaration'],
	VirtualElement: ['Element', 'HTMLElement'],
	VirtualDocument: ['Document'],
	VirtualStorage: ['Storage'],
	VirtualLocation: ['Location'],
	ScopedStyleEngine: ['CSSStyleSheet'],
	WorkerPool: ['Worker'],
};

// MDN interface inheritance so subclasses inherit members implemented on base classes.
const INTERFACE_PARENTS = {
	CustomEvent: ['Event'],
	Node: ['EventTarget'],
	Element: ['Node', 'EventTarget'],
	HTMLElement: ['Element', 'Node', 'EventTarget'],
	Document: ['Node', 'EventTarget'],
	DocumentFragment: ['Node', 'EventTarget'],
	CharacterData: ['Node', 'EventTarget'],
	Text: ['CharacterData', 'Node', 'EventTarget'],
	Comment: ['CharacterData', 'Node', 'EventTarget'],
	Window: ['EventTarget'],
};

const PRIORITY_CATEGORIES = {
	P0: [
		'DOM',
		'Events',
		'Fetch & Network',
		'URL & Encoding',
		'Storage & Cookies',
		'Window & Timers',
	],
	P1: [
		'CSSOM & Styling',
		'Observers',
		'Streams',
		'WebCrypto',
		'HTML & Forms',
		'Performance & Timing',
	],
	P2: [
		'Canvas & Graphics',
		'WebGL & WebGPU',
		'Audio & Media',
		'Workers & ServiceWorkers',
		'Navigation & History',
		'WebRTC & Sockets',
		'Security & Permissions',
	],
};

function walkFiles(dirPath, out = []) {
	if (!existsSync(dirPath)) return out;
	for (const entry of readdirSync(dirPath)) {
		const full = join(dirPath, entry);
		const st = statSync(full);
		if (st.isDirectory()) {
			walkFiles(full, out);
		} else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry)) {
			out.push(full);
		}
	}
	return out;
}

/**
 * Strips comments and string/template contents while preserving newlines and
 * brace structure so simple class/object body extraction does not trip on
 * braces inside strings or comments.
 */
function maskStringsAndComments(source) {
	const chars = source.split('');
	const n = chars.length;
	let i = 0;
	while (i < n) {
		const ch = chars[i];
		const next = chars[i + 1];
		if (ch === '/' && next === '/') {
			while (i < n && chars[i] !== '\n') {
				chars[i] = ' ';
				i++;
			}
			continue;
		}
		if (ch === '/' && next === '*') {
			chars[i] = ' ';
			chars[i + 1] = ' ';
			i += 2;
			while (i < n && !(chars[i] === '*' && chars[i + 1] === '/')) {
				if (chars[i] !== '\n') chars[i] = ' ';
				i++;
			}
			if (i + 1 < n) {
				chars[i] = ' ';
				chars[i + 1] = ' ';
				i += 2;
			}
			continue;
		}
		if (ch === "'" || ch === '"' || ch === '`') {
			const quote = ch;
			i++;
			while (i < n) {
				if (chars[i] === '\\') {
					if (chars[i] !== '\n') chars[i] = ' ';
					if (i + 1 < n && chars[i + 1] !== '\n') chars[i + 1] = ' ';
					i += 2;
					continue;
				}
				if (chars[i] === quote) {
					i++;
					break;
				}
				if (chars[i] !== '\n') chars[i] = ' ';
				i++;
			}
			continue;
		}
		i++;
	}
	return chars.join('');
}

function findMatchingBrace(masked, openIndex) {
	let depth = 0;
	for (let i = openIndex; i < masked.length; i++) {
		if (masked[i] === '{') depth++;
		else if (masked[i] === '}') {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

/**
 * Extracts public member names (methods, getters, setters, fields) declared at
 * depth 1 inside a TypeScript/JavaScript class body.
 */
function extractClassMembers(source, masked, openBraceIdx, closeBraceIdx) {
	const members = new Set();
	let depth = 0;
	let parenDepth = 0;
	let lineStart = openBraceIdx + 1;
	let lineStartDepth = 0;
	let lineStartParenDepth = 0;

	const processLine = (rawLine) => {
		const line = rawLine.trim();
		if (!line || line.startsWith('//') || line.startsWith('*')) return;
		if (
			line.startsWith('private ') ||
			line.startsWith('protected ') ||
			line.startsWith('#') ||
			line.startsWith('constructor(') ||
			line.startsWith('constructor ')
		) {
			return;
		}
		// Match getters, setters, methods, and public/readonly fields.
		const m = line.match(
			/^(?:public\s+)?(?:static\s+)?(?:readonly\s+)?(?:async\s+)?(?:(?:get|set)\s+)?\*?([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>\s*)?(?:\(|:|=\s*|\?|;|$)/,
		);
		if (!m) return;
		const name = m[1];
		if (
			!name ||
			name.startsWith('_') ||
			name === 'constructor' ||
			name === 'return' ||
			name === 'if' ||
			name === 'for' ||
			name === 'while' ||
			name === 'switch' ||
			name === 'try' ||
			name === 'catch' ||
			name === 'throw' ||
			name === 'const' ||
			name === 'let' ||
			name === 'var' ||
			name === 'else' ||
			name === 'case' ||
			name === 'break' ||
			name === 'continue'
		) {
			return;
		}
		members.add(name);
	};

	for (let i = openBraceIdx + 1; i < closeBraceIdx; i++) {
		const ch = masked[i];
		if (ch === '\n') {
			if (lineStartDepth === 0 && lineStartParenDepth === 0) {
				processLine(source.slice(lineStart, i));
			}
			lineStart = i + 1;
			lineStartDepth = depth;
			lineStartParenDepth = parenDepth;
			continue;
		}
		if (ch === '{') depth++;
		else if (ch === '}') depth = Math.max(0, depth - 1);
		else if (ch === '(') parenDepth++;
		else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
	}
	if (
		lineStartDepth === 0 &&
		lineStartParenDepth === 0 &&
		lineStart < closeBraceIdx
	) {
		processLine(source.slice(lineStart, closeBraceIdx));
	}
	return members;
}

/**
 * Extracts object literal property/method names from a small object block
 * (used for StompRealm's inline guest installer objects like locationObj,
 * documentObj, consoleObj, makeStorage, fetch response/headers).
 */
function extractObjectLiteralMembers(source, startIdx, endIdx) {
	const slice = source.slice(startIdx, endIdx);
	const members = new Set();
	for (const line of slice.split('\n')) {
		const trimmed = line.trim();
		const m = trimmed.match(
			/^(?:(?:get|set|async)\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:\(|:)/,
		);
		if (!m) continue;
		const name = m[1];
		if (
			name &&
			!name.startsWith('_') &&
			![
				'if',
				'for',
				'while',
				'return',
				'const',
				'let',
				'var',
				'function',
				'try',
				'catch',
				'new',
				'value',
				'configurable',
				'enumerable',
				'writable',
			].includes(name)
		) {
			members.add(name);
		}
	}
	return members;
}

function addInterfaceMembers(map, ifaceName, members, filePath) {
	if (!map.has(ifaceName)) {
		map.set(ifaceName, { members: new Set(), files: new Set() });
	}
	const rec = map.get(ifaceName);
	for (const m of members) rec.members.add(m);
	if (filePath) rec.files.add(filePath);
}

/**
 * Scans src/{realm,vdom,devtools}/ and returns a structured inventory of
 * implemented Web APIs, members, globals, and CDP devtools domains.
 */
export function scanStompCodebase(repoRoot = DEFAULT_REPO_ROOT) {
	const files = [];
	for (const sub of SCAN_SUBDIRS) {
		walkFiles(resolve(repoRoot, sub), files);
	}
	files.sort();

	const catalog = loadCatalog();
	const implemented = new Map();
	const realmGlobals = new Set();
	const cdpDomains = new Set();
	const scannedFiles = [];

	for (const absPath of files) {
		const relPath = relative(repoRoot, absPath).replace(/\\/g, '/');
		const source = readFileSync(absPath, 'utf8');
		const masked = maskStringsAndComments(source);
		scannedFiles.push(relPath);

		// 1. Scan classes mapped to MDN interfaces.
		const classRe =
			/(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)[^{]*\{/g;
		let cm;
		while ((cm = classRe.exec(masked)) !== null) {
			const className = cm[1];
			const openIdx = cm.index + cm[0].length - 1;
			const closeIdx = findMatchingBrace(masked, openIdx);
			if (closeIdx === -1) continue;

			let mdnTargets = CLASS_TO_MDN[className];
			if (!mdnTargets && className.startsWith('Virtual')) {
				const stripped = className.slice('Virtual'.length);
				if (catalog.interfaces[stripped]) {
					mdnTargets = [stripped];
				} else if (catalog.interfaces[stripped.toLowerCase()]) {
					mdnTargets = [stripped.toLowerCase()];
				}
			}
			if (mdnTargets) {
				const members = extractClassMembers(source, masked, openIdx, closeIdx);
				for (const target of mdnTargets) {
					members.add(target);
					addInterfaceMembers(implemented, target, members, relPath);
				}
			}
		}

		// 2. Scan VirtualMutationRecord interface in VirtualDOM.ts.
		if (relPath.endsWith('VirtualDOM.ts')) {
			const mrMatch = source.match(
				/export\s+interface\s+VirtualMutationRecord\s*\{([\s\S]*?)\n\}/,
			);
			if (mrMatch) {
				const fields = new Set();
				for (const m of mrMatch[1].matchAll(
					/^\s*(?:readonly\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*:/gm,
				)) {
					fields.add(m[1]);
				}
				addInterfaceMembers(implemented, 'MutationRecord', fields, relPath);
			}
		}

		// 3. Scan StompRealm.ts for installed Window globals and inline objects.
		if (relPath.endsWith('StompRealm.ts')) {
			for (const gm of source.matchAll(
				/define(?:Lazy)?Global\(\s*['"]([A-Za-z_$][A-Za-z0-9_$]*)['"]/g,
			)) {
				realmGlobals.add(gm[1]);
			}
			addInterfaceMembers(implemented, 'Window', realmGlobals, relPath);

			// Standalone global Web APIs exposed directly in the realm.
			for (const standalone of [
				'fetch',
				'setTimeout',
				'clearTimeout',
				'setInterval',
				'clearInterval',
				'queueMicrotask',
				'requestAnimationFrame',
				'cancelAnimationFrame',
			]) {
				if (realmGlobals.has(standalone)) {
					addInterfaceMembers(implemented, standalone, [standalone], relPath);
				}
			}

			// Extract inline consoleObj, locationObj, documentObj, fetch Response/Headers,
			// WebSocket, WebTransport, EventSource.
			const blockMappings = [
				{ marker: 'const consoleObj = {', target: 'console' },
				{ marker: 'const locationObj = {', target: 'Location' },
				{ marker: 'const documentObj = {', target: 'Document' },
			];
			for (const { marker, target } of blockMappings) {
				const idx = source.indexOf(marker);
				if (idx !== -1) {
					const openIdx = idx + marker.length - 1;
					const closeIdx = findMatchingBrace(source, openIdx);
					if (closeIdx !== -1) {
						const members = extractObjectLiteralMembers(
							source,
							openIdx + 1,
							closeIdx,
						);
						addInterfaceMembers(implemented, target, members, relPath);
					}
				}
			}

			// Fetch response wrapper in StompRealm.ts.
			if (source.includes("defineLazyGlobal('fetch'")) {
				addInterfaceMembers(
					implemented,
					'Response',
					['status', 'ok', 'url', 'headers', 'text', 'json', 'arrayBuffer'],
					relPath,
				);
				addInterfaceMembers(implemented, 'Headers', ['get', 'has'], relPath);
			}
			if (source.includes("defineLazyGlobal('WebSocket'")) {
				addInterfaceMembers(
					implemented,
					'WebSocket',
					['WebSocket', 'close'],
					relPath,
				);
			}
			if (source.includes("defineLazyGlobal('WebTransport'")) {
				addInterfaceMembers(
					implemented,
					'WebTransport',
					['WebTransport', 'close'],
					relPath,
				);
			}
			if (source.includes("defineLazyGlobal('EventSource'")) {
				addInterfaceMembers(
					implemented,
					'EventSource',
					['EventSource', 'close'],
					relPath,
				);
			}
		}

		// 4. OfflineBrowser.ts exposes getComputedStyle on VirtualPage.
		if (
			relPath.endsWith('OfflineBrowser.ts') &&
			source.includes('getComputedStyle')
		) {
			addInterfaceMembers(implemented, 'Window', ['getComputedStyle'], relPath);
		}

		// 5. DevTools CDP domains.
		if (relPath.startsWith('src/devtools/')) {
			for (const dm of source.matchAll(
				/registerDomain\(\s*['"]([A-Za-z0-9_]+)['"]/g,
			)) {
				cdpDomains.add(dm[1]);
			}
			for (const dm of source.matchAll(/domain:\s*['"]([A-Za-z0-9_]+)['"]/g)) {
				cdpDomains.add(dm[1]);
			}
		}
	}

	// Propagate inherited members along MDN prototype chains.
	for (const [child, parents] of Object.entries(INTERFACE_PARENTS)) {
		if (!implemented.has(child)) continue;
		const childRec = implemented.get(child);
		for (const parent of parents) {
			const parentRec = implemented.get(parent);
			if (!parentRec) continue;
			for (const m of parentRec.members) {
				childRec.members.add(m);
			}
		}
	}

	return {
		repoRoot,
		scannedDirs: SCAN_SUBDIRS,
		scannedFilesCount: scannedFiles.length,
		scannedFiles,
		realmGlobals: [...realmGlobals].sort(),
		cdpDomains: [...cdpDomains].sort(),
		implemented,
	};
}

function pct(num, den) {
	if (!den) return 0;
	return Math.round((num / den) * 1000) / 10;
}

/**
 * Runs mdn_audit_stomp: compares Stomp's src/{realm,vdom,devtools}/ against
 * the MDN Web API catalog and returns structured coverage and missing APIs.
 */
export function auditStompAgainstMdn(catalog, options = {}) {
	const repoRoot = options.repoRoot || DEFAULT_REPO_ROOT;
	const categoryFilter =
		typeof options.category === 'string' && options.category.trim()
			? options.category.trim().toLowerCase()
			: null;
	const baselineOnly = options.baselineOnly !== false;
	const maxMissingPerCategory = Number.isFinite(options.maxMissingPerCategory)
		? Math.max(1, Math.min(50, Math.floor(options.maxMissingPerCategory)))
		: 15;

	const scan = scanStompCodebase(repoRoot);

	const categoryStats = new Map();
	const implementedInterfaces = [];

	let totalCatalogInterfaces = 0;
	let totalCatalogMembers = 0;
	let scopedInterfaces = 0;
	let scopedImplementedInterfaces = 0;
	let scopedPartialInterfaces = 0;
	let scopedFullInterfaces = 0;
	let scopedMembers = 0;
	let scopedImplementedMembers = 0;

	for (const [ifaceName, entry] of Object.entries(catalog.interfaces)) {
		totalCatalogInterfaces++;
		totalCatalogMembers += entry.m.length;

		if (categoryFilter && !entry.c.toLowerCase().includes(categoryFilter)) {
			continue;
		}

		// Standard-track, non-deprecated, non-experimental (+ baseline when baselineOnly).
		const inScope =
			Boolean(entry.s) &&
			!entry.d &&
			!entry.e &&
			(!baselineOnly || Boolean(entry.b));

		const scopedMemberList = entry.m.filter(
			(m) => Boolean(m.s) && !m.d && !m.e && (!baselineOnly || Boolean(m.b)),
		);

		const implRec = scan.implemented.get(ifaceName);

		if (!inScope && !implRec) continue;

		if (!categoryStats.has(entry.c)) {
			categoryStats.set(entry.c, {
				category: entry.c,
				totalInterfaces: 0,
				implementedInterfaces: 0,
				fullInterfaces: 0,
				partialInterfaces: 0,
				missingInterfacesCount: 0,
				totalMembers: 0,
				implementedMembers: 0,
				missingInterfaces: [],
				partialDetails: [],
			});
		}
		const cat = categoryStats.get(entry.c);

		if (inScope) {
			scopedInterfaces++;
			cat.totalInterfaces++;
			const denomMembers = Math.max(scopedMemberList.length, 1);
			scopedMembers += scopedMemberList.length;
			cat.totalMembers += scopedMemberList.length;

			if (implRec) {
				scopedImplementedInterfaces++;
				cat.implementedInterfaces++;

				const matched = [];
				const missing = [];
				for (const m of scopedMemberList) {
					if (
						implRec.members.has(m.n) ||
						(m.k === 'ctor' && implRec.members.has(ifaceName))
					) {
						matched.push(m.n);
					} else {
						missing.push(m.n);
					}
				}
				scopedImplementedMembers += matched.length;
				cat.implementedMembers += matched.length;

				const memberCov =
					scopedMemberList.length === 0
						? 100
						: pct(matched.length, denomMembers);
				const isFull = scopedMemberList.length === 0 || missing.length === 0;
				if (isFull) {
					scopedFullInterfaces++;
					cat.fullInterfaces++;
				} else {
					scopedPartialInterfaces++;
					cat.partialInterfaces++;
					cat.partialDetails.push({
						interface: ifaceName,
						implementedMembers: matched.length,
						totalBaselineMembers: scopedMemberList.length,
						memberCoveragePct: memberCov,
						missingMembersCount: missing.length,
						topMissingMembers: missing.slice(0, 12),
						mdnUrl: formatMdnUrl(entry.u),
					});
				}

				implementedInterfaces.push({
					interface: ifaceName,
					category: entry.c,
					files: [...implRec.files].sort(),
					implementedMembers: matched.length,
					totalBaselineMembers: scopedMemberList.length,
					memberCoveragePct: memberCov,
					matchedMembers: matched.sort(),
					missingMembers: missing.sort(),
					mdnUrl: formatMdnUrl(entry.u),
				});
			} else {
				cat.missingInterfacesCount++;
				cat.missingInterfaces.push({
					interface: ifaceName,
					baselineMembers: scopedMemberList.length,
					mdnUrl: formatMdnUrl(entry.u),
				});
			}
		}
	}

	const categories = [...categoryStats.values()]
		.map((cat) => {
			cat.missingInterfaces.sort(
				(a, b) =>
					b.baselineMembers - a.baselineMembers ||
					a.interface.localeCompare(b.interface),
			);
			cat.partialDetails.sort(
				(a, b) =>
					b.missingMembersCount - a.missingMembersCount ||
					a.interface.localeCompare(b.interface),
			);
			return {
				category: cat.category,
				totalInterfaces: cat.totalInterfaces,
				implementedInterfaces: cat.implementedInterfaces,
				fullInterfaces: cat.fullInterfaces,
				partialInterfaces: cat.partialInterfaces,
				missingInterfacesCount: cat.missingInterfacesCount,
				interfaceCoveragePct: pct(
					cat.implementedInterfaces,
					cat.totalInterfaces,
				),
				totalMembers: cat.totalMembers,
				implementedMembers: cat.implementedMembers,
				memberCoveragePct: pct(cat.implementedMembers, cat.totalMembers),
				partialInterfacesDetail: cat.partialDetails,
				topMissingInterfaces: cat.missingInterfaces.slice(
					0,
					maxMissingPerCategory,
				),
			};
		})
		.sort((a, b) => a.category.localeCompare(b.category));

	implementedInterfaces.sort(
		(a, b) =>
			b.memberCoveragePct - a.memberCoveragePct ||
			a.interface.localeCompare(b.interface),
	);

	return {
		bcdVersion: catalog.bcdVersion,
		catalogGeneratedAt: catalog.generatedAt,
		scope: baselineOnly
			? 'standard-track, non-deprecated, non-experimental, cross-browser baseline (Chrome + Firefox + Safari)'
			: 'standard-track, non-deprecated, non-experimental',
		scanned: {
			directories: scan.scannedDirs,
			filesCount: scan.scannedFilesCount,
			realmGlobals: scan.realmGlobals,
			cdpDomains: scan.cdpDomains,
		},
		totals: {
			catalogInterfaces: totalCatalogInterfaces,
			catalogMembers: totalCatalogMembers,
			scopedInterfaces,
			implementedInterfaces: scopedImplementedInterfaces,
			fullInterfaces: scopedFullInterfaces,
			partialInterfaces: scopedPartialInterfaces,
			missingInterfaces: scopedInterfaces - scopedImplementedInterfaces,
			interfaceCoveragePct: pct(scopedImplementedInterfaces, scopedInterfaces),
			scopedMembers,
			implementedMembers: scopedImplementedMembers,
			missingMembers: scopedMembers - scopedImplementedMembers,
			memberCoveragePct: pct(scopedImplementedMembers, scopedMembers),
		},
		implementedInterfaces,
		categories,
	};
}

const BATCH_DEFINITIONS = [
	// P0: Core DOM / Events / Fetch / URL / Storage / Window & Timers
	{
		id: 'P0-DOM-Core',
		priority: 'P0',
		title:
			'Core DOM Completion (Document, Element, Node, ShadowRoot, Range, Parser)',
		categories: ['DOM'],
		targetFiles: ['src/vdom/VirtualDOM.ts', 'src/realm/StompRealm.ts'],
		focusInterfaces: [
			'Document',
			'Element',
			'Node',
			'ShadowRoot',
			'Range',
			'DOMParser',
			'XMLSerializer',
			'AbortController',
			'AbortSignal',
			'DOMException',
			'NodeList',
			'HTMLCollection',
			'Attr',
			'TreeWalker',
			'DOMRect',
		],
		acceptanceCriteria:
			'Expose VirtualDocument/VirtualElement/VirtualNode/ShadowRoot/Range/DOMParser/AbortController inside StompRealm with spec-compliant member coverage and pass unit tests.',
	},
	{
		id: 'P0-Events',
		priority: 'P0',
		title: 'DOM Event Subclasses & Dispatch Parity',
		categories: ['Events'],
		targetFiles: ['src/vdom/VirtualDOM.ts', 'src/realm/StompRealm.ts'],
		focusInterfaces: [
			'Event',
			'EventTarget',
			'CustomEvent',
			'UIEvent',
			'MouseEvent',
			'KeyboardEvent',
			'InputEvent',
			'FocusEvent',
			'PointerEvent',
			'MessageEvent',
			'ErrorEvent',
			'PromiseRejectionEvent',
			'CloseEvent',
			'ProgressEvent',
			'StorageEvent',
		],
		acceptanceCriteria:
			'Implement core Event constructors and properties (key/code, clientX/clientY, data/origin, reason/code) and register constructors on StompRealm globalThis.',
	},
	{
		id: 'P0-Fetch-URL',
		priority: 'P0',
		title: 'Fetch Platform Objects, URL, and Text Encoding',
		categories: ['Fetch & Network', 'URL & Encoding'],
		targetFiles: ['src/realm/StompRealm.ts', 'src/realm/environment.ts'],
		focusInterfaces: [
			'Headers',
			'Request',
			'Response',
			'fetch',
			'FormData',
			'Blob',
			'File',
			'XMLHttpRequest',
			'URL',
			'URLSearchParams',
			'TextEncoder',
			'TextDecoder',
			'atob',
			'btoa',
			'structuredClone',
		],
		acceptanceCriteria:
			'Replace minimal Response/Headers stubs with full Headers/Request/Response/Blob/FormData classes, expose URL/URLSearchParams/TextEncoder/TextDecoder/atob/btoa/structuredClone in realm.',
	},
	{
		id: 'P0-Storage-Window',
		priority: 'P0',
		title: 'Storage, Cookies, IndexedDB, and Window Globals',
		categories: ['Storage & Cookies', 'Window & Timers'],
		targetFiles: ['src/realm/environment.ts', 'src/realm/StompRealm.ts'],
		focusInterfaces: [
			'Window',
			'Navigator',
			'Screen',
			'console',
			'Storage',
			'StorageManager',
			'IDBFactory',
			'IDBDatabase',
			'IDBObjectStore',
			'IDBTransaction',
			'IDBRequest',
			'reportError',
		],
		acceptanceCriteria:
			'Complete Window/Navigator/Screen/console surface, wire StorageEvent on storage mutations, and provide partitioned virtual IndexedDB facade.',
	},

	// P1: CSSOM / Observers / Streams / WebCrypto / HTML & Forms / Performance
	{
		id: 'P1-CSSOM',
		priority: 'P1',
		title: 'CSSOM Rules, Computed Styles, and Media Queries',
		categories: ['CSSOM & Styling'],
		targetFiles: [
			'src/vdom/ScopedCSS.ts',
			'src/vdom/VirtualDOM.ts',
			'src/realm/StompRealm.ts',
		],
		focusInterfaces: [
			'CSSStyleDeclaration',
			'CSSStyleSheet',
			'CSSRule',
			'CSSStyleRule',
			'CSSMediaRule',
			'CSS',
			'MediaQueryList',
			'StyleSheetList',
			'FontFace',
			'FontFaceSet',
		],
		acceptanceCriteria:
			'Expose getComputedStyle(), matchMedia(), CSS.supports/escape, and live CSSStyleSheet/CSSRule inspection backed by ScopedStyleEngine.',
	},
	{
		id: 'P1-Observers',
		priority: 'P1',
		title: 'Observers (Intersection, Resize, Performance, Reporting)',
		categories: ['Observers'],
		targetFiles: [
			'src/vdom/VirtualDOM.ts',
			'src/vdom/MutationRing.ts',
			'src/realm/StompRealm.ts',
		],
		focusInterfaces: [
			'MutationObserver',
			'MutationRecord',
			'IntersectionObserver',
			'IntersectionObserverEntry',
			'ResizeObserver',
			'ResizeObserverEntry',
			'PerformanceObserver',
			'PerformanceObserverEntryList',
		],
		acceptanceCriteria:
			'Expose MutationObserver in realm and add IntersectionObserver/ResizeObserver backed by LayoutGeometryCache plus PerformanceObserver.',
	},
	{
		id: 'P1-Streams',
		priority: 'P1',
		title: 'WHATWG Streams and Compression',
		categories: ['Streams'],
		targetFiles: ['src/realm/StompRealm.ts', 'src/realm/environment.ts'],
		focusInterfaces: [
			'ReadableStream',
			'ReadableStreamDefaultReader',
			'ReadableStreamDefaultController',
			'WritableStream',
			'WritableStreamDefaultWriter',
			'TransformStream',
			'ByteLengthQueuingStrategy',
			'CountQueuingStrategy',
			'CompressionStream',
			'DecompressionStream',
		],
		acceptanceCriteria:
			'Expose spec-compliant ReadableStream/WritableStream/TransformStream and wire Response.body as a real ReadableStream.',
	},
	{
		id: 'P1-WebCrypto',
		priority: 'P1',
		title: 'Web Crypto API (Crypto, SubtleCrypto, CryptoKey)',
		categories: ['WebCrypto'],
		targetFiles: ['src/realm/StompRealm.ts', 'src/realm/environment.ts'],
		focusInterfaces: ['Crypto', 'SubtleCrypto', 'CryptoKey'],
		acceptanceCriteria:
			'Expose virtualized crypto.getRandomValues, crypto.randomUUID, and SubtleCrypto (digest, sign, verify, encrypt, decrypt, importKey, generateKey) in secure contexts.',
	},
	{
		id: 'P1-HTML-Performance',
		priority: 'P1',
		title: 'Core HTML Element Subclasses and Performance Timing',
		categories: ['HTML & Forms', 'Performance & Timing'],
		targetFiles: ['src/vdom/VirtualDOM.ts', 'src/realm/StompRealm.ts'],
		focusInterfaces: [
			'HTMLElement',
			'HTMLInputElement',
			'HTMLFormElement',
			'HTMLAnchorElement',
			'HTMLImageElement',
			'HTMLScriptElement',
			'HTMLIFrameElement',
			'HTMLTemplateElement',
			'HTMLButtonElement',
			'HTMLSelectElement',
			'HTMLTextAreaElement',
			'Performance',
			'PerformanceEntry',
			'PerformanceMark',
			'PerformanceMeasure',
			'PerformanceNavigationTiming',
			'PerformanceResourceTiming',
		],
		acceptanceCriteria:
			'Provide reflected properties for common HTML element tags (form/input/anchor/script/iframe/template) and a realm-local Performance timeline.',
	},

	// P2: Canvas / WebGL / Audio / Workers / Navigation / WebRTC & Sockets / Security
	{
		id: 'P2-Canvas-WebGL',
		priority: 'P2',
		title: 'Canvas 2D, OffscreenCanvas, and WebGL/WebGPU Surfaces',
		categories: ['Canvas & Graphics', 'WebGL & WebGPU'],
		targetFiles: [
			'src/vdom/ViewportHost.ts',
			'src/vdom/VirtualDOM.ts',
			'src/realm/StompRealm.ts',
		],
		focusInterfaces: [
			'HTMLCanvasElement',
			'CanvasRenderingContext2D',
			'OffscreenCanvas',
			'ImageData',
			'ImageBitmap',
			'Path2D',
			'WebGLRenderingContext',
			'WebGL2RenderingContext',
		],
		acceptanceCriteria:
			'Support Canvas 2D command recording or host ViewportHost bridge for HTMLCanvasElement/OffscreenCanvas and stub/proxy WebGL contexts.',
	},
	{
		id: 'P2-Audio-Media',
		priority: 'P2',
		title: 'Web Audio and HTML Media Elements',
		categories: ['Audio & Media'],
		targetFiles: ['src/vdom/VirtualDOM.ts', 'src/realm/StompRealm.ts'],
		focusInterfaces: [
			'HTMLMediaElement',
			'HTMLAudioElement',
			'HTMLVideoElement',
			'AudioContext',
			'AudioNode',
			'GainNode',
			'AnalyserNode',
			'MediaStream',
		],
		acceptanceCriteria:
			'Provide HTMLMediaElement playback state surface and virtualized AudioContext graph.',
	},
	{
		id: 'P2-Workers-Messaging',
		priority: 'P2',
		title: 'Workers, ServiceWorkers, and Cross-Context Messaging',
		categories: ['Workers & ServiceWorkers', 'WebRTC & Sockets'],
		targetFiles: [
			'src/vdom/WorkerPool.ts',
			'src/realm/StompRealm.ts',
			'src/realm/environment.ts',
		],
		focusInterfaces: [
			'Worker',
			'SharedWorker',
			'ServiceWorker',
			'ServiceWorkerContainer',
			'ServiceWorkerRegistration',
			'BroadcastChannel',
			'MessageChannel',
			'MessagePort',
			'WebSocket',
			'WebTransport',
			'EventSource',
			'RTCPeerConnection',
		],
		acceptanceCriteria:
			'Expose guest Worker/MessageChannel/BroadcastChannel backed by WorkerPool and complete WebSocket/WebTransport/EventSource event and property surfaces.',
	},
	{
		id: 'P2-Navigation-Security',
		priority: 'P2',
		title: 'History, Navigation API, and Permissions/Credentials',
		categories: ['Navigation & History', 'Security & Permissions'],
		targetFiles: ['src/realm/environment.ts', 'src/realm/StompRealm.ts'],
		focusInterfaces: [
			'History',
			'Location',
			'Navigation',
			'NavigationHistoryEntry',
			'Permissions',
			'PermissionStatus',
			'CredentialsContainer',
		],
		acceptanceCriteria:
			'Implement History (pushState/replaceState/back/forward/go/state), complete Location, and expose partitioned Permissions/Credentials stubs.',
	},
];

/**
 * Runs mdn_sweep_plan: aggregates missing MDN APIs and partial-interface gaps
 * into actionable P0, P1, and P2 implementation batches.
 */
export function buildSweepPlan(catalog, options = {}) {
	const priorityFilter =
		typeof options.priority === 'string' && options.priority.trim()
			? options.priority.trim().toUpperCase()
			: null;

	const audit = auditStompAgainstMdn(catalog, {
		repoRoot: options.repoRoot,
		baselineOnly: options.baselineOnly !== false,
		maxMissingPerCategory: 50,
	});

	const implByName = new Map(
		audit.implementedInterfaces.map((item) => [item.interface, item]),
	);

	const batches = [];
	for (const def of BATCH_DEFINITIONS) {
		if (priorityFilter && def.priority !== priorityFilter) continue;

		const missingFocus = [];
		const partialFocus = [];
		let totalMissingMembers = 0;

		for (const ifaceName of def.focusInterfaces) {
			const entry = catalog.interfaces[ifaceName];
			if (!entry) continue;
			const baselineStdMembers = entry.m.filter(
				(m) => m.s && !m.d && !m.e && m.b,
			);
			const impl = implByName.get(ifaceName);

			if (!impl) {
				missingFocus.push({
					interface: ifaceName,
					category: entry.c,
					baselineMembers: baselineStdMembers.length,
					mdnUrl: formatMdnUrl(entry.u),
				});
				totalMissingMembers += baselineStdMembers.length;
			} else if (impl.missingMembers.length > 0) {
				partialFocus.push({
					interface: ifaceName,
					category: entry.c,
					implementedMembers: impl.implementedMembers,
					totalBaselineMembers: impl.totalBaselineMembers,
					memberCoveragePct: impl.memberCoveragePct,
					missingMembersCount: impl.missingMembers.length,
					topMissingMembers: impl.missingMembers.slice(0, 12),
					mdnUrl: impl.mdnUrl,
				});
				totalMissingMembers += impl.missingMembers.length;
			}
		}

		// Category totals for context.
		const relatedCategories = audit.categories.filter((c) =>
			def.categories.includes(c.category),
		);
		const categoryMissingInterfaces = relatedCategories.reduce(
			(sum, c) => sum + c.missingInterfacesCount,
			0,
		);

		batches.push({
			id: def.id,
			priority: def.priority,
			title: def.title,
			categories: def.categories,
			targetFiles: def.targetFiles,
			focusStats: {
				focusInterfaces: def.focusInterfaces.length,
				missingFocusInterfaces: missingFocus.length,
				partialFocusInterfaces: partialFocus.length,
				missingMembersAcrossFocus: totalMissingMembers,
				categoryTotalMissingInterfaces: categoryMissingInterfaces,
			},
			partialInterfacesToComplete: partialFocus,
			missingInterfacesToImplement: missingFocus,
			acceptanceCriteria: def.acceptanceCriteria,
		});
	}

	const summaryByPriority = {};
	for (const prio of ['P0', 'P1', 'P2']) {
		const cats = PRIORITY_CATEGORIES[prio];
		const matching = audit.categories.filter((c) => cats.includes(c.category));
		const totalIfaces = matching.reduce((s, c) => s + c.totalInterfaces, 0);
		const implIfaces = matching.reduce(
			(s, c) => s + c.implementedInterfaces,
			0,
		);
		const totalMem = matching.reduce((s, c) => s + c.totalMembers, 0);
		const implMem = matching.reduce((s, c) => s + c.implementedMembers, 0);
		summaryByPriority[prio] = {
			categories: cats,
			totalBaselineInterfaces: totalIfaces,
			implementedInterfaces: implIfaces,
			missingInterfaces: totalIfaces - implIfaces,
			interfaceCoveragePct: pct(implIfaces, totalIfaces),
			totalBaselineMembers: totalMem,
			implementedMembers: implMem,
			missingMembers: totalMem - implMem,
			memberCoveragePct: pct(implMem, totalMem),
		};
	}

	return {
		bcdVersion: catalog.bcdVersion,
		priorityFilter,
		overallTotals: audit.totals,
		summaryByPriority,
		batches,
	};
}

export function loadDefaultAudit(options = {}) {
	const catalog = loadCatalog();
	return auditStompAgainstMdn(catalog, options);
}
