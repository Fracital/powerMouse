import assert from 'node:assert/strict';
import test from 'node:test';
import { createShadowFrame } from '../../dist/vdom.mjs';

function createFakeHostDocument(options = {}) {
	let idCounter = 0;
	const getRect =
		typeof options.getRect === 'function' ? options.getRect : null;

	function makeStyle() {
		const map = new Map();
		return {
			get cssText() {
				return Array.from(map.entries())
					.map(([k, v]) => `${k}: ${v}`)
					.join('; ');
			},
			set cssText(val) {
				map.clear();
				for (const part of String(val).split(';')) {
					const idx = part.indexOf(':');
					if (idx === -1) continue;
					const k = part.slice(0, idx).trim();
					const v = part.slice(idx + 1).trim();
					if (k) map.set(k, v);
				}
			},
			setProperty(name, value) {
				map.set(name, String(value));
			},
			removeProperty(name) {
				map.delete(name);
			},
			getPropertyValue(name) {
				return map.get(name) ?? '';
			},
		};
	}

	function makeNode(nodeType, tagName = '') {
		const attrs = new Map();
		const listeners = new Map();
		let textVal = '';
		const node = {
			_id: ++idCounter,
			nodeType,
			tagName: tagName.toUpperCase(),
			parentNode: null,
			childNodes: [],
			style: makeStyle(),
			shadowRoot: null,
			scrollTop: 0,
			scrollLeft: 0,
			get textContent() {
				if (nodeType === 3 || nodeType === 8) return textVal;
				if (node.childNodes.length === 0) return textVal;
				return node.childNodes.map((c) => c.textContent ?? '').join('');
			},
			set textContent(v) {
				textVal = String(v ?? '');
				node.childNodes = [];
			},
			get className() {
				return attrs.get('class') ?? '';
			},
			set className(v) {
				attrs.set('class', String(v ?? ''));
			},
			setAttribute(name, value) {
				attrs.set(name, String(value));
			},
			getAttribute(name) {
				return attrs.has(name) ? attrs.get(name) : null;
			},
			removeAttribute(name) {
				attrs.delete(name);
			},
			appendChild(child) {
				if (child.parentNode) child.parentNode.removeChild(child);
				child.parentNode = node;
				node.childNodes.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (!ref) return node.appendChild(child);
				if (child.parentNode) child.parentNode.removeChild(child);
				const idx = node.childNodes.indexOf(ref);
				child.parentNode = node;
				if (idx === -1) node.childNodes.push(child);
				else node.childNodes.splice(idx, 0, child);
				return child;
			},
			removeChild(child) {
				const idx = node.childNodes.indexOf(child);
				if (idx !== -1) node.childNodes.splice(idx, 1);
				child.parentNode = null;
				return child;
			},
			attachShadow({ mode }) {
				const sr = makeNode(11, '#shadow-root');
				sr.mode = mode;
				sr.host = node;
				node._closedShadow = sr;
				if (mode === 'open') node.shadowRoot = sr;
				return sr;
			},
			addEventListener(type, fn, opts) {
				const capture =
					typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
				const key = `${type}:${capture ? 'c' : 'b'}`;
				if (!listeners.has(key)) listeners.set(key, []);
				listeners.get(key).push(fn);
			},
			removeEventListener(type, fn, opts) {
				const capture =
					typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
				const key = `${type}:${capture ? 'c' : 'b'}`;
				const arr = listeners.get(key);
				if (!arr) return;
				const idx = arr.indexOf(fn);
				if (idx !== -1) arr.splice(idx, 1);
			},
			dispatchEvent(rawEvent) {
				const ev = {
					bubbles: true,
					cancelable: true,
					...rawEvent,
					target: rawEvent.target ?? node,
					_stopped: false,
					stopPropagation() {
						ev._stopped = true;
					},
				};
				const path = [];
				let cur = node;
				while (cur) {
					path.push(cur);
					cur = cur.parentNode;
				}
				// Capture phase from shadow root down to target.
				for (let i = path.length - 1; i >= 0 && !ev._stopped; i--) {
					const list = path[i]._listeners?.get(`${ev.type}:c`);
					if (list) {
						for (const fn of list.slice()) fn(ev);
					}
				}
				// Bubble phase from target up to shadow root.
				for (let i = 0; i < path.length && !ev._stopped; i++) {
					const list = path[i]._listeners?.get(`${ev.type}:b`);
					if (list) {
						for (const fn of list.slice()) fn(ev);
					}
					if (!ev.bubbles) break;
				}
				return true;
			},
			_listeners: listeners,
		};
		if (getRect && nodeType === 1) {
			node.getBoundingClientRect = () => {
				const r = getRect(node) ?? { x: 0, y: 0, width: 0, height: 0 };
				return {
					x: r.x,
					y: r.y,
					width: r.width,
					height: r.height,
					top: r.top ?? r.y,
					left: r.left ?? r.x,
					right: r.right ?? r.x + r.width,
					bottom: r.bottom ?? r.y + r.height,
				};
			};
		}
		return node;
	}

	const createdTags = [];
	return {
		createdTags,
		createElement(tag) {
			createdTags.push(String(tag).toLowerCase());
			return makeNode(1, tag);
		},
		createTextNode(text) {
			const n = makeNode(3);
			n.textContent = text;
			return n;
		},
		createComment(text) {
			const n = makeNode(8);
			n.textContent = text;
			return n;
		},
	};
}

function findHostNodeById(root, id) {
	if (!root) return null;
	if (root.nodeType === 1 && root.getAttribute('id') === id) return root;
	for (const child of root.childNodes ?? []) {
		const hit = findHostNodeById(child, id);
		if (hit) return hit;
	}
	return null;
}

