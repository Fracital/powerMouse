import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { createShadowFrame } from '../../dist/vdom.mjs';

function flushMicrotasks(turns = 16) {
	let p = Promise.resolve();
	for (let i = 0; i < turns; i++) {
		p = p.then(() => undefined);
	}
	return p;
}

function createFakeHostDocument() {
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
			nodeType,
			tagName: tagName.toUpperCase(),
			parentNode: null,
			childNodes: [],
			style: makeStyle(),
			get isConnected() {
				let cur = node;
				while (cur) {
					if (cur === doc.body || cur === doc) return true;
					cur = cur.parentNode || cur.host || null;
				}
				return false;
			},
			get textContent() {
				if (nodeType === 3 || nodeType === 8) return textVal;
				return this.childNodes.map((c) => c.textContent).join('');
			},
			set textContent(v) {
				const str = String(v ?? '');
				if (nodeType === 3 || nodeType === 8) {
					textVal = str;
				} else {
					this.childNodes.length = 0;
					if (str) {
						const t = makeNode(3);
						t.textContent = str;
						this.appendChild(t);
					}
				}
			},
			setAttribute(k, v) {
				attrs.set(String(k), String(v));
			},
			getAttribute(k) {
				return attrs.get(String(k)) ?? null;
			},
			removeAttribute(k) {
				attrs.delete(String(k));
			},
			hasAttribute(k) {
				return attrs.has(String(k));
			},
			appendChild(child) {
				if (child.parentNode) child.parentNode.removeChild(child);
				child.parentNode = this;
				this.childNodes.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (child.parentNode) child.parentNode.removeChild(child);
				child.parentNode = this;
				const idx = ref ? this.childNodes.indexOf(ref) : -1;
				if (idx === -1) this.childNodes.push(child);
				else this.childNodes.splice(idx, 0, child);
				return child;
			},
			removeChild(child) {
				const idx = this.childNodes.indexOf(child);
				if (idx !== -1) this.childNodes.splice(idx, 1);
				child.parentNode = null;
				return child;
			},
			addEventListener(type, fn) {
				let list = listeners.get(type);
				if (!list) {
					list = [];
					listeners.set(type, list);
				}
				list.push(fn);
			},
			removeEventListener(type, fn) {
				const list = listeners.get(type);
				if (!list) return;
				const idx = list.indexOf(fn);
				if (idx !== -1) list.splice(idx, 1);
			},
			dispatchEvent(ev) {
				const list = listeners.get(ev.type) ?? [];
				for (const fn of list.slice()) fn(ev);
				return true;
			},
			attachShadow() {
				const sr = makeNode(11, '#shadow-root');
				sr.host = node;
				sr.adoptedStyleSheets = [];
				node._shadowRoot = sr;
				return sr;
			},
			getBoundingClientRect() {
				return {
					x: 0,
					y: 0,
					top: 0,
					left: 0,
					right: 1280,
					bottom: 800,
					width: 1280,
					height: 800,
				};
			},
		};
		return node;
	}

	const body = makeNode(1, 'body');
	const doc = {
		body,
		createElement(tag) {
			return makeNode(1, tag);
		},
		createElementNS(_ns, tag) {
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
	return { doc, container: body.appendChild(makeNode(1, 'div')) };
}

describe('Worker-mode vs SW-mode parity fixes', () => {
	it('routes named <form target="callout"> and <a target="callout"> to matching <iframe name="callout"> without hijacking top tab', async () => {
		const { doc, container } = createFakeHostDocument();
		const topNavigations = [];
		const openRequests = [];
		const fetchedRequests = [];

		const shadow = createShadowFrame(container, {
			hostDocument: doc,
			inProcess: true,
			url: 'https://chromewebstore.google.com/',
			onNavigate: (url, info) => {
				topNavigations.push({ url, info });
			},
			onOpen: (req) => {
				openRequests.push(req);
			},
			fetchHtml: async (url, init) => {
				fetchedRequests.push({
					url,
					method: init?.method ?? 'GET',
					body: init?.body,
					childFrame: Boolean(init?.childFrame),
				});
				if (url.startsWith('https://chromewebstore.google.com/')) {
					return {
						url,
						html: `<!doctype html>
<html>
<head><title>Chrome Web Store</title></head>
<body>
  <iframe name="callout" src="about:blank"></iframe>
  <form id="getForm" target="callout" method="GET" action="https://ogs.google.com/widget/callout">
    <input type="hidden" name="eom" value="1">
  </form>
  <form id="postForm" target="callout" method="POST" action="https://ogs.google.com/widget/callout">
    <input type="hidden" name="token" value="abc">
  </form>
  <a id="namedLink" target="callout" href="https://ogs.google.com/widget/link">Widget</a>
  <a id="unmatchedLink" target="externalWin" href="https://example.org/ext">External</a>
</body>
</html>`,
					};
				}
				return {
					url,
					html: `<!doctype html><html><head><title>Widget</title></head><body>Widget OK</body></html>`,
				};
			},
		});

		try {
			await shadow.navigate('https://chromewebstore.google.com/');
			await flushMicrotasks();

			assert.equal(shadow.url, 'https://chromewebstore.google.com/');
			assert.equal(shadow.title, 'Chrome Web Store');

			// 1) GET form targeting <iframe name="callout">
			await shadow.eval(`document.getElementById('getForm').submit();`);
			await flushMicrotasks();

			assert.equal(
				topNavigations.length,
				0,
				'GET form targeting named iframe must not navigate top tab',
			);
			assert.equal(shadow.url, 'https://chromewebstore.google.com/');
			assert.ok(
				fetchedRequests.some(
					(r) =>
						r.childFrame &&
						r.url === 'https://ogs.google.com/widget/callout?eom=1',
				),
				'named iframe should load GET form target URL as a childFrame',
			);

			// 2) POST form targeting <iframe name="callout">
			await shadow.eval(`document.getElementById('postForm').submit();`);
			await flushMicrotasks();

			assert.equal(
				topNavigations.length,
				0,
				'POST form targeting named iframe must not navigate top tab',
			);
			assert.equal(shadow.url, 'https://chromewebstore.google.com/');
			assert.ok(
				fetchedRequests.some(
					(r) =>
						r.childFrame &&
						r.method === 'POST' &&
						r.body === 'token=abc' &&
						r.url === 'https://ogs.google.com/widget/callout',
				),
				'named iframe should receive POST form submission as a childFrame',
			);

			// 3) <a target="callout"> click
			await shadow.eval(`document.getElementById('namedLink').click();`);
			await flushMicrotasks();

			assert.equal(
				topNavigations.length,
				0,
				'anchor targeting named iframe must not navigate top tab',
			);
			assert.ok(
				fetchedRequests.some(
					(r) => r.childFrame && r.url === 'https://ogs.google.com/widget/link',
				),
				'named iframe should load anchor href as a childFrame',
			);

			// 4) <a target="externalWin"> with no matching iframe opens new context
			await shadow.eval(`document.getElementById('unmatchedLink').click();`);
			await flushMicrotasks();

			assert.equal(
				topNavigations.length,
				0,
				'unmatched named target must not hijack top tab',
			);
			assert.equal(openRequests.length, 1);
			assert.equal(openRequests[0].url, 'https://example.org/ext');
			assert.equal(openRequests[0].target, 'externalWin');
		} finally {
			shadow.dispose();
		}
	});

	it('wires SVG element subclass prototypes (createSVGRect, getTotalLength, SVGSVGElement) for N SVG and SVG apps', async () => {
		const { doc, container } = createFakeHostDocument();
		const shadow = createShadowFrame(container, {
			hostDocument: doc,
			inProcess: true,
			url: 'https://cojmar.github.io/nsvg/',
			fetchHtml: async (url) => ({
				url,
				html: `<!doctype html>
<html>
<head><title>N SVG alpha</title></head>
<body>
  <svg id="parsedSvg" width="100" height="50" viewBox="0 0 100 50">
    <path id="parsedPath" d="M 0 0 L 10 0"></path>
  </svg>
</body>
</html>`,
			}),
		});

		try {
			await shadow.navigate('https://cojmar.github.io/nsvg/');
			await flushMicrotasks();

			const raw = await shadow.eval(`JSON.stringify((() => {
				const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
				const rect = typeof svg.createSVGRect === 'function' ? svg.createSVGRect() : null;
				const pt = typeof svg.createSVGPoint === 'function' ? svg.createSVGPoint() : null;
				const mat = typeof svg.createSVGMatrix === 'function' ? svg.createSVGMatrix() : null;
				const parsedSvg = document.getElementById('parsedSvg');
				const parsedPath = document.getElementById('parsedPath');
				const dynPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
				dynPath.setAttribute('d', 'M 0 0 L 25 0');
				return {
					hasCreateSVGRect: typeof svg.createSVGRect === 'function',
					isInstanceSvg: svg instanceof SVGSVGElement,
					rectDims: rect ? [rect.x, rect.y, rect.width, rect.height] : null,
					ptCoords: pt ? [pt.x, pt.y] : null,
					hasMatrix: Boolean(mat && mat.a === 1 && mat.d === 1),
					currentScale: svg.currentScale,
					currentTranslateX: svg.currentTranslate && svg.currentTranslate.x,
					parsedHasCreateSVGRect: typeof parsedSvg.createSVGRect === 'function',
					parsedPathLen: typeof parsedPath.getTotalLength === 'function' ? parsedPath.getTotalLength() : -1,
					dynPathLen: typeof dynPath.getTotalLength === 'function' ? dynPath.getTotalLength() : -1,
				};
			})())`);
			const probe = JSON.parse(raw);

			assert.equal(probe.hasCreateSVGRect, true);
			assert.equal(probe.isInstanceSvg, true);
			assert.deepEqual(probe.rectDims, [0, 0, 0, 0]);
			assert.deepEqual(probe.ptCoords, [0, 0]);
			assert.equal(probe.hasMatrix, true);
			assert.equal(probe.currentScale, 1);
			assert.equal(probe.currentTranslateX, 0);
			assert.equal(probe.parsedHasCreateSVGRect, true);
			assert.equal(probe.parsedPathLen, 10);
			assert.equal(probe.dynPathLen, 25);
		} finally {
			shadow.dispose();
		}
	});

	it('extracts favicon and meta description via PAGE_META and supports fetchBinary for bookmark icons', async () => {
		const { doc, container } = createFakeHostDocument();
		const iconEvents = [];
		const binaryFetches = [];

		const shadow = createShadowFrame(container, {
			hostDocument: doc,
			inProcess: true,
			url: 'https://example.com/',
			onIconChange: (iconUrl) => iconEvents.push(iconUrl),
			fetchBinaryResource: async (url) => {
				binaryFetches.push(url);
				return {
					status: 200,
					statusText: 'OK',
					url,
					headers: { 'content-type': 'image/png' },
					body: new Uint8Array([137, 80, 78, 71]),
				};
			},
			fetchHtml: async (url) => {
				if (url.includes('/fallback')) {
					return {
						url,
						html: `<!doctype html>
<html>
<head>
  <title>Fallback Meta</title>
  <link rel="apple-touch-icon" href="/apple-icon.png">
  <meta property="og:description" content="OpenGraph fallback description">
</head>
<body>Hello</body>
</html>`,
					};
				}
				return {
					url,
					html: `<!doctype html>
<html>
<head>
  <title>Primary Meta</title>
  <link rel="shortcut icon" href="/static/icon.png">
  <meta name="description" content="Primary page description">
</head>
<body>Hello</body>
</html>`,
				};
			},
		});

		try {
			await shadow.navigate('https://example.com/start');
			await flushMicrotasks();

			assert.equal(shadow.icon, 'https://example.com/static/icon.png');
			assert.equal(shadow.description, 'Primary page description');
			assert.deepEqual(iconEvents, ['https://example.com/static/icon.png']);

			const bin = await shadow.fetchBinary(shadow.icon);
			assert.equal(bin?.status, 200);
			assert.equal(bin?.body.byteLength, 4);
			assert.deepEqual(binaryFetches, ['https://example.com/static/icon.png']);

			await shadow.navigate('https://example.com/fallback');
			await flushMicrotasks();

			assert.equal(shadow.icon, 'https://example.com/apple-icon.png');
			assert.equal(shadow.description, 'OpenGraph fallback description');
		} finally {
			shadow.dispose();
		}
	});

	it('tracks history.pushState and history.replaceState in ShadowFrame history and onUrlChange metadata', async () => {
		const { doc, container } = createFakeHostDocument();
		const urlChanges = [];

		const shadow = createShadowFrame(container, {
			hostDocument: doc,
			inProcess: true,
			onUrlChange: (url, meta) => {
				urlChanges.push({ url, replace: Boolean(meta?.replace) });
			},
			fetchHtml: async (url) => ({
				url,
				html: `<!doctype html><html><head><title>SPA</title></head><body>SPA</body></html>`,
			}),
		});

		try {
			await shadow.navigate('https://example.com/home');
			await flushMicrotasks();
			urlChanges.length = 0;

			assert.equal(shadow.canGoBack, false);
			assert.equal(shadow.historyStack.entries.length, 1);

			await shadow.eval(`history.pushState({ p: 1 }, '', '/watch?v=123');`);
			await flushMicrotasks();

			assert.equal(shadow.url, 'https://example.com/watch?v=123');
			assert.equal(shadow.canGoBack, true);
			assert.equal(shadow.historyStack.entries.length, 2);
			assert.deepEqual(urlChanges[urlChanges.length - 1], {
				url: 'https://example.com/watch?v=123',
				replace: false,
			});

			await shadow.eval(
				`history.replaceState({ p: 1 }, '', '/watch?v=123&t=42');`,
			);
			await flushMicrotasks();

			assert.equal(shadow.url, 'https://example.com/watch?v=123&t=42');
			assert.equal(shadow.canGoBack, true);
			assert.equal(shadow.historyStack.entries.length, 2);
			assert.deepEqual(urlChanges[urlChanges.length - 1], {
				url: 'https://example.com/watch?v=123&t=42',
				replace: true,
			});
		} finally {
			shadow.dispose();
		}
	});

	it('wires Worker-mode host UI parity hooks in demo/public/pm/main.js and src/controller/index.ts', () => {
		const mainJs = readFileSync(
			new URL('../../demo/public/pm/main.js', import.meta.url),
			'utf8',
		);
		const controllerTs = readFileSync(
			new URL('../../src/controller/index.ts', import.meta.url),
			'utf8',
		);

		assert.match(mainJs, /function createShadowIconPort\(shadow\)/);
		assert.match(mainJs, /function onShadowHostKey\(event\)/);
		assert.match(mainJs, /onRequest:\s*\(info\)\s*=>/);
		assert.match(mainJs, /onIconChange:\s*\(icon\)\s*=>/);
		assert.match(mainJs, /icon:\s*currentIcon/);
		assert.match(mainJs, /onUrlChange:\s*\(url,\s*meta\)\s*=>/);
		assert.match(mainJs, /recordUrl\(tab\)/);
		assert.match(
			mainJs,
			/iconPort:\s*useShadow\s*\?\s*createShadowIconPort\(frame\.shadow\)\s*:\s*null/,
		);
		assert.match(controllerTs, /emitRequestLog\(/);
		assert.match(controllerTs, /onIconChange:\s*options\.onIconChange/);
	});
});
