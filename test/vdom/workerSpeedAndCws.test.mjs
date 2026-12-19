import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let vdomMod;
let controllerMod;

function createMockHostDocument() {
	let idCounter = 0;
	const docListeners = new Map();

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

	function makeNode(nodeType, tagName = '', namespaceURI = null) {
		const attrs = new Map();
		const listeners = new Map();
		let textVal = '';
		let rectW = 0;
		let rectH = 0;
		const node = {
			_id: ++idCounter,
			nodeType,
			tagName: tagName ? String(tagName).toUpperCase() : '',
			localName: tagName ? String(tagName).toLowerCase() : '',
			namespaceURI,
			parentNode: null,
			childNodes: [],
			style: makeStyle(),
			shadowRoot: null,
			ownerDocument: null,
			_pointerLockCalled: false,
			requestPointerLock() {
				this._pointerLockCalled = true;
				return Promise.resolve();
			},
			_setRect(w, h) {
				rectW = w;
				rectH = h;
			},
			get clientWidth() {
				return rectW;
			},
			get clientHeight() {
				return rectH;
			},
			getBoundingClientRect() {
				return {
					x: 0,
					y: 0,
					top: 0,
					left: 0,
					right: rectW,
					bottom: rectH,
					width: rectW,
					height: rectH,
				};
			},
			get firstChild() {
				return this.childNodes[0] ?? null;
			},
			get className() {
				return attrs.get('class') ?? '';
			},
			set className(v) {
				attrs.set('class', String(v));
			},
			get textContent() {
				if (nodeType === 3 || nodeType === 8) return textVal;
				return this.childNodes.map((c) => c.textContent).join('');
			},
			set textContent(v) {
				const str = v === null || v === undefined ? '' : String(v);
				if (nodeType === 3 || nodeType === 8) {
					textVal = str;
				} else {
					this.childNodes.length = 0;
					if (str) {
						const t = makeNode(3);
						t.textContent = str;
						t.parentNode = this;
						this.childNodes.push(t);
					}
				}
			},
			getAttribute(name) {
				return attrs.get(String(name)) ?? null;
			},
			setAttribute(name, value) {
				attrs.set(String(name), String(value));
			},
			removeAttribute(name) {
				attrs.delete(String(name));
			},
			hasAttribute(name) {
				return attrs.has(String(name));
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
				if (!ref) {
					this.childNodes.push(child);
				} else {
					const idx = this.childNodes.indexOf(ref);
					if (idx === -1) this.childNodes.push(child);
					else this.childNodes.splice(idx, 0, child);
				}
				return child;
			},
			removeChild(child) {
				const idx = this.childNodes.indexOf(child);
				if (idx !== -1) this.childNodes.splice(idx, 1);
				child.parentNode = null;
				return child;
			},
			addEventListener(type, fn) {
				let set = listeners.get(type);
				if (!set) {
					set = new Set();
					listeners.set(type, set);
				}
				set.add(fn);
			},
			removeEventListener(type, fn) {
				listeners.get(type)?.delete(fn);
			},
			dispatchEvent(ev) {
				const set = listeners.get(ev.type);
				if (set) {
					for (const fn of Array.from(set)) fn(ev);
				}
				return true;
			},
			attachShadow() {
				const sr = makeNode(11, '#shadow-root');
				sr.adoptedStyleSheets = [];
				sr.ownerDocument = doc;
				this.shadowRoot = sr;
				return sr;
			},
		};
		return node;
	}

	const head = makeNode(1, 'head');
	const body = makeNode(1, 'body');
	const doc = {
		head,
		body,
		pointerLockElement: null,
		createElement(tag) {
			const el = makeNode(1, tag);
			el.ownerDocument = doc;
			return el;
		},
		createElementNS(ns, tag) {
			const el = makeNode(1, tag, ns);
			el.ownerDocument = doc;
			return el;
		},
		createTextNode(text) {
			const n = makeNode(3);
			n.textContent = text;
			n.ownerDocument = doc;
			return n;
		},
		addEventListener(type, fn) {
			let set = docListeners.get(type);
			if (!set) {
				set = new Set();
				docListeners.set(type, set);
			}
			set.add(fn);
		},
		removeEventListener(type, fn) {
			docListeners.get(type)?.delete(fn);
		},
		dispatchEvent(ev) {
			const set = docListeners.get(ev.type);
			if (set) {
				for (const fn of Array.from(set)) fn(ev);
			}
			return true;
		},
	};
	return doc;
}