test('Worker-DOM Browser Engine: exposes 65+ lazy MDN Web Platform APIs inside ShadowFrame with zero <iframe>', async () => {
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');
	const frame = createShadowFrame(container, {
		tabId: 'compat-apis',
		url: 'https://app.example/dashboard',
		hostDocument: hostDoc,
		inProcess: true,
	});

	const requiredGlobals = [
		'window',
		'document',
		'navigator',
		'location',
		'history',
		'fetch',
		'XMLHttpRequest',
		'WebSocket',
		'MutationObserver',
		'ResizeObserver',
		'IntersectionObserver',
		'PerformanceObserver',
		'ReportingObserver',
		'HTMLElement',
		'HTMLCanvasElement',
		'HTMLMediaElement',
		'HTMLVideoElement',
		'HTMLAudioElement',
		'SVGElement',
		'customElements',
		'DOMParser',
		'indexedDB',
		'caches',
		'cookieStore',
		'navigation',
		'crypto',
		'performance',
		'URL',
		'URLSearchParams',
		'AbortController',
		'ReadableStream',
		'WritableStream',
		'TransformStream',
		'CompressionStream',
		'DecompressionStream',
		'BroadcastChannel',
		'MessageChannel',
		'Worker',
		'SharedWorker',
		'AudioContext',
		'OfflineAudioContext',
		'RTCPeerConnection',
		'MediaStream',
		'CanvasRenderingContext2D',
		'OffscreenCanvas',
		'ImageData',
		'Path2D',
		'DOMMatrix',
		'WebGLRenderingContext',
		'WebGL2RenderingContext',
		'MediaSource',
		'EventSource',
		'FileReader',
		'Notification',
		'visualViewport',
		'FontFace',
		'CSSStyleSheet',
		'CSS',
		'Range',
		'TreeWalker',
		'NodeIterator',
		'XPathResult',
		'getComputedStyle',
		'matchMedia',
	];

	const missing = [];
	for (const name of requiredGlobals) {
		const t = await frame.eval(`typeof globalThis.${name}`);
		if (t === 'undefined') missing.push(name);
	}
	assert.deepEqual(missing, [], `Missing globals: ${missing.join(', ')}`);

	// Verify navigator extensions + actual instantiation of Canvas 2D, WebGL, AudioContext, RTCPeerConnection, CSS.supports
	const probe = await frame.eval(`(() => {
		const navOk =
			typeof navigator.permissions === 'object' &&
			typeof navigator.locks === 'object' &&
			typeof navigator.geolocation === 'object' &&
			typeof navigator.mediaDevices === 'object' &&
			typeof navigator.storage === 'object' &&
			typeof navigator.connection === 'object';
		const oc = new OffscreenCanvas(64, 64);
		const ctx2d = oc.getContext('2d');
		ctx2d.fillStyle = '#ff00aa';
		ctx2d.fillRect(0, 0, 10, 10);
		const gl = new OffscreenCanvas(32, 32).getContext('webgl2');
		const ac = new AudioContext();
		const pc = new RTCPeerConnection();
		const dc = pc.createDataChannel('sync');
		const cssOk = CSS.supports('display', 'grid') && CSS.escape('a.b') === 'a\\\\.b';
		ac.close();
		pc.close();
		return JSON.stringify({
			navOk,
			has2d: Boolean(ctx2d),
			hasGl: Boolean(gl),
			dcLabel: dc.label,
			cssOk,
		});
	})()`);
	const parsed = JSON.parse(probe);
	assert.equal(parsed.navOk, true);
	assert.equal(parsed.has2d, true);
	assert.equal(parsed.hasGl, true);
	assert.equal(parsed.dcLabel, 'sync');
	assert.equal(parsed.cssOk, true);
	assert.equal(hostDoc.createdTags.includes('iframe'), false);

	frame.dispose();
});

test('Worker-DOM Browser Engine: executes inline + external <script> in order, loads <link rel=stylesheet>, and runs interactive mini-SPA', async () => {
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');
	const navigated = [];

	const resources = new Map([
		[
			'https://spa.example/app.js',
			'window.__order.push("external:" + (document.currentScript && document.currentScript.getAttribute("src"))); const root = document.getElementById("root"); const btn = document.createElement("button"); btn.id = "inc"; btn.textContent = "Count: 1"; root.appendChild(btn);',
		],
		['https://spa.example/theme.css', '#root { color: rgb(255, 0, 170); }'],
	]);

	const frame = createShadowFrame(container, {
		tabId: 'compat-spa',
		url: 'https://spa.example/',
		hostDocument: hostDoc,
		inProcess: true,
		fetchResource: async (url) => {
			if (!resources.has(url)) throw new Error(`404: ${url}`);
			return resources.get(url);
		},
		onNavigate: (url) => navigated.push(url),
	});

	frame.loadHTML(
		`<!doctype html>
		<html>
			<head>
				<link rel="stylesheet" href="/theme.css">
				<script>window.__order = ["inline-1"]; document.addEventListener("DOMContentLoaded", () => window.__order.push("dcl"));</script>
			</head>
			<body>
				<div id="root"></div>
				<script src="/app.js"></script>
				<script>window.__order.push("inline-2");</script>
				<script type="application/json">{"ignored":true}</script>
			</body>
		</html>`,
		'https://spa.example/',
	);

	// Allow async external script + stylesheet fetches to settle.
	await new Promise((r) => setTimeout(r, 40));

	const stateJson = await frame.eval(`JSON.stringify({
		order: window.__order,
		btnText: document.getElementById('inc')?.textContent ?? null,
		rootColor: getComputedStyle(document.getElementById('root')).color,
	})`);
	const state = JSON.parse(stateJson);
	assert.deepEqual(state.order, [
		'inline-1',
		'external:/app.js',
		'inline-2',
		'dcl',
	]);
	assert.equal(state.btnText, 'Count: 1');
	assert.equal(state.rootColor, 'rgb(255, 0, 170)');
	assert.equal(hostDoc.createdTags.includes('iframe'), false);

	frame.dispose();
});

test('Worker-DOM Browser Engine: ES Modules + Import Maps (exact, prefix, scopes, named/default/namespace, circular deps, import.meta.url)', async () => {
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');

	const modules = new Map([
		[
			'https://esm.example/lib/math.mjs',
			`export const PI = 3.14;
export function add(a, b) { return a + b; }
export default function mul(a, b) { return a * b; }`,
		],
		[
			'https://esm.example/lib/math-scoped.mjs',
			`export function add(a, b) { return (a + b) * 10; }
export const sourceUrl = import.meta.url;`,
		],
		[
			'https://esm.example/lib/utils/format.mjs',
			`export default function format(label, val) { return label + '=' + val; }
export const utilMeta = import.meta.url;`,
		],
		[
			'https://esm.example/lib/circA.mjs',
			`import { getFromB } from './circB.mjs';
export const valueA = 'A';
export function readCycle() { return valueA + '->' + getFromB(); }`,
		],
		[
			'https://esm.example/lib/circB.mjs',
			`import * as modA from './circA.mjs';
export const valueB = 'B';
export function getFromB() { return valueB + '(' + modA.valueA + ')'; }`,
		],
		[
			'https://esm.example/scoped/entry.mjs',
			`import { add, sourceUrl } from 'pkg/math';
window.__scopedResult = {
	sum: add(2, 3),
	sourceUrl,
	entryUrl: import.meta.url,
};`,
		],
		[
			'https://esm.example/main.mjs',
			`import mul, { add, PI } from 'pkg/math';
import * as mathNs from 'pkg/math';
import format, { utilMeta } from 'utils/format.mjs';
import { readCycle } from './lib/circA.mjs';

window.__mainResult = {
	sum: add(4, 5),
	prod: mul(3, 7),
	nsPi: mathNs.PI,
	nsSum: mathNs.add(10, 20),
	pi: PI,
	formatted: format('ok', 42),
	utilMeta,
	cycle: readCycle(),
	mainMeta: import.meta.url,
};`,
		],
	]);

	const errors = [];
	const frame = createShadowFrame(container, {
		tabId: 'compat-esm',
		url: 'https://esm.example/index.html',
		hostDocument: hostDoc,
		inProcess: true,
		fetchResource: async (url) => {
			if (!modules.has(url)) throw new Error(`404: ${url}`);
			return modules.get(url);
		},
		onError: (err) => errors.push(err.message),
	});

	frame.loadHTML(
		`<!doctype html>
		<html>
			<head>
				<script type="importmap">
					{
						"imports": {
							"pkg/math": "/lib/math.mjs",
							"utils/": "/lib/utils/"
						},
						"scopes": {
							"/scoped/": {
								"pkg/math": "/lib/math-scoped.mjs"
							}
						}
					}
				</script>
			</head>
			<body>
				<script type="module" src="/main.mjs"></script>
				<script type="module" src="/scoped/entry.mjs"></script>
				<script type="module">
					import format from 'utils/format.mjs';
					window.__inlineModule = {
						label: format('inline', 7),
						metaUrl: import.meta.url,
					};
				</script>
			</body>
		</html>`,
		'https://esm.example/index.html',
	);

	await new Promise((r) => setTimeout(r, 60));

	assert.deepEqual(errors, []);
	const resultJson = await frame.eval(`JSON.stringify({
		main: window.__mainResult,
		scoped: window.__scopedResult,
		inline: window.__inlineModule,
	})`);
	const res = JSON.parse(resultJson);

	assert.deepEqual(res.main, {
		sum: 9,
		prod: 21,
		nsPi: 3.14,
		nsSum: 30,
		pi: 3.14,
		formatted: 'ok=42',
		utilMeta: 'https://esm.example/lib/utils/format.mjs',
		cycle: 'A->B(A)',
		mainMeta: 'https://esm.example/main.mjs',
	});
	assert.deepEqual(res.scoped, {
		sum: 50,
		sourceUrl: 'https://esm.example/lib/math-scoped.mjs',
		entryUrl: 'https://esm.example/scoped/entry.mjs',
	});
	assert.equal(res.inline.label, 'inline=7');
	assert.ok(
		res.inline.metaUrl.startsWith(
			'https://esm.example/index.html#inline-module-',
		),
	);
	assert.equal(hostDoc.createdTags.includes('iframe'), false);

	frame.dispose();
});

test('Worker-DOM Browser Engine: defer & async script execution ordering (blocking -> defer/module -> DOMContentLoaded -> load, async non-blocking)', async () => {
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');

	const scripts = new Map([
		[
			'https://order.example/defer-1.js',
			{ delay: 15, code: 'window.__seq.push("defer-1");' },
		],
		[
			'https://order.example/mod-1.mjs',
			{ delay: 5, code: 'window.__seq.push("mod-1");' },
		],
		[
			'https://order.example/defer-2.js',
			{ delay: 1, code: 'window.__seq.push("defer-2");' },
		],
		[
			'https://order.example/async-slow.js',
			{ delay: 65, code: 'window.__seq.push("async-slow");' },
		],
	]);

	const frame = createShadowFrame(container, {
		tabId: 'compat-order',
		url: 'https://order.example/',
		hostDocument: hostDoc,
		inProcess: true,
		fetchResource: async (url) => {
			const entry = scripts.get(url);
			if (!entry) throw new Error(`404: ${url}`);
			await new Promise((r) => setTimeout(r, entry.delay));
			return entry.code;
		},
	});

	frame.loadHTML(
		`<!doctype html>
		<html>
			<head>
				<script>
					window.__seq = ['blocking-1'];
					document.addEventListener('DOMContentLoaded', () => window.__seq.push('DOMContentLoaded'));
					window.addEventListener('load', () => window.__seq.push('load'));
				</script>
				<script src="/async-slow.js" async></script>
				<script src="/defer-1.js" defer></script>
				<script type="module" src="/mod-1.mjs"></script>
				<script type="module">window.__seq.push('mod-inline');</script>
				<script src="/defer-2.js" defer></script>
			</head>
			<body>
				<script>window.__seq.push('blocking-2');</script>
			</body>
		</html>`,
		'https://order.example/',
	);

	// Wait for blocking + deferred + DCL + load, before async-slow finishes.
	await new Promise((r) => setTimeout(r, 40));
	const beforeAsync = JSON.parse(
		await frame.eval('JSON.stringify(window.__seq)'),
	);
	assert.deepEqual(beforeAsync, [
		'blocking-1',
		'blocking-2',
		'defer-1',
		'mod-1',
		'mod-inline',
		'defer-2',
		'DOMContentLoaded',
		'load',
	]);

	// Wait for async-slow to arrive and execute without having blocked earlier stages.
	await new Promise((r) => setTimeout(r, 50));
	const afterAsync = JSON.parse(
		await frame.eval('JSON.stringify(window.__seq)'),
	);
	assert.deepEqual(afterAsync, [
		'blocking-1',
		'blocking-2',
		'defer-1',
		'mod-1',
		'mod-inline',
		'defer-2',
		'DOMContentLoaded',
		'load',
		'async-slow',
	]);
	assert.equal(hostDoc.createdTags.includes('iframe'), false);

	frame.dispose();
});