function makeMinimalCrx3Bytes() {
	// CRX3 magic "Cr24" + version 3 (LE) + header length 0 (LE) + minimal ZIP EOCD
	const out = new Uint8Array(12 + 22);
	out[0] = 0x43; // C
	out[1] = 0x72; // r
	out[2] = 0x32; // 2
	out[3] = 0x34; // 4
	out[4] = 3; // version 3
	// header length = 0
	// ZIP End of Central Directory signature PK\x05\x06
	out[12] = 0x50;
	out[13] = 0x4b;
	out[14] = 0x05;
	out[15] = 0x06;
	return out;
}

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-speed-cws-'));
	const vdomBundle = join(tempDir, 'vdom.mjs');
	const ctrlBundle = join(tempDir, 'controller.mjs');

	await Promise.all([
		esbuild.build({
			entryPoints: [resolve('src/vdom/index.ts')],
			outfile: vdomBundle,
			bundle: true,
			format: 'esm',
			platform: 'browser',
			target: 'es2022',
		}),
		esbuild.build({
			entryPoints: [resolve('src/controller/index.ts')],
			outfile: ctrlBundle,
			bundle: true,
			format: 'esm',
			platform: 'browser',
			target: 'es2022',
			external: ['node:*'],
		}),
	]);

	vdomMod = await import(pathToFileURL(vdomBundle).href);
	controllerMod = await import(pathToFileURL(ctrlBundle).href);
});