test('Worker-DOM Browser Engine: real layout geometry feedback (WIRE_OP.LAYOUT_SYNC) from closed ShadowRoot to guest JS', async () => {
	const rectById = new Map([
		['hero', { x: 24, y: 80, width: 640, height: 320 }],
		['sidebar', { x: 680, y: 80, width: 240, height: 500 }],
		['card', { x: 40, y: 120, width: 300, height: 180 }],
	]);

	const hostDoc = createFakeHostDocument({
		getRect: (node) => rectById.get(node.getAttribute('id')) ?? null,
	});
	const container = hostDoc.createElement('div');

	const frame = createShadowFrame(container, {
		tabId: 'compat-layout',
		url: 'https://layout.example/',
		hostDocument: hostDoc,
		inProcess: true,
	});

	frame.loadHTML(
		`<!doctype html>
		<html>
			<body>
				<header id="hero">Hero</header>
				<aside id="sidebar">Sidebar</aside>
				<section id="card">Card</section>
			</body>
		</html>`,
		'https://layout.example/',
	);
	frame.viewport.flush();

	const initialJson = await frame.eval(`(() => {
		const measure = (id) => {
			const el = document.getElementById(id);
			const r = el.getBoundingClientRect();
			return {
				rect: {
					x: r.x,
					y: r.y,
					width: r.width,
					height: r.height,
					top: r.top,
					left: r.left,
					right: r.right,
					bottom: r.bottom,
				},
				offsetWidth: el.offsetWidth,
				offsetHeight: el.offsetHeight,
				clientWidth: el.clientWidth,
				clientHeight: el.clientHeight,
			};
		};
		return JSON.stringify({
			hero: measure('hero'),
			sidebar: measure('sidebar'),
			card: measure('card'),
		});
	})()`);
	const initial = JSON.parse(initialJson);

	assert.deepEqual(initial.hero, {
		rect: {
			x: 24,
			y: 80,
			width: 640,
			height: 320,
			top: 80,
			left: 24,
			right: 664,
			bottom: 400,
		},
		offsetWidth: 640,
		offsetHeight: 320,
		clientWidth: 640,
		clientHeight: 320,
	});
	assert.deepEqual(initial.sidebar, {
		rect: {
			x: 680,
			y: 80,
			width: 240,
			height: 500,
			top: 80,
			left: 680,
			right: 920,
			bottom: 580,
		},
		offsetWidth: 240,
		offsetHeight: 500,
		clientWidth: 240,
		clientHeight: 500,
	});
	assert.deepEqual(initial.card, {
		rect: {
			x: 40,
			y: 120,
			width: 300,
			height: 180,
			top: 120,
			left: 40,
			right: 340,
			bottom: 300,
		},
		offsetWidth: 300,
		offsetHeight: 180,
		clientWidth: 300,
		clientHeight: 180,
	});

	// Simulate host reflow resizing #card and verify updated layout feedback syncs to guest JS.
	rectById.set('card', { x: 40, y: 120, width: 450, height: 225 });
	await frame.eval(
		`document.getElementById('card').setAttribute('data-resized', '1')`,
	);
	frame.viewport.flush();

	const updatedJson = await frame.eval(`(() => {
		const el = document.getElementById('card');
		const r = el.getBoundingClientRect();
		return JSON.stringify({
			width: r.width,
			height: r.height,
			right: r.right,
			bottom: r.bottom,
			offsetWidth: el.offsetWidth,
			offsetHeight: el.offsetHeight,
			clientWidth: el.clientWidth,
			clientHeight: el.clientHeight,
		});
	})()`);
	assert.deepEqual(JSON.parse(updatedJson), {
		width: 450,
		height: 225,
		right: 490,
		bottom: 345,
		offsetWidth: 450,
		offsetHeight: 225,
		clientWidth: 450,
		clientHeight: 225,
	});
	assert.equal(hostDoc.createdTags.includes('iframe'), false);

	frame.dispose();
});

test('Worker-DOM Browser Engine: live <input>/<textarea>/<select>/<form> interactivity and onNavigate with preventDefault()', async () => {
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');
	const navigated = [];

	const frame = createShadowFrame(container, {
		tabId: 'compat-forms',
		url: 'https://forms.example/profile',
		hostDocument: hostDoc,
		inProcess: true,
		onNavigate: (url, info) => navigated.push({ url, method: info?.method }),
	});

	frame.loadHTML(
		`<!doctype html>
		<html>
			<body>
				<form id="profileForm" action="/save" method="GET">
					<input id="username" name="user" type="text" value="initial">
					<input id="agree" name="agree" type="checkbox">
					<textarea id="bio" name="bio">old</textarea>
					<select id="role" name="role">
						<option value="user">User</option>
						<option value="admin">Admin</option>
					</select>
					<button id="submitBtn" type="submit">Save</button>
				</form>
				<a id="navLink" href="/dashboard">Dashboard</a>
				<a id="blockedLink" href="/blocked">Blocked</a>
				<form id="blockedForm" action="/never" method="POST">
					<button id="blockedSubmit" type="submit">Cancel Me</button>
				</form>
				<script>
					window.__events = [];
					for (const id of ['username', 'agree', 'bio', 'role']) {
						const el = document.getElementById(id);
						el.addEventListener('input', () => window.__events.push(id + ':input:' + el.value));
						el.addEventListener('change', () => window.__events.push(id + ':change:' + (el.type === 'checkbox' ? el.checked : el.value)));
					}
					document.getElementById('blockedLink').addEventListener('click', (e) => {
						e.preventDefault();
						window.__events.push('blockedLink:prevented');
					});
					document.getElementById('blockedForm').addEventListener('submit', (e) => {
						e.preventDefault();
						window.__events.push('blockedForm:prevented');
					});
				</script>
			</body>
		</html>`,
		'https://forms.example/profile',
	);
	frame.viewport.flush();

	const shadowRoot = container._closedShadow;
	assert.ok(shadowRoot, 'expected closed ShadowRoot to be attached');

	const hostUser = findHostNodeById(shadowRoot, 'username');
	const hostAgree = findHostNodeById(shadowRoot, 'agree');
	const hostBio = findHostNodeById(shadowRoot, 'bio');
	const hostRole = findHostNodeById(shadowRoot, 'role');
	const hostSubmit = findHostNodeById(shadowRoot, 'submitBtn');
	const hostNavLink = findHostNodeById(shadowRoot, 'navLink');
	const hostBlockedLink = findHostNodeById(shadowRoot, 'blockedLink');
	const hostBlockedSubmit = findHostNodeById(shadowRoot, 'blockedSubmit');

	assert.ok(hostUser && hostAgree && hostBio && hostRole && hostSubmit);
	assert.ok(hostNavLink && hostBlockedLink && hostBlockedSubmit);

	// Simulate user typing/toggling/selecting inside the closed ShadowRoot.
	hostUser.value = 'alice';
	hostUser.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });

	hostAgree.checked = true;
	hostAgree.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });

	hostBio.value = 'proxy dev';
	hostBio.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });

	hostRole.value = 'admin';
	hostRole.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });

	const formStateJson = await frame.eval(`(() => {
		const form = document.getElementById('profileForm');
		const user = document.getElementById('username');
		const agree = document.getElementById('agree');
		const bio = document.getElementById('bio');
		const role = document.getElementById('role');
		return JSON.stringify({
			userValue: user.value,
			agreeChecked: agree.checked,
			bioValue: bio.value,
			roleValue: role.value,
			elementIds: Array.from(form.elements).map((el) => el.id),
			userFormMatches: user.form === form,
			agreeFormMatches: agree.form === form,
			bioFormMatches: bio.form === form,
			roleFormMatches: role.form === form,
			events: window.__events,
		});
	})()`);
	const formState = JSON.parse(formStateJson);

	assert.equal(formState.userValue, 'alice');
	assert.equal(formState.agreeChecked, true);
	assert.equal(formState.bioValue, 'proxy dev');
	assert.equal(formState.roleValue, 'admin');
	assert.deepEqual(formState.elementIds, [
		'username',
		'agree',
		'bio',
		'role',
		'submitBtn',
	]);
	assert.equal(formState.userFormMatches, true);
	assert.equal(formState.agreeFormMatches, true);
	assert.equal(formState.bioFormMatches, true);
	assert.equal(formState.roleFormMatches, true);
	assert.deepEqual(formState.events, [
		'username:input:alice',
		'agree:change:true',
		'bio:input:proxy dev',
		'role:change:admin',
	]);

	// <a> click triggers onNavigate; preventDefault() cancels it.
	hostNavLink.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
	hostBlockedLink.dispatchEvent({
		type: 'click',
		bubbles: true,
		cancelable: true,
	});

	// <form> submit via submit button triggers onNavigate; preventDefault() cancels it.
	hostSubmit.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
	hostBlockedSubmit.dispatchEvent({
		type: 'click',
		bubbles: true,
		cancelable: true,
	});

	assert.equal(navigated.length, 2);
	assert.deepEqual(navigated[0], {
		url: 'https://forms.example/dashboard',
		method: 'GET',
	});
	const submittedUrl = new URL(navigated[1].url);
	assert.equal(navigated[1].method, 'GET');
	assert.equal(
		submittedUrl.origin + submittedUrl.pathname,
		'https://forms.example/save',
	);
	assert.equal(submittedUrl.searchParams.get('user'), 'alice');
	assert.equal(submittedUrl.searchParams.get('bio'), 'proxy dev');
	assert.equal(submittedUrl.searchParams.get('role'), 'admin');

	const finalEvents = JSON.parse(
		await frame.eval('JSON.stringify(window.__events)'),
	);
	assert.ok(finalEvents.includes('blockedLink:prevented'));
	assert.ok(finalEvents.includes('blockedForm:prevented'));
	assert.equal(hostDoc.createdTags.includes('iframe'), false);

	frame.dispose();
});

test('Worker-DOM Browser Engine: DOM mutation & traversal parity (insertAdjacentHTML, outerHTML, innerText, ChildNode/ParentNode methods, duplicate-ID tree order)', async () => {
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');

	const frame = createShadowFrame(container, {
		tabId: 'compat-dom-parity',
		url: 'https://dom.example/',
		hostDocument: hostDoc,
		inProcess: true,
	});

	frame.loadHTML(
		`<!doctype html>
		<html>
			<body>
				<div id="adj-wrap"><span id="target">mid</span></div>
				<div id="outer-wrap"><p id="replace-me" class="old">old</p></div>
				<div id="text-box"><span>hello </span><b>world</b></div>
				<div id="mod-wrap"><span id="anchor">center</span></div>
				<div id="dup-wrap">
					<div id="dup" data-which="first">1</div>
					<div id="dup" data-which="second">2</div>
				</div>
			</body>
		</html>`,
		'https://dom.example/',
	);

	const resultJson = await frame.eval(`(() => {
		// 1. insertAdjacentHTML in all 4 positions
		const target = document.getElementById('target');
		target.insertAdjacentHTML('beforebegin', '<em id="bb">BB</em>');
		target.insertAdjacentHTML('afterbegin', '<i id="ab">AB</i>');
		target.insertAdjacentHTML('beforeend', '<b id="be">BE</b>');
		target.insertAdjacentHTML('afterend', '<u id="ae">AE</u>');
		const adjHtml = document.getElementById('adj-wrap').innerHTML;

		// 2. outerHTML getter and setter
		const replaceMe = document.getElementById('replace-me');
		const oldOuter = replaceMe.outerHTML;
		replaceMe.outerHTML = '<section id="replaced">new</section>';
		const outerWrapHtml = document.getElementById('outer-wrap').innerHTML;

		// 3. innerText getter and setter
		const textBox = document.getElementById('text-box');
		const readInnerText = textBox.innerText;
		textBox.innerText = 'updated text';
		const afterInnerText = textBox.innerText;

		// 4. append / prepend / before / after / replaceWith
		const modWrap = document.getElementById('mod-wrap');
		const anchor = document.getElementById('anchor');
		const preEl = document.createElement('i');
		preEl.textContent = 'P';
		const appEl = document.createElement('b');
		appEl.textContent = 'A';
		modWrap.prepend(preEl, '1');
		modWrap.append('2', appEl);
		anchor.before('<');
		anchor.after('>');
		const swapEl = document.createElement('strong');
		swapEl.textContent = 'SWAPPED';
		anchor.replaceWith(swapEl);
		const modHtml = modWrap.innerHTML;

		// 5. Duplicate-ID tree-order getElementById
		const dupWrap = document.getElementById('dup-wrap');
		const dupInitial = document.getElementById('dup')?.getAttribute('data-which');
		const earlier = document.createElement('div');
		earlier.id = 'dup';
		earlier.setAttribute('data-which', 'zeroth');
		dupWrap.prepend(earlier);
		const dupAfterPrepend = document.getElementById('dup')?.getAttribute('data-which');
		earlier.remove();
		const dupAfterRemoveFirst = document.getElementById('dup')?.getAttribute('data-which');
		document.getElementById('dup')?.remove();
		const dupAfterRemoveSecond = document.getElementById('dup')?.getAttribute('data-which');

		return JSON.stringify({
			adjHtml,
			oldOuter,
			outerWrapHtml,
			readInnerText,
			afterInnerText,
			modHtml,
			dupInitial,
			dupAfterPrepend,
			dupAfterRemoveFirst,
			dupAfterRemoveSecond,
		});
	})()`);
	const res = JSON.parse(resultJson);

	assert.equal(
		res.adjHtml,
		'<em id="bb">BB</em><span id="target"><i id="ab">AB</i>mid<b id="be">BE</b></span><u id="ae">AE</u>',
	);
	assert.equal(res.oldOuter, '<p id="replace-me" class="old">old</p>');
	assert.equal(res.outerWrapHtml, '<section id="replaced">new</section>');
	assert.equal(res.readInnerText, 'hello world');
	assert.equal(res.afterInnerText, 'updated text');
	assert.equal(
		res.modHtml,
		'<i>P</i>1&lt;<strong>SWAPPED</strong>&gt;2<b>A</b>',
	);
	assert.equal(res.dupInitial, 'first');
	assert.equal(res.dupAfterPrepend, 'zeroth');
	assert.equal(res.dupAfterRemoveFirst, 'first');
	assert.equal(res.dupAfterRemoveSecond, 'second');
	assert.equal(hostDoc.createdTags.includes('iframe'), false);

	frame.dispose();
});