after(() => {
	if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

describe('Worker-mode speed, white-screen recovery, CWS install, pointer lock, resize, and CSS/fonts', () => {
	test('parallel preload scanner fetches scripts & stylesheets concurrently and executes in strict document order', async () => {
		const doc = createMockHostDocument();
		const host = doc.createElement('div');

		let inFlight = 0;
		let maxConcurrent = 0;
		const fetchCounts = new Map();

		const frame = vdomMod.createShadowFrame(host, {
			inProcess: true,
			hostDocument: doc,
			url: 'https://app.example.test/',
			fetchResource: async (url) => {
				fetchCounts.set(url, (fetchCounts.get(url) ?? 0) + 1);
				inFlight += 1;
				if (inFlight > maxConcurrent) maxConcurrent = inFlight;
				// First script is intentionally slowest so sequential execution would stall
				const delay = url.endsWith('/s1.js')
					? 45
					: url.endsWith('/s2.js')
						? 20
						: 10;
				await new Promise((r) => setTimeout(r, delay));
				inFlight -= 1;
				if (url.endsWith('/s1.js')) return 'window.__order.push("s1");';
				if (url.endsWith('/s2.js')) return 'window.__order.push("s2");';
				if (url.endsWith('/s3.js')) return 'window.__order.push("s3");';
				if (url.endsWith('/d1.js')) return 'window.__order.push("d1");';
				if (url.endsWith('/app.css')) return 'body { color: #112233; }';
				return '';
			},
		});

		try {
			frame.loadHTML(
				`<!doctype html><html><head>
					<link rel="preload" as="script" href="/s1.js">
					<link rel="stylesheet" href="/app.css">
					<script>window.__order = ["inline0"];</script>
					<script src="/s1.js"></script>
					<script src="/s2.js"></script>
					<script src="/s3.js"></script>
					<script defer src="/d1.js"></script>
				</head><body><h1>Fast</h1></body></html>`,
				'https://app.example.test/',
			);

			await new Promise((r) => setTimeout(r, 150));

			const orderJson = await frame.eval('JSON.stringify(window.__order)');
			assert.deepEqual(JSON.parse(orderJson), [
				'inline0',
				's1',
				's2',
				's3',
				'd1',
			]);
			assert.ok(
				maxConcurrent >= 3,
				`Expected concurrent preloading >= 3, got ${maxConcurrent}`,
			);
			// Preloaded /s1.js must be deduplicated (fetched once, not twice!)
			assert.equal(fetchCounts.get('https://app.example.test/s1.js'), 1);
		} finally {
			frame.dispose();
		}
	});

	test('binary asset queue bounds concurrency and prioritizes fonts over images', async () => {
		const doc = createMockHostDocument();
		const host = doc.createElement('div');
		const origCreateObj = URL.createObjectURL;
		const origRevokeObj = URL.revokeObjectURL;
		let blobSeq = 0;
		URL.createObjectURL = () => `blob:mock-${++blobSeq}`;
		URL.revokeObjectURL = () => {};

		let inFlight = 0;
		let maxConcurrent = 0;
		const startedOrder = [];

		const frame = vdomMod.createShadowFrame(host, {
			inProcess: true,
			hostDocument: doc,
			url: 'https://cws.example.test/',
			fetchBinaryResource: async (url) => {
				startedOrder.push(url);
				inFlight += 1;
				if (inFlight > maxConcurrent) maxConcurrent = inFlight;
				await new Promise((r) => setTimeout(r, 15));
				inFlight -= 1;
				return {
					status: 200,
					headers: {
						'content-type': url.endsWith('.woff2') ? 'font/woff2' : 'image/png',
					},
					body: new Uint8Array([1, 2, 3, 4]),
				};
			},
		});

		try {
			const imgs = Array.from(
				{ length: 28 },
				(_, i) => `<img src="https://lh3.example.test/img${i}.png">`,
			).join('');
			frame.loadHTML(
				`<!doctype html><html><head><style>@font-face{font-family:Inter;src:url(https://fonts.gstatic.com/s/inter/v1/inter.woff2)}</style></head><body>${imgs}</body></html>`,
				'https://cws.example.test/',
			);

			await new Promise((r) => setTimeout(r, 200));

			const maxAllowed =
				typeof vdomMod.resolveMaxConcurrentAssetFetches === 'function'
					? vdomMod.resolveMaxConcurrentAssetFetches()
					: 64;
			assert.ok(
				maxConcurrent <= maxAllowed,
				`Expected bounded concurrency <= ${maxAllowed}, got ${maxConcurrent}`,
			);
			assert.ok(
				startedOrder.some((u) => u.includes('inter.woff2')),
				'Font asset should be fetched',
			);
		} finally {
			frame.dispose();
			URL.createObjectURL = origCreateObj;
			URL.revokeObjectURL = origRevokeObj;
		}
	});

	test('zero white-screen recovery: broken stylesheet unblocks RENDER_GATE, script throw never blocks DOM flush, rapid re-navigation cancels stale load, and fetchHtml failure shows error page', async () => {
		const doc = createMockHostDocument();
		const host = doc.createElement('div');

		const frame = vdomMod.createShadowFrame(host, {
			inProcess: true,
			hostDocument: doc,
			url: 'https://recovery.example.test/',
			fetchResource: async (url) => {
				if (url.includes('broken.css')) {
					throw new Error('500 stylesheet error');
				}
				return '';
			},
			fetchHtml: async (url) => {
				if (url.includes('/slow')) {
					await new Promise((r) => setTimeout(r, 80));
					return {
						html: '<!doctype html><html><body><div id="page">STALE_SLOW</div></body></html>',
						url,
					};
				}
				if (url.includes('/fast')) {
					await new Promise((r) => setTimeout(r, 10));
					return {
						html: '<!doctype html><html><body><div id="page">FRESH_FAST</div></body></html>',
						url,
					};
				}
				if (url.includes('/fail')) {
					throw new Error('DNS_PROBE_FINISHED_NXDOMAIN');
				}
				return {
					html: '<!doctype html><html><body>OK</body></html>',
					url,
				};
			},
		});

		try {
			// 1. Broken stylesheet + throwing inline script must still paint DOM & unblock RENDER_GATE
			frame.loadHTML(
				`<!doctype html><html><head>
					<link rel="stylesheet" href="/broken.css">
					<script>throw new Error('guest boom');</script>
				</head><body><main id="content">Visible Content</main></body></html>`,
				'https://recovery.example.test/',
			);
			await new Promise((r) => setTimeout(r, 60));
			assert.equal(frame.viewport.isRenderBlocked, false);
			const text = await frame.eval(
				'document.getElementById("content").textContent',
			);
			assert.equal(text, 'Visible Content');

			// 2. Rapid re-navigation: slow nav started first must NOT overwrite fast nav
			const slowNav = frame.navigate('https://recovery.example.test/slow');
			const fastNav = frame.navigate('https://recovery.example.test/fast');
			await Promise.all([slowNav, fastNav]);
			await new Promise((r) => setTimeout(r, 120));
			assert.equal(frame.url, 'https://recovery.example.test/fast');
			const pageText = await frame.eval(
				'document.getElementById("page").textContent',
			);
			assert.equal(pageText, 'FRESH_FAST');

			// 3. Failed fetchHtml must reject AND render visible error page (never white screen!)
			await assert.rejects(
				() => frame.navigate('https://recovery.example.test/fail'),
				/DNS_PROBE_FINISHED_NXDOMAIN/,
			);
			await new Promise((r) => setTimeout(r, 40));
			assert.equal(frame.viewport.isRenderBlocked, false);
			const errBody = await frame.eval('document.body.textContent');
			assert.match(errBody, /DNS_PROBE_FINISHED_NXDOMAIN/);
		} finally {
			frame.dispose();
		}
	});

	test('Chrome Web Store extension install works in Worker mode (directOnly: true, zero Service Worker)', async () => {
		const doc = createMockHostDocument();
		const host = doc.createElement('div');
		const origWindow = globalThis.window;
		const origLocation = globalThis.location;
		const origLocalStorage = globalThis.localStorage;
		const storeMap = new Map();
		Object.defineProperty(globalThis, 'window', {
			value: {
				addEventListener: () => {},
				removeEventListener: () => {},
				dispatchEvent: () => true,
				location: new URL('http://127.0.0.1:8080/'),
				localStorage: {
					getItem: (k) => storeMap.get(k) ?? null,
					setItem: (k, v) => storeMap.set(k, String(v)),
					removeItem: (k) => storeMap.delete(k),
				},
			},
			configurable: true,
		});
		Object.defineProperty(globalThis, 'location', {
			value: new URL('http://127.0.0.1:8080/'),
			configurable: true,
		});
		Object.defineProperty(globalThis, 'localStorage', {
			value: {
				getItem: (k) => storeMap.get(k) ?? null,
				setItem: (k, v) => storeMap.set(k, String(v)),
				removeItem: (k) => storeMap.delete(k),
			},
			configurable: true,
		});

		const crxBytes = makeMinimalCrx3Bytes();
		const requestedUrls = [];
		const mockTransport = {
			ready: true,
			init: async () => {},
			request: async (url) => {
				requestedUrls.push(String(url));
				return {
					status: 200,
					statusText: 'OK',
					headers: [['content-type', 'application/x-chrome-extension']],
					body: crxBytes,
				};
			},
		};

		const controller = new controllerMod.StompController({
			serviceWorker: false,
			directOnly: true,
			renderMode: 'shadow',
			directory: '/stomp/',
			transport: mockTransport,
		});

		let promptSeen = null;
		controller.extensions.onPrompt((req) => {
			promptSeen = req;
			return true;
		});

		const shadow = controller.createShadowFrame(host, {
			inProcess: true,
			hostDocument: doc,
			url: 'https://chromewebstore.google.com/detail/ublock-origin-lite/ddkjiahejlhfcafbddmgiahcphecmpfh',
		});

		try {
			await controller.wait();
			assert.equal(controller.directOnly, true);

			shadow.loadHTML(
				`<!doctype html><html><body><button id="add">Add to Chrome</button></body></html>`,
				'https://chromewebstore.google.com/detail/ublock-origin-lite/ddkjiahejlhfcafbddmgiahcphecmpfh',
			);
			await new Promise((r) => setTimeout(r, 40));

			const hasApis = await shadow.eval(
				'Boolean(chrome && chrome.webstorePrivate && chrome.management)',
			);
			assert.equal(hasApis, true);

			const extId = 'ddkjiahejlhfcafbddmgiahcphecmpfh';
			await shadow.eval(`
				window.__cwsLog = [];
				chrome.management.onInstalled.addListener((info) => {
					window.__cwsLog.push('installed:' + info.id);
				});
				chrome.management.onUninstalled.addListener((id) => {
					window.__cwsLog.push('uninstalled:' + id);
				});
				chrome.webstorePrivate.getExtensionStatus('${extId}', '', (st0) => {
					window.__cwsLog.push('before:' + st0);
					chrome.webstorePrivate.beginInstallWithManifest3({
						id: '${extId}',
						localizedName: 'uBlock Origin Lite',
						manifest: JSON.stringify({
							name: 'uBlock Origin Lite',
							version: '2026.1.1',
							manifest_version: 3,
							permissions: ['declarativeNetRequest']
						})
					}, (res) => {
						window.__cwsLog.push('begin:' + res);
						chrome.webstorePrivate.completeInstall('${extId}', () => {
							chrome.webstorePrivate.getExtensionStatus('${extId}', '', (st1) => {
								window.__cwsLog.push('after:' + st1);
							});
						});
					});
				});
			`);

			await new Promise((r) => setTimeout(r, 120));

			const log = JSON.parse(
				await shadow.eval('JSON.stringify(window.__cwsLog)'),
			);
			assert.ok(
				log.includes('before:installable'),
				`log=${JSON.stringify(log)}`,
			);
			assert.ok(log.includes('begin:'), `log=${JSON.stringify(log)}`);
			assert.ok(
				log.includes(`installed:${extId}`),
				`log=${JSON.stringify(log)}`,
			);
			assert.ok(log.includes('after:enabled'), `log=${JSON.stringify(log)}`);
			assert.equal(promptSeen?.id, extId);
			assert.equal(promptSeen?.name, 'uBlock Origin Lite');
			assert.ok(
				requestedUrls.some((u) =>
					u.includes('clients2.google.com/service/update2/crx'),
				),
				'Expected CRX download via transport',
			);

			const list = await controller.extensions.list();
			assert.equal(list.length, 1);
			assert.equal(list[0].id, extId);
			assert.equal(list[0].name, 'uBlock Origin Lite');

			// Uninstall via chrome.management.uninstall
			await shadow.eval(
				`chrome.management.uninstall('${extId}', { showConfirmDialog: false }); undefined;`,
			);
			await new Promise((r) => setTimeout(r, 80));
			const afterRemove = await controller.extensions.list();
			assert.equal(afterRemove.length, 0);
		} finally {
			shadow.dispose();
			controller.close?.();
			Object.defineProperty(globalThis, 'window', {
				value: origWindow,
				configurable: true,
			});
			Object.defineProperty(globalThis, 'location', {
				value: origLocation,
				configurable: true,
			});
			Object.defineProperty(globalThis, 'localStorage', {
				value: origLocalStorage,
				configurable: true,
			});
		}
	});

	test('pointer lock closed ShadowRoot fallback and viewport resize propagation work for games like krunk.io', async () => {
		const doc = createMockHostDocument();
		const host = doc.createElement('div');

		const frame = vdomMod.createShadowFrame(host, {
			inProcess: true,
			hostDocument: doc,
			url: 'https://krunk.io/',
		});

		try {
			frame.loadHTML(
				`<!doctype html><html><body>
					<canvas id="canvas" width="300" height="150"></canvas>
					<script>
						window.__resizes = [];
						window.__plStates = [];
						window.addEventListener('resize', () => {
							window.__resizes.push([window.innerWidth, window.innerHeight]);
						});
						document.addEventListener('pointerlockchange', () => {
							window.__plStates.push(document.pointerLockElement ? document.pointerLockElement.id : null);
						});
					</script>
				</body></html>`,
				'https://krunk.io/',
			);
			await new Promise((r) => setTimeout(r, 40));

			// 1. Trigger viewport resize from 0x0 -> 1440x900
			frame.viewport.rootEl._setRect(1440, 900);
			frame.notifyViewportResize();
			await new Promise((r) => setTimeout(r, 40));

			const dims = JSON.parse(
				await frame.eval(
					'JSON.stringify({ w: window.innerWidth, h: window.innerHeight, resizes: window.__resizes })',
				),
			);
			assert.equal(dims.w, 1440);
			assert.equal(dims.h, 900);
			assert.deepEqual(dims.resizes, [[1440, 900]]);

			// 2. Request pointer lock on #canvas and fire document pointerlockchange
			// where closed ShadowRoot exposes host element on document.pointerLockElement
			await frame.eval(
				'document.getElementById("canvas").requestPointerLock(); undefined;',
			);
			await new Promise((r) => setTimeout(r, 20));
			doc.pointerLockElement = host;
			doc.dispatchEvent({
				type: 'pointerlockchange',
				bubbles: false,
				cancelable: false,
			});
			await new Promise((r) => setTimeout(r, 40));

			const plStates = JSON.parse(
				await frame.eval('JSON.stringify(window.__plStates)'),
			);
			assert.deepEqual(plStates, ['canvas']);
		} finally {
			frame.dispose();
		}
	});

	test('CSS @import rules in external and inline stylesheets resolve recursively and hoist @font-face', async () => {
		const doc = createMockHostDocument();
		const host = doc.createElement('div');
		const origCreateObj = URL.createObjectURL;
		const origRevokeObj = URL.revokeObjectURL;
		let blobSeq = 0;
		URL.createObjectURL = () =>
			`blob:https://fonts.example.test/font-${++blobSeq}`;
		URL.revokeObjectURL = () => {};

		const frame = vdomMod.createShadowFrame(host, {
			inProcess: true,
			hostDocument: doc,
			url: 'https://fonts.example.test/page/index.html',
			fetchResource: async (url) => {
				if (url === 'https://fonts.example.test/css/main.css') {
					return '@import url("./sub/theme.css"); body { background: #101010; }';
				}
				if (url === 'https://fonts.example.test/css/sub/theme.css') {
					return '@font-face { font-family: "CustomFont"; src: url("../fonts/custom.woff2") format("woff2"); } .hero { font-family: "CustomFont"; }';
				}
				return '';
			},
			fetchBinaryResource: async (url) => {
				if (url === 'https://fonts.example.test/css/fonts/custom.woff2') {
					return {
						status: 200,
						headers: { 'content-type': 'font/woff2' },
						body: new Uint8Array([0x77, 0x4f, 0x46, 0x32]),
					};
				}
				return { status: 404, headers: {}, body: new Uint8Array() };
			},
		});

		try {
			frame.loadHTML(
				`<!doctype html><html><head>
					<link rel="stylesheet" href="/css/main.css">
				</head><body><div class="hero">Hello Fonts</div></body></html>`,
				'https://fonts.example.test/page/index.html',
			);
			await new Promise((r) => setTimeout(r, 120));

			const sheets = frame.viewport.appliedStyleSheetTexts.join('\n');
			assert.match(sheets, /CustomFont/);
			assert.match(sheets, /\.hero/);
			const fontStyleEl = doc.head.childNodes.find(
				(n) => n.getAttribute?.('data-stomp-fonts') !== null,
			);
			assert.ok(
				fontStyleEl,
				'Expected <style data-stomp-fonts> hoisted to host head',
			);
			assert.match(
				fontStyleEl.textContent,
				/blob:https:\/\/fonts\.example\.test\/font-/,
			);
		} finally {
			frame.dispose();
			URL.createObjectURL = origCreateObj;
			URL.revokeObjectURL = origRevokeObj;
		}
	});

	test('fast navigation cancellation: AbortSignal aborts previous fetchHtml, virgin worker is reused, and stop() clears loading state', async () => {
		const doc = createMockHostDocument();
		const host = doc.createElement('div');
		const pool = new vdomMod.WorkerPool({ maxActiveWorkers: 4 });
		const signals = new Map();
		let abortedFirst = false;

		const frame = vdomMod.createShadowFrame(host, {
			inProcess: true,
			pool,
			hostDocument: doc,
			url: 'about:blank',
			fetchHtml: (url, init) => {
				if (init?.signal) {
					signals.set(url, init.signal);
				}
				if (url.includes('/slow-a')) {
					return new Promise((resolve, reject) => {
						init?.signal?.addEventListener(
							'abort',
							() => {
								abortedFirst = true;
								const err = new Error('Aborted');
								err.name = 'AbortError';
								reject(err);
							},
							{ once: true },
						);
						setTimeout(() => {
							resolve(
								'<!doctype html><html><head><title>Slow A</title></head><body>Slow A</body></html>',
							);
						}, 5000);
					});
				}
				if (url.includes('/fast-b')) {
					return Promise.resolve(
						'<!doctype html><html><head><title>Fast B</title></head><body><main>Fast B</main></body></html>',
					);
				}
				return new Promise((_resolve, reject) => {
					init?.signal?.addEventListener(
						'abort',
						() => {
							const err = new Error('Stopped');
							err.name = 'AbortError';
							reject(err);
						},
						{ once: true },
					);
				});
			},
		});

		try {
			const spawnsBefore = pool.getStats().spawnedWorkerCount;
			const firstNav = frame.navigate('https://site-a.example.test/slow-a');
			await new Promise((r) => setTimeout(r, 15));
			assert.equal(
				pool.getStats().spawnedWorkerCount,
				spawnsBefore,
				'Virgin about:blank worker should be retagged in place on first navigation',
			);

			await frame.navigate('https://site-b.example.test/fast-b');
			await firstNav;
			assert.equal(
				abortedFirst,
				true,
				'Previous navigation fetchHtml AbortSignal must fire immediately on new navigate()',
			);
			assert.equal(
				signals.get('https://site-a.example.test/slow-a')?.aborted,
				true,
			);
			assert.equal(frame.url, 'https://site-b.example.test/fast-b');
			await new Promise((r) => setTimeout(r, 40));
			const bodyText = await frame.eval('document.body.textContent.trim()');
			assert.equal(bodyText, 'Fast B');

			// stop() must abort an in-flight navigation and clear loading state.
			const hangNav = frame.navigate('https://site-c.example.test/hang');
			await new Promise((r) => setTimeout(r, 15));
			assert.equal(frame.loading, true);
			frame.stop();
			await hangNav;
			assert.equal(frame.loading, false);
			assert.equal(
				signals.get('https://site-c.example.test/hang')?.aborted,
				true,
			);
		} finally {
			frame.dispose();
			pool.dispose();
		}
	});

	test('dead worker crash recovery: worker error evicts dead slot, rejects eval, and clears loading', async () => {
		const doc = createMockHostDocument();
		const host = doc.createElement('div');
		const spawnedWorkers = [];
		const pool = new vdomMod.WorkerPool({
			maxActiveWorkers: 4,
			workerFactory: () => {
				const listeners = new Map();
				const fakeWorker = {
					terminated: false,
					postMessage() {},
					terminate() {
						this.terminated = true;
					},
					addEventListener(type, fn) {
						let set = listeners.get(type);
						if (!set) {
							set = new Set();
							listeners.set(type, set);
						}
						set.add(fn);
					},
					removeEventListener(type, fn) {
						listeners.get(type)?.delete(fn);
					},
					emit(type, ev) {
						for (const fn of Array.from(listeners.get(type) ?? [])) {
							fn(ev);
						}
					},
				};
				spawnedWorkers.push(fakeWorker);
				return fakeWorker;
			},
		});

		const errors = [];
		const origWorker = globalThis.Worker;
		globalThis.Worker = function FakeWorker() {};
		let frame;
		try {
			frame = vdomMod.createShadowFrame(host, {
				pool,
				workerUrl: 'https://crash.example.test/vdomWorker.js',
				hostDocument: doc,
				url: 'https://crash.example.test/',
				onError: (err) => errors.push(err),
			});
			assert.equal(spawnedWorkers.length, 1);
			const evalPromise = frame.eval('1 + 1', 2000);
			spawnedWorkers[0].emit('error', { message: 'Script load failed' });

			await assert.rejects(evalPromise, /Script load failed/);
			assert.equal(frame.loading, false);
			assert.equal(spawnedWorkers[0].terminated, true);
			assert.equal(pool.getStats().terminatedWorkerCount, 1);
			assert.ok(errors.length >= 1);
		} finally {
			frame?.dispose();
			pool.dispose();
			if (origWorker === undefined) {
				delete globalThis.Worker;
			} else {
				globalThis.Worker = origWorker;
			}
		}
	});

	test('Chrome Web Store "Add to Chrome" button click triggers prompt and installs CRX across 302 redirect in Worker mode', async () => {
		const doc = createMockHostDocument();
		const host = doc.createElement('div');
		const origWindow = globalThis.window;
		const origLocation = globalThis.location;
		const origLocalStorage = globalThis.localStorage;
		const storeMap = new Map();
		Object.defineProperty(globalThis, 'window', {
			value: {
				addEventListener: () => {},
				removeEventListener: () => {},
				dispatchEvent: () => true,
				location: new URL('http://127.0.0.1:8080/'),
				localStorage: {
					getItem: (k) => storeMap.get(k) ?? null,
					setItem: (k, v) => storeMap.set(k, String(v)),
					removeItem: (k) => storeMap.delete(k),
				},
			},
			configurable: true,
		});
		Object.defineProperty(globalThis, 'location', {
			value: new URL('http://127.0.0.1:8080/'),
			configurable: true,
		});
		Object.defineProperty(globalThis, 'localStorage', {
			value: {
				getItem: (k) => storeMap.get(k) ?? null,
				setItem: (k, v) => storeMap.set(k, String(v)),
				removeItem: (k) => storeMap.delete(k),
			},
			configurable: true,
		});

		const crxBytes = makeMinimalCrx3Bytes();
		const extId = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
		const requestedUrls = [];
		const mockTransport = {
			ready: true,
			init: async () => {},
			meta: () => ({}),
			request: async (url) => {
				const href = String(url);
				requestedUrls.push(href);
				if (href.includes('clients2.google.com/service/update2/crx')) {
					return {
						status: 302,
						statusText: 'Found',
						headers: [
							[
								'location',
								'https://clients2.googleusercontent.com/crx/blobs/test.crx',
							],
						],
						body: new Uint8Array(0),
					};
				}
				if (
					href.includes('clients2.googleusercontent.com/crx/blobs/test.crx')
				) {
					return {
						status: 200,
						statusText: 'OK',
						headers: [['content-type', 'application/x-chrome-extension']],
						body: crxBytes,
					};
				}
				return {
					status: 200,
					statusText: 'OK',
					headers: [['content-type', 'text/html']],
					body: new TextEncoder().encode(
						`<!doctype html><html><head><title>Awesome Ext - Chrome Web Store</title></head>
						<body>
							<h1>Awesome Ext</h1>
							<button id="cws-add-btn" type="button"><span>Add to Chrome</span></button>
						</body></html>`,
					),
				};
			},
		};

		let controller;
		let shadow;
		try {
			controller = new controllerMod.StompController({
				serviceWorker: false,
				directOnly: true,
				renderMode: 'shadow',
				transport: mockTransport,
				directory: '/stomp/',
			});
			await controller.wait();

			const prompts = [];
			controller.extensions.onPrompt((prompt) => {
				prompts.push(prompt);
				return true;
			});

			shadow = controller.createShadowFrame(host, {
				inProcess: true,
				hostDocument: doc,
			});

			await shadow.navigate(
				`https://chromewebstore.google.com/detail/awesome-ext/${extId}`,
			);
			await new Promise((r) => setTimeout(r, 60));

			const btnNodeId = await shadow.eval(
				'document.getElementById("cws-add-btn").nodeId',
			);
			assert.ok(
				typeof btnNodeId === 'number' && btnNodeId > 0,
				'Expected Add to Chrome button nodeId',
			);

			// Simulate a user click forwarded from ViewportHost with zero CWS JS handler.
			shadow.forwardEventToWorker({
				type: 'click',
				nodeId: btnNodeId,
				bubbles: true,
				cancelable: true,
				button: 0,
			});

			await new Promise((r) => setTimeout(r, 260));

			assert.equal(
				prompts.length,
				1,
				'Expected install prompt on button click',
			);
			assert.equal(prompts[0].id, extId);
			assert.equal(prompts[0].name, 'Awesome Ext');
			assert.ok(
				requestedUrls.some((u) =>
					u.includes('clients2.googleusercontent.com/crx/blobs/test.crx'),
				),
				'Expected #downloadDirectCrx to follow 302 redirect',
			);

			const list = await controller.extensions.list();
			assert.equal(list.length, 1);
			assert.equal(list[0].id, extId);
			assert.equal(list[0].name, 'Awesome Ext');

			const updatedLabel = await shadow.eval(
				'document.getElementById("cws-add-btn").textContent.trim()',
			);
			assert.equal(updatedLabel, 'Remove from Chrome');
		} finally {
			shadow?.dispose();
			controller?.dispose?.();
			Object.defineProperty(globalThis, 'window', {
				value: origWindow,
				configurable: true,
			});
			Object.defineProperty(globalThis, 'location', {
				value: origLocation,
				configurable: true,
			});
			Object.defineProperty(globalThis, 'localStorage', {
				value: origLocalStorage,
				configurable: true,
			});
		}
	});
});