test('Worker-DOM Browser Engine: heavy 5,000-node + 500-CSS-rule page stress test inside ShadowFrame with zero <iframe>', async () => {
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');

	const cssRules = [];
	for (let i = 0; i < 500; i++) {
		cssRules.push(
			`.r-${i} { color: rgb(${i % 256}, ${(i * 3) % 256}, ${(i * 7) % 256}); padding: ${(i % 8) + 1}px; }`,
		);
	}
	const itemHtml = [];
	for (let i = 0; i < 5000; i++) {
		itemHtml.push(
			`<div class="item r-${i % 500}" id="node-${i}" data-idx="${i}">Row ${i}</div>`,
		);
	}
	const html = `<!doctype html><html><head><style>${cssRules.join('\n')}</style></head><body><main id="grid">${itemHtml.join('')}</main></body></html>`;

	const frame = createShadowFrame(container, {
		tabId: 'compat-stress-5000',
		url: 'https://heavy.example/catalog',
		hostDocument: hostDoc,
		inProcess: true,
	});

	const t0 = performance.now();
	frame.loadHTML(html, 'https://heavy.example/catalog');
	frame.viewport.flush();
	const loadMs = performance.now() - t0;

	const tQuery0 = performance.now();
	const queryJson = await frame.eval(`(() => {
		const tAll0 = performance.now();
		const allItems = document.querySelectorAll('.item');
		const allMs = performance.now() - tAll0;

		const tNth0 = performance.now();
		const nthItems = document.querySelectorAll('.item:nth-child(50n)');
		const nthMs = performance.now() - tNth0;

		const tId0 = performance.now();
		const first = document.getElementById('node-0');
		const mid = document.getElementById('node-2500');
		const last = document.getElementById('node-4999');
		const idMs = performance.now() - tId0;

		return JSON.stringify({
			allCount: allItems.length,
			nthCount: nthItems.length,
			firstText: first?.textContent ?? null,
			midText: mid?.textContent ?? null,
			lastText: last?.textContent ?? null,
			allMs,
			nthMs,
			idMs,
		});
	})()`);
	const queryTotalMs = performance.now() - tQuery0;
	const q = JSON.parse(queryJson);

	console.log(
		`[ShadowFrame 5000-node + 500-CSS-rule stress] loadHTML+flush=${loadMs.toFixed(2)}ms, qsa(.item)=${q.allMs.toFixed(2)}ms, qsa(:nth-child(50n))=${q.nthMs.toFixed(2)}ms, 3x getElementById=${q.idMs.toFixed(2)}ms, evalTotal=${queryTotalMs.toFixed(2)}ms, mountedNodes=${frame.viewport.mountedNodeCount}, wireBytes=${frame.wireStats.wireBytesReceived}`,
	);

	assert.equal(q.allCount, 5000);
	assert.equal(q.nthCount, 100);
	assert.equal(q.firstText, 'Row 0');
	assert.equal(q.midText, 'Row 2500');
	assert.equal(q.lastText, 'Row 4999');
	assert.ok(frame.viewport.mountedNodeCount >= 5000);
	assert.equal(hostDoc.createdTags.includes('iframe'), false);

	frame.dispose();
});

test('Worker-DOM Browser Engine: <template>.content parsing, cloneNode(true) stamping, and innerHTML get/set', async () => {
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');

	const frame = createShadowFrame(container, {
		tabId: 'compat-template',
		url: 'https://template.example/',
		hostDocument: hostDoc,
		inProcess: true,
	});

	frame.loadHTML(
		`<!doctype html>
		<html>
			<body>
				<template id="card-tpl"><div class="card"><span id="tpl-title">Hello</span><b>World</b></div></template>
				<div id="mount"></div>
			</body>
		</html>`,
		'https://template.example/',
	);

	const resultJson = await frame.eval(`(() => {
		const tpl = document.getElementById('card-tpl');
		const mount = document.getElementById('mount');

		const lightChildCount = tpl.childNodes.length;
		const contentChildCount = tpl.content.childNodes.length;
		const hiddenBeforeStamp = document.getElementById('tpl-title') === null;
		const initialInnerHtml = tpl.innerHTML;

		// Stamp cloned template content into the document twice.
		mount.appendChild(tpl.content.cloneNode(true));
		mount.appendChild(tpl.content.cloneNode(true));

		const stampedCards = mount.querySelectorAll('.card').length;
		const stampedTitle = document.getElementById('tpl-title')?.textContent ?? null;
		const contentStillIntact = tpl.content.childNodes.length;

		// Setting template.innerHTML updates .content without adding light DOM children.
		tpl.innerHTML = '<p class="replaced">Updated</p>';
		const updatedInnerHtml = tpl.innerHTML;
		const lightAfterSet = tpl.childNodes.length;
		const updatedText = tpl.content.querySelector('.replaced')?.textContent ?? null;

		return JSON.stringify({
			lightChildCount,
			contentChildCount,
			hiddenBeforeStamp,
			initialInnerHtml,
			stampedCards,
			stampedTitle,
			contentStillIntact,
			updatedInnerHtml,
			lightAfterSet,
			updatedText,
		});
	})()`);
	const res = JSON.parse(resultJson);

	assert.equal(res.lightChildCount, 0);
	assert.equal(res.contentChildCount, 1);
	assert.equal(res.hiddenBeforeStamp, true);
	assert.equal(
		res.initialInnerHtml,
		'<div class="card"><span id="tpl-title">Hello</span><b>World</b></div>',
	);
	assert.equal(res.stampedCards, 2);
	assert.equal(res.stampedTitle, 'Hello');
	assert.equal(res.contentStillIntact, 1);
	assert.equal(res.updatedInnerHtml, '<p class="replaced">Updated</p>');
	assert.equal(res.lightAfterSet, 0);
	assert.equal(res.updatedText, 'Updated');
	assert.equal(hostDoc.createdTags.includes('iframe'), false);

	frame.dispose();
});

test('Worker-DOM Browser Engine: Virtual Shadow DOM (open/closed attachShadow, duplicate throw, isolated query/innerHTML)', async () => {
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');

	const frame = createShadowFrame(container, {
		tabId: 'compat-shadow-dom',
		url: 'https://shadow.example/',
		hostDocument: hostDoc,
		inProcess: true,
	});

	frame.loadHTML(
		`<!doctype html>
		<html>
			<body>
				<div id="shared" class="light-only">outside</div>
				<div id="open-host"><span class="slotted">light</span></div>
				<div id="closed-host"></div>
			</body>
		</html>`,
		'https://shadow.example/',
	);

	const resultJson = await frame.eval(`(() => {
		const openHost = document.getElementById('open-host');
		const closedHost = document.getElementById('closed-host');

		const openSr = openHost.attachShadow({ mode: 'open' });
		const closedSr = closedHost.attachShadow({ mode: 'closed' });

		let secondOpenErr = null;
		try {
			openHost.attachShadow({ mode: 'open' });
		} catch (err) {
			secondOpenErr = {
				isDomException: err instanceof DOMException || err?.name === 'NotSupportedError',
				name: err?.name ?? null,
			};
		}

		let secondClosedErr = null;
		try {
			closedHost.attachShadow({ mode: 'closed' });
		} catch (err) {
			secondClosedErr = {
				isDomException: err instanceof DOMException || err?.name === 'NotSupportedError',
				name: err?.name ?? null,
			};
		}

		openSr.innerHTML = '<section id="shared" class="inner">inside-open</section>';
		closedSr.innerHTML = '<article id="secret" class="closed-inner">inside-closed</article>';

		return JSON.stringify({
			openIsShadowRoot: openSr instanceof ShadowRoot,
			openShadowRootMatches: openHost.shadowRoot === openSr,
			openMode: openSr.mode,
			openHostMatches: openSr.host === openHost,
			closedIsShadowRoot: closedSr instanceof ShadowRoot,
			closedShadowRootIsNull: closedHost.shadowRoot === null,
			closedMode: closedSr.mode,
			closedHostMatches: closedSr.host === closedHost,
			secondOpenErr,
			secondClosedErr,
			openQueryText: openSr.querySelector('.inner')?.textContent ?? null,
			openByIdText: openSr.getElementById('shared')?.textContent ?? null,
			openInnerHtml: openSr.innerHTML,
			openCannotSeeLight: openSr.querySelector('.light-only') === null,
			closedQueryText: closedSr.querySelector('.closed-inner')?.textContent ?? null,
			closedByIdText: closedSr.getElementById('secret')?.textContent ?? null,
			lightByIdText: document.getElementById('shared')?.textContent ?? null,
			lightCannotSeeOpenShadow: document.querySelector('.inner') === null,
			lightCannotSeeClosedShadow: document.getElementById('secret') === null,
		});
	})()`);
	const res = JSON.parse(resultJson);

	assert.equal(res.openIsShadowRoot, true);
	assert.equal(res.openShadowRootMatches, true);
	assert.equal(res.openMode, 'open');
	assert.equal(res.openHostMatches, true);
	assert.equal(res.closedIsShadowRoot, true);
	assert.equal(res.closedShadowRootIsNull, true);
	assert.equal(res.closedMode, 'closed');
	assert.equal(res.closedHostMatches, true);
	assert.deepEqual(res.secondOpenErr, {
		isDomException: true,
		name: 'NotSupportedError',
	});
	assert.deepEqual(res.secondClosedErr, {
		isDomException: true,
		name: 'NotSupportedError',
	});
	assert.equal(res.openQueryText, 'inside-open');
	assert.equal(res.openByIdText, 'inside-open');
	assert.equal(
		res.openInnerHtml,
		'<section id="shared" class="inner">inside-open</section>',
	);
	assert.equal(res.openCannotSeeLight, true);
	assert.equal(res.closedQueryText, 'inside-closed');
	assert.equal(res.closedByIdText, 'inside-closed');
	assert.equal(res.lightByIdText, 'outside');
	assert.equal(res.lightCannotSeeOpenShadow, true);
	assert.equal(res.lightCannotSeeClosedShadow, true);
	assert.equal(hostDoc.createdTags.includes('iframe'), false);

	frame.dispose();
});

test('Worker-DOM Browser Engine: customElements lifecycle callbacks (upgrade, attributeChangedCallback, connectedCallback, disconnectedCallback)', async () => {
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');

	const frame = createShadowFrame(container, {
		tabId: 'compat-custom-elements',
		url: 'https://ce.example/',
		hostDocument: hostDoc,
		inProcess: true,
	});

	frame.loadHTML(
		`<!doctype html>
		<html>
			<body>
				<x-counter id="counter" count="1"></x-counter>
			</body>
		</html>`,
		'https://ce.example/',
	);

	const resultJson = await frame.eval(`(() => {
		const log = [];
		class XCounter extends HTMLElement {
			static observedAttributes = ['count'];
			connectedCallback() {
				log.push(['connected', this.getAttribute('count')]);
			}
			disconnectedCallback() {
				log.push(['disconnected', this.getAttribute('count')]);
			}
			attributeChangedCallback(name, oldVal, newVal) {
				log.push(['attr', name, oldVal, newVal]);
			}
		}

		const el = document.getElementById('counter');
		customElements.define('x-counter', XCounter);

		const upgraded = el instanceof XCounter;
		el.setAttribute('count', '2');
		el.setAttribute('other', 'ignored');
		el.remove();

		return JSON.stringify({
			upgraded,
			definedCtorMatches: customElements.get('x-counter') === XCounter,
			log,
		});
	})()`);
	const res = JSON.parse(resultJson);

	assert.equal(res.upgraded, true);
	assert.equal(res.definedCtorMatches, true);
	assert.deepEqual(res.log, [
		['attr', 'count', null, '1'],
		['connected', '1'],
		['attr', 'count', '1', '2'],
		['disconnected', '2'],
	]);
	assert.equal(hostDoc.createdTags.includes('iframe'), false);

	frame.dispose();
});

test('Worker-DOM Browser Engine: focus(), blur(), and document.activeElement with focus/focusin/blur/focusout events', async () => {
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');

	const frame = createShadowFrame(container, {
		tabId: 'compat-focus',
		url: 'https://focus.example/',
		hostDocument: hostDoc,
		inProcess: true,
	});

	frame.loadHTML(
		`<!doctype html>
		<html>
			<body>
				<input id="first" type="text" value="a">
				<input id="second" type="text" value="b">
			</body>
		</html>`,
		'https://focus.example/',
	);

	const resultJson = await frame.eval(`(() => {
		const first = document.getElementById('first');
		const second = document.getElementById('second');
		const events = [];

		for (const el of [first, second]) {
			for (const type of ['focus', 'focusin', 'blur', 'focusout']) {
				el.addEventListener(type, () => events.push(el.id + ':' + type));
			}
		}

		const initialIsBody = document.activeElement === document.body;

		first.focus();
		const afterFirstFocus = document.activeElement === first;

		second.focus();
		const afterSecondFocus = document.activeElement === second;

		second.blur();
		const afterBlurIsBody = document.activeElement === document.body;

		return JSON.stringify({
			initialIsBody,
			afterFirstFocus,
			afterSecondFocus,
			afterBlurIsBody,
			events,
		});
	})()`);
	const res = JSON.parse(resultJson);

	assert.equal(res.initialIsBody, true);
	assert.equal(res.afterFirstFocus, true);
	assert.equal(res.afterSecondFocus, true);
	assert.equal(res.afterBlurIsBody, true);
	assert.deepEqual(res.events, [
		'first:focus',
		'first:focusin',
		'first:blur',
		'first:focusout',
		'second:focus',
		'second:focusin',
		'second:blur',
		'second:focusout',
	]);
	assert.equal(hostDoc.createdTags.includes('iframe'), false);

	frame.dispose();
});

test('Worker-DOM Browser Engine: new FormData(form) and createTreeWalker/createNodeIterator/createRange/getSelection', async () => {
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');

	const frame = createShadowFrame(container, {
		tabId: 'compat-formdata-traversal',
		url: 'https://traversal.example/',
		hostDocument: hostDoc,
		inProcess: true,
	});

	frame.loadHTML(
		`<!doctype html>
		<html>
			<body>
				<form id="user-form">
					<input type="text" name="username" value="vida">
					<input type="text" name="ignored_disabled" value="nope" disabled>
					<input type="checkbox" name="newsletter" value="yes" checked>
					<input type="checkbox" name="opt_out" value="no">
					<input type="radio" name="tier" value="free">
					<input type="radio" name="tier" value="pro" checked>
					<select name="lang">
						<option value="js">JS</option>
						<option value="ts" selected>TS</option>
					</select>
					<textarea name="bio">proxy dev</textarea>
				</form>
				<div id="tree"><p id="p1">Alpha</p><span id="s1">Beta</span><b id="b1">Gamma</b></div>
			</body>
		</html>`,
		'https://traversal.example/',
	);

	const resultJson = await frame.eval(`(() => {
		const form = document.getElementById('user-form');
		const fd = new FormData(form);
		const formEntries = Array.from(fd.entries());

		const tree = document.getElementById('tree');
		const walker = document.createTreeWalker(tree, NodeFilter.SHOW_ELEMENT);
		const walkedTags = [];
		let wNode = walker.nextNode();
		while (wNode) {
			walkedTags.push(wNode.tagName);
			wNode = walker.nextNode();
		}
		const prevWalkTag = walker.previousNode()?.tagName ?? null;

		const iter = document.createNodeIterator(tree, NodeFilter.SHOW_TEXT);
		const iterTexts = [];
		let iNode = iter.nextNode();
		while (iNode) {
			iterTexts.push(iNode.textContent);
			iNode = iter.nextNode();
		}

		const range = document.createRange();
		range.selectNodeContents(tree);
		const rangeText = range.toString();

		const sel = window.getSelection();
		sel.removeAllRanges();
		sel.addRange(range);

		return JSON.stringify({
			formEntries,
			walkedTags,
			prevWalkTag,
			iterTexts,
			rangeText,
			selectionRangeCount: sel.rangeCount,
			selectionSameRange: sel.getRangeAt(0) === range,
			selectionText: sel.toString(),
			selectionCollapsed: sel.isCollapsed,
		});
	})()`);
	const res = JSON.parse(resultJson);

	assert.deepEqual(res.formEntries, [
		['username', 'vida'],
		['newsletter', 'yes'],
		['tier', 'pro'],
		['lang', 'ts'],
		['bio', 'proxy dev'],
	]);
	assert.deepEqual(res.walkedTags, ['P', 'SPAN', 'B']);
	assert.equal(res.prevWalkTag, 'SPAN');
	assert.deepEqual(res.iterTexts, ['Alpha', 'Beta', 'Gamma']);
	assert.equal(res.rangeText, 'AlphaBetaGamma');
	assert.equal(res.selectionRangeCount, 1);
	assert.equal(res.selectionSameRange, true);
	assert.equal(res.selectionText, 'AlphaBetaGamma');
	assert.equal(res.selectionCollapsed, false);
	assert.equal(hostDoc.createdTags.includes('iframe'), false);

	frame.dispose();
});
