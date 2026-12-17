import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Worker as NodeWorker } from 'node:worker_threads';

const vdomMod = await import(pathToFileURL(resolve('dist/vdom.mjs')).href);
const { createShadowFrame, WorkerPool } = vdomMod;

const workerBundlePath = resolve('dist/vdomWorker.js');

const workerBootstrap = `
	const { readFileSync } = require('node:fs');
	const { parentPort, workerData } = require('node:worker_threads');
	const listeners = new Set();
	globalThis.DedicatedWorkerGlobalScope = function DedicatedWorkerGlobalScope() {};
	Object.defineProperty(globalThis.DedicatedWorkerGlobalScope, Symbol.hasInstance, {
		value: (inst) => inst === globalThis,
	});
	globalThis.self = globalThis;
	globalThis.location = new URL('https://stomp.fracit.al/stomp/vdomWorker.js');
	globalThis.postMessage = (msg, transfer) => {
		const xfer = Array.isArray(transfer)
			? transfer.filter((t) => t instanceof ArrayBuffer)
			: [];
		parentPort.postMessage(msg, xfer);
	};
	globalThis.addEventListener = (type, fn) => {
		if (type === 'message') listeners.add(fn);
	};
	globalThis.removeEventListener = (type, fn) => {
		listeners.delete(fn);
	};
	parentPort.on('message', (data) => {
		const ev = { data, ports: [] };
		for (const fn of listeners) fn(ev);
		if (typeof globalThis.onmessage === 'function') globalThis.onmessage(ev);
	});
	const code = readFileSync(workerData.bundlePath, 'utf8');
	(0, eval)(code);
`;

class NodeWorkerAdapter {
	constructor() {
		this._listeners = new Map();
		this._worker = new NodeWorker(workerBootstrap, {
			eval: true,
			workerData: { bundlePath: workerBundlePath },
		});
		this._worker.on('message', (data) => {
			const ev = { data };
			if (typeof this.onmessage === 'function') this.onmessage(ev);
			const set = this._listeners.get('message');
			if (set) for (const fn of set) fn(ev);
		});
	}
	postMessage(msg, transfer) {
		const xfer = Array.isArray(transfer)
			? transfer.filter((t) => t instanceof ArrayBuffer)
			: [];
		this._worker.postMessage(msg, xfer);
	}
	addEventListener(type, fn) {
		if (!this._listeners.has(type)) this._listeners.set(type, new Set());
		this._listeners.get(type).add(fn);
	}
	removeEventListener(type, fn) {
		this._listeners.get(type)?.delete(fn);
	}
	terminate() {
		return this._worker.terminate();
	}
}

function createMockHostDoc() {
	const makeEl = (tag) => {
		const attrs = new Map();
		const listeners = new Map();
		const styleMap = new Map();
		let liveValue = '';
		let dirtyValue = false;
		const el = {
			tagName: tag.toUpperCase(),
			localName: tag.toLowerCase(),
			nodeType: 1,
			parentNode: null,
			childNodes: [],
			children: [],
			shadowRoot: null,
			style: {
				get cssText() {
					return Array.from(styleMap.entries())
						.map(([k, v]) => `${k}: ${v}`)
						.join('; ');
				},
				set cssText(val) {
					styleMap.clear();
					for (const part of String(val).split(';')) {
						const idx = part.indexOf(':');
						if (idx === -1) continue;
						const k = part.slice(0, idx).trim();
						const v = part.slice(idx + 1).trim();
						if (k) styleMap.set(k, v);
					}
				},
				setProperty(k, v) {
					styleMap.set(k, String(v));
				},
				removeProperty(k) {
					styleMap.delete(k);
				},
				getPropertyValue(k) {
					return styleMap.get(k) ?? '';
				},
			},
			setAttribute(k, v) {
				attrs.set(k.toLowerCase(), String(v));
			},
			getAttribute(k) {
				return attrs.get(k.toLowerCase()) ?? null;
			},
			removeAttribute(k) {
				attrs.delete(k.toLowerCase());
			},
			hasAttribute(k) {
				return attrs.has(k.toLowerCase());
			},
			get id() {
				return attrs.get('id') ?? '';
			},
			get className() {
				return attrs.get('class') ?? '';
			},
			set className(v) {
				attrs.set('class', String(v));
			},
			get value() {
				return dirtyValue ? liveValue : (attrs.get('value') ?? '');
			},
			set value(v) {
				liveValue = String(v);
				dirtyValue = true;
			},
			get firstChild() {
				return this.childNodes[0] ?? null;
			},
			get textContent() {
				return this.childNodes.map((c) => c.textContent ?? '').join('');
			},
			set textContent(v) {
				this.childNodes = [];
				this.children = [];
				if (v) {
					this.childNodes.push({
						nodeType: 3,
						textContent: String(v),
						parentNode: this,
					});
				}
			},
			appendChild(c) {
				if (c.parentNode && c.parentNode.removeChild) {
					c.parentNode.removeChild(c);
				}
				c.parentNode = this;
				this.childNodes.push(c);
				if (c.nodeType === 1) this.children.push(c);
				return c;
			},
			insertBefore(c, ref) {
				if (c.parentNode && c.parentNode.removeChild) {
					c.parentNode.removeChild(c);
				}
				c.parentNode = this;
				const idx = ref ? this.childNodes.indexOf(ref) : -1;
				if (idx >= 0) this.childNodes.splice(idx, 0, c);
				else this.childNodes.push(c);
				this.children = this.childNodes.filter((x) => x.nodeType === 1);
				return c;
			},
			removeChild(c) {
				const idx = this.childNodes.indexOf(c);
				if (idx >= 0) this.childNodes.splice(idx, 1);
				this.children = this.childNodes.filter((x) => x.nodeType === 1);
				c.parentNode = null;
				return c;
			},
			replaceChildren(...nodes) {
				for (const c of this.childNodes) c.parentNode = null;
				this.childNodes = [];
				this.children = [];
				for (const n of nodes) this.appendChild(n);
			},
			addEventListener(type, fn) {
				if (!listeners.has(type)) listeners.set(type, new Set());
				listeners.get(type).add(fn);
			},
			removeEventListener(type, fn) {
				listeners.get(type)?.delete(fn);
			},
			dispatchEvent(ev) {
				ev.target = ev.target || el;
				let cur = el;
				while (cur) {
					const set = cur._listeners?.get(ev.type);
					if (set) for (const fn of set) fn(ev);
					cur = cur.parentNode || cur.host;
				}
			},
			_listeners: listeners,
			getBoundingClientRect() {
				return {
					left: 0,
					top: 0,
					width: 1280,
					height: 800,
					right: 1280,
					bottom: 800,
				};
			},
			attachShadow() {
				const sr = makeEl('#shadow-root');
				sr.nodeType = 11;
				sr.host = this;
				this.shadowRoot = sr;
				return sr;
			},
			focus() {},
			blur() {},
		};
		return el;
	};
	return {
		createElement: (tag) => makeEl(tag),
		createElementNS: (_ns, tag) => makeEl(tag),
		createTextNode: (t) => ({
			nodeType: 3,
			textContent: String(t),
			parentNode: null,
		}),
		createComment: (t) => ({
			nodeType: 8,
			textContent: String(t),
			parentNode: null,
		}),
		createDocumentFragment: () => makeEl('#fragment'),
		head: makeEl('head'),
		body: makeEl('body'),
		addEventListener() {},
		removeEventListener() {},
	};
}

function walkDom(node, fn) {
	if (!node) return;
	fn(node);
	if (node.shadowRoot) walkDom(node.shadowRoot, fn);
	if (node.childNodes) {
		for (const c of node.childNodes) walkDom(c, fn);
	}
}

function findEl(root, pred) {
	let found = null;
	walkDom(root, (n) => {
		if (!found && n.nodeType === 1 && pred(n)) found = n;
	});
	return found;
}

function clickEl(el) {
	const makeEv = (type) => ({
		type,
		bubbles: true,
		cancelable: true,
		button: 0,
		buttons: 1,
		clientX: 120,
		clientY: 120,
		pageX: 120,
		pageY: 120,
		screenX: 120,
		screenY: 120,
		pointerId: 1,
		pointerType: 'mouse',
		isPrimary: true,
		preventDefault() {
			this.defaultPrevented = true;
		},
		stopPropagation() {},
		stopImmediatePropagation() {},
	});
	for (const t of [
		'pointerdown',
		'mousedown',
		'pointerup',
		'mouseup',
		'click',
	]) {
		el.dispatchEvent(makeEv(t));
	}
}

async function waitUntil(pred, timeoutMs = 4000, stepMs = 25) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const v = pred();
		if (v) return v;
		await new Promise((r) => setTimeout(r, stepMs));
	}
	return pred();
}

describe('Speedtest.net, Google Homepage/Apps, and Google Sign-in in Real Worker Mode', () => {
	test('speedtest.net deduplicates preloaded async/module scripts & images, does not block RENDER_GATE on hanging third-party tracker CSS, and isolates throwing geolocation error callbacks', async () => {
		const pool = new WorkerPool({
			workerUrl: 'https://stomp.fracit.al/stomp/vdomWorker.js',
			maxWorkers: 2,
			WorkerClass: NodeWorkerAdapter,
		});
		const hostDoc = createMockHostDoc();
		const container = hostDoc.createElement('div');
		hostDoc.body.appendChild(container);

		const scriptFetches = new Map();
		const assetBlobFetches = new Map();
		let releaseHangingTrackerCss = null;

		const html = `<!doctype html><html><head>
			<title>Speedtest</title>
			<link rel="preload" as="script" href="https://cdn.ziffstatic.com/jst/zdconsent.js" />
			<link rel="modulepreload" href="https://r.cdnst.net/assets/en-mod.js" />
			<link rel="stylesheet" href="https://r.cdnst.net/assets/index.css" />
			<link rel="stylesheet" href="https://cdn.cookielaw.org/hanging-consent.css" />
			<link rel="stylesheet" media="print" href="https://www.speedtest.net/print.css" />
			<script async src="https://cdn.ziffstatic.com/jst/zdconsent.js"></script>
			<script type="module" src="https://r.cdnst.net/assets/app.js"></script>
		</head><body>
			<img id="badge1" src="https://r.cdnst.net/assets/app-store.svg" />
			<img id="badge2" src="https://r.cdnst.net/assets/app-store.svg" />
			<button id="go-btn"><h1>GO</h1></button>
			<div id="status">idle</div>
		</body></html>`;

		const frame = createShadowFrame(container, {
			inProcess: false,
			workerUrl: 'https://stomp.fracit.al/stomp/vdomWorker.js',
			pool,
			hostDocument: hostDoc,
			fetchBinaryResource: async (absUrl) => {
				assetBlobFetches.set(absUrl, (assetBlobFetches.get(absUrl) ?? 0) + 1);
				await new Promise((r) => setTimeout(r, 20));
				return {
					status: 200,
					statusText: 'OK',
					url: absUrl,
					headers: { 'content-type': 'image/svg+xml' },
					body: new TextEncoder().encode(
						'<svg xmlns="http://www.w3.org/2000/svg"/>',
					),
				};
			},
			fetchHtml: async () => ({
				html,
				url: 'https://www.speedtest.net/',
				cookies: '',
			}),
			fetchResource: async (url) => {
				scriptFetches.set(url, (scriptFetches.get(url) ?? 0) + 1);
				if (url.endsWith('/index.css')) {
					return '#go-btn { color: #fff; }';
				}
				if (url.includes('hanging-consent.css') || url.endsWith('/print.css')) {
					return new Promise((resolveCss) => {
						releaseHangingTrackerCss = () => resolveCss('.cmp {}');
					});
				}
				if (url.endsWith('/zdconsent.js')) {
					return 'window.__zdLoaded = true;';
				}
				if (url.endsWith('/en-mod.js')) {
					return 'export const label = "Testing...";';
				}
				if (url.endsWith('/app.js')) {
					return `
						import { label } from 'https://r.cdnst.net/assets/en-mod.js';
						const btn = document.getElementById('go-btn');
						const st = document.getElementById('status');
						btn.addEventListener('click', () => {
							navigator.geolocation.getCurrentPosition(
								() => {},
								(err) => { throw new Error("Requesting Web Location Failed '" + err + "'"); },
								{ maximumAge: 0, timeout: 10000 }
							);
							st.textContent = label;
						});
					`;
				}
				return '';
			},
		});

		try {
			const t0 = Date.now();
			await frame.navigate('https://www.speedtest.net/');
			const goBtn = await waitUntil(() =>
				findEl(container, (n) => n.getAttribute('id') === 'go-btn'),
			);
			const renderMs = Date.now() - t0;
			assert.ok(goBtn, 'GO button should render');
			assert.ok(
				renderMs < 400,
				`Expected fast render without waiting on hanging cookielaw.org CSS, took ${renderMs}ms`,
			);

			await waitUntil(
				() =>
					(scriptFetches.get('https://r.cdnst.net/assets/en-mod.js') ?? 0) >=
						1 &&
					(scriptFetches.get('https://cdn.ziffstatic.com/jst/zdconsent.js') ??
						0) >= 1,
			);
			await new Promise((r) => setTimeout(r, 120));

			assert.equal(
				scriptFetches.get('https://cdn.ziffstatic.com/jst/zdconsent.js'),
				1,
				'Preloaded async script must be fetched only once',
			);
			assert.equal(
				scriptFetches.get('https://r.cdnst.net/assets/en-mod.js'),
				1,
				'Modulepreloaded ES module must be fetched only once',
			);
			assert.equal(
				assetBlobFetches.get('https://r.cdnst.net/assets/app-store.svg'),
				1,
				'Concurrent duplicate <img> asset fetches must be deduplicated in ViewportHost',
			);

			// Click GO: geolocation errorCallback throws, but worker must survive and update DOM.
			clickEl(goBtn);
			const updated = await waitUntil(() => {
				const st = findEl(container, (n) => n.getAttribute('id') === 'status');
				return st && st.textContent === 'Testing...';
			});
			assert.ok(
				updated,
				'Worker must survive throwing geolocation errorCallback and update status',
			);
		} finally {
			releaseHangingTrackerCss?.();
			await frame.destroy();
			pool.dispose();
		}
	});

	test('Google homepage jsaction buttons open prompt suggestions and Google Apps child iframe completes MessagePort handshake before slow deferred scripts finish', async () => {
		const pool = new WorkerPool({
			workerUrl: 'https://stomp.fracit.al/stomp/vdomWorker.js',
			maxWorkers: 3,
			WorkerClass: NodeWorkerAdapter,
		});
		const hostDoc = createMockHostDoc();
		const container = hostDoc.createElement('div');
		hostDoc.body.appendChild(container);

		let releaseSlowWidgetScript = null;

		const googleHtml = `<!doctype html><html><head><title>Google</title></head><body>
			<div id="gbwa">
				<a id="apps-btn" class="gb_C" aria-label="Google apps" aria-expanded="false" role="button" tabindex="0">Apps</a>
				<div id="apps-panel" aria-hidden="true" style="display: none;"></div>
			</div>
			<div class="UUbT9" id="uub" style="display: none;">
				<div class="gDtRnb" id="gdt"></div>
			</div>
			<div class="elRzpc" data-index="1" role="button" tabindex="0" jsaction="CAGJf">
				<span class="E2vfQc" id="ask-files-span">Ask about files</span>
			</div>
			<script>
				document.addEventListener('click', (ev) => {
					const btn = ev.target.closest('[jsaction="CAGJf"]');
					if (btn) {
						document.getElementById('uub').removeAttribute('style');
						document.getElementById('gdt').textContent = 'Help me declutter your uploaded notes';
					}
				});

				let appPort = null;
				window.addEventListener('message', (ev) => {
					if (ev.origin === 'https://ogs.google.com' && ev.data === 'ogi_app' && ev.ports && ev.ports[0]) {
						appPort = ev.ports[0];
						appPort.onmessage = (pe) => {
							if (pe.data && pe.data.event === '_renderstart') {
								const panel = document.getElementById('apps-panel');
								panel.setAttribute('aria-hidden', 'false');
								panel.setAttribute('style', 'height: 570px; width: 370px;');
								document.getElementById('apps-btn').setAttribute('aria-expanded', 'true');
							}
						};
						if (typeof appPort.start === 'function') appPort.start();
						// Also test parent-to-child frame postMessage before child window.onload!
						const f = document.querySelector('iframe[name="app"]');
						if (f && f.contentWindow) {
							f.contentWindow.postMessage({ type: 'host-ack' }, 'https://ogs.google.com');
						}
					}
				});

				document.getElementById('apps-btn').addEventListener('click', () => {
					const panel = document.getElementById('apps-panel');
					const ifr = document.createElement('iframe');
					ifr.name = 'app';
					ifr.src = 'https://ogs.google.com/widget/app/so?origin=https%3A%2F%2Fwww.google.com';
					panel.appendChild(ifr);
				});
			</script>
		</body></html>`;

		const ogsHtml = `<!doctype html><html><head>
			<script defer src="https://www.gstatic.com/_/mss/boq-one-google/slow-widget.js"></script>
		</head><body>
			<a id="app-mail" href="https://mail.google.com">Gmail</a>
			<div id="ack-state">waiting</div>
			<script>
				window.addEventListener('message', (ev) => {
					if (ev.origin === 'https://www.google.com' && ev.data && ev.data.type === 'host-ack') {
						document.getElementById('ack-state').textContent = 'acked';
					}
				});
				const ch = new MessageChannel();
				window.parent.postMessage('ogi_app', 'https://www.google.com', [ch.port2]);
				ch.port1.postMessage({ event: '_renderstart', data: { wt: 'al' } });
			</script>
		</body></html>`;

		const frame = createShadowFrame(container, {
			inProcess: false,
			workerUrl: 'https://stomp.fracit.al/stomp/vdomWorker.js',
			pool,
			hostDocument: hostDoc,
			fetchHtml: async (url) => {
				if (url.startsWith('https://ogs.google.com/widget/app/so')) {
					return { html: ogsHtml, url, cookies: '' };
				}
				return {
					html: googleHtml,
					url: 'https://www.google.com/',
					cookies: '',
				};
			},
			fetchResource: async (url) => {
				if (url.includes('slow-widget.js')) {
					return new Promise((resolveJs) => {
						releaseSlowWidgetScript = () =>
							resolveJs('window.__slowDone = true;');
					});
				}
				return '';
			},
		});

		try {
			await frame.navigate('https://www.google.com/');
			const askSpan = await waitUntil(() =>
				findEl(container, (n) => n.getAttribute('id') === 'ask-files-span'),
			);
			assert.ok(askSpan, 'Ask about files span should render');

			// Click nested <span> inside jsaction="CAGJf" button.
			clickEl(askSpan);
			const openedPrompts = await waitUntil(() => {
				const uub = findEl(container, (n) => n.getAttribute('id') === 'uub');
				const gdt = findEl(container, (n) => n.getAttribute('id') === 'gdt');
				return (
					uub &&
					uub.getAttribute('style') === null &&
					gdt &&
					gdt.textContent.includes('Help me declutter')
				);
			});
			assert.ok(
				openedPrompts,
				'Clicking Ask about files should open UUbT9 dropdown',
			);

			// Click Google Apps button and verify snappy handshake BEFORE slow deferred script finishes.
			const appsBtn = findEl(
				container,
				(n) => n.getAttribute('id') === 'apps-btn',
			);
			const tApps = Date.now();
			clickEl(appsBtn);

			const appsOpened = await waitUntil(() => {
				const panel = findEl(
					container,
					(n) => n.getAttribute('id') === 'apps-panel',
				);
				return panel && panel.getAttribute('aria-hidden') === 'false';
			});
			const openMs = Date.now() - tApps;
			assert.ok(appsOpened, 'Apps popup should open via MessagePort handshake');
			assert.ok(
				openMs < 1500,
				`Expected snappy Google Apps open before slow deferred JS, took ${openMs}ms`,
			);

			// Verify parent-to-child host-ack was delivered immediately (not stalled until window.onload).
			const childAcked = await waitUntil(() => {
				const ack = findEl(
					container,
					(n) => n.getAttribute('id') === 'ack-state',
				);
				return ack && ack.textContent === 'acked';
			});
			assert.ok(
				childAcked,
				'Parent-to-child postMessage must deliver immediately once child initiates widget handshake',
			);
		} finally {
			releaseSlowWidgetScript?.();
			await frame.destroy();
			pool.dispose();
		}
	});

	test('Google Sign-in fidelity: navigator/screen/history have zero own properties, document hides internal VirtualDOM keys, eval stack has no stomp-realm leak, and /_/bscframe screen matches parent', async () => {
		const pool = new WorkerPool({
			workerUrl: 'https://stomp.fracit.al/stomp/vdomWorker.js',
			maxWorkers: 2,
			WorkerClass: NodeWorkerAdapter,
		});
		const hostDoc = createMockHostDoc();
		const container = hostDoc.createElement('div');
		hostDoc.body.appendChild(container);

		const signinHtml = `<!doctype html><html><body>
			<div id="report"></div>
			<script>
				document.guestExpando = 'ok';
				const f = document.createElement('iframe');
				f.src = '/_/bscframe';
				document.body.appendChild(f);
				const pol = trustedTypes.createPolicy('bg', { createScript: (s) => s });
				const childRes = f.contentWindow.eval(pol.createScript('screen.width + "x" + screen.height'));
				const rep = {
					navOwnKeys: Object.getOwnPropertyNames(navigator),
					screenOwnKeys: Object.getOwnPropertyNames(screen),
					histOwnKeys: Object.getOwnPropertyNames(history),
					docOwnKeys: Object.getOwnPropertyNames(document),
					hasOwnWebdriver: Object.prototype.hasOwnProperty.call(navigator, 'webdriver'),
					webdriver: navigator.webdriver,
					parentScreen: screen.width + 'x' + screen.height,
					childScreen: childRes,
					evalStackHasStomp: String(eval('(new Error()).stack')).includes('stomp-realm'),
					guestExpando: document.guestExpando,
				};
				document.getElementById('report').textContent = JSON.stringify(rep);
			</script>
		</body></html>`;

		const frame = createShadowFrame(container, {
			inProcess: false,
			workerUrl: 'https://stomp.fracit.al/stomp/vdomWorker.js',
			pool,
			hostDocument: hostDoc,
			fetchHtml: async (url) => {
				if (url.includes('/_/bscframe')) {
					return {
						html: '<!doctype html><html><body></body></html>',
						url,
						cookies: '',
					};
				}
				return {
					html: signinHtml,
					url: 'https://accounts.google.com/v3/signin/identifier',
					cookies: '__Host-GAPS=1:test:token',
				};
			},
			fetchResource: async () => '',
		});

		try {
			await frame.navigate('https://accounts.google.com/v3/signin/identifier');
			const reportEl = await waitUntil(() => {
				const el = findEl(container, (n) => n.getAttribute('id') === 'report');
				return el && el.textContent.startsWith('{') ? el : null;
			});
			assert.ok(reportEl, 'Sign-in fidelity probe should render report');
			const rep = JSON.parse(reportEl.textContent);

			assert.deepEqual(
				rep.navOwnKeys,
				[],
				'navigator must have zero own properties',
			);
			assert.deepEqual(
				rep.screenOwnKeys,
				[],
				'screen must have zero own properties',
			);
			assert.deepEqual(
				rep.histOwnKeys,
				[],
				'history must have zero own properties',
			);
			assert.equal(
				rep.hasOwnWebdriver,
				false,
				'navigator.webdriver must live on prototype',
			);
			assert.equal(rep.webdriver, false);
			assert.equal(
				rep.childScreen,
				rep.parentScreen,
				'Same-origin /_/bscframe screen must match parent screen dimensions',
			);
			assert.equal(
				rep.evalStackHasStomp,
				false,
				'eval Error.stack must not leak stomp-realm-eval.js',
			);
			assert.equal(rep.guestExpando, 'ok');
			assert.ok(
				!rep.docOwnKeys.includes('_vdomActiveElement') &&
					!rep.docOwnKeys.includes('nodesById') &&
					!rep.docOwnKeys.includes('mutationSink'),
				`document own keys must hide internal VirtualDOM fields, got: ${rep.docOwnKeys.join(', ')}`,
			);
		} finally {
			await frame.destroy();
			pool.dispose();
		}
	});

	test('Google AI Mode (udm=50): button click, incremental fetch() + TextDecoderStream + XHR readyState=3 streaming, AbortSignal cancellation, and zero ScopedCSS rescope storm in real Worker mode', async () => {
		const prevWorker = globalThis.Worker;
		globalThis.Worker = NodeWorkerAdapter;
		const pool = new WorkerPool({
			workerFactory: () => new NodeWorkerAdapter(),
			maxWorkers: 2,
		});
		const hostDoc = createMockHostDoc();
		const container = hostDoc.createElement('div');
		hostDoc.body.appendChild(container);

		const encoder = new TextEncoder();
		let fetchStreamCtrl = null;
		let xhrStreamCtrl = null;
		let abortStreamAborted = false;
		const navigations = [];

		const homeHtml = `<!doctype html><html><head><title>Google</title></head><body>
			<button id="ai-mode-btn" jsname="Evvtdf" aria-label="AI Mode" type="button">AI Mode</button>
			<script>
				document.getElementById('ai-mode-btn').addEventListener('click', function () {
					location.href = 'https://www.google.com/search?udm=50&q=what+is+webassembly';
				});
			</script>
		</body></html>`;

		const aiModeHtml = `<!doctype html><html><head><title>what is webassembly - Google AI Mode</title>
			<style>.ai-answer { animation: aiFadeIn 0.2s ease; } @keyframes aiFadeIn { from { opacity: 0; } to { opacity: 1; } }</style>
		</head><body>
			<div id="ai-output"></div>
			<div id="xhr-progress"></div>
			<div id="abort-status">pending</div>
			<div id="style-status">pending</div>
			<script>
				(async function () {
					// 1. Inject 25 dynamic <style> tags with distinct @keyframes (Google AI Mode shimmer/sparkle/typing pattern)
					const t0 = performance.now();
					for (let i = 0; i < 25; i++) {
						const st = document.createElement('style');
						st.textContent = '@keyframes aimAnim' + i + ' { from { opacity: 0; } to { opacity: 1; } } .aim-c' + i + ' { animation: aimAnim' + i + ' 1s linear; }';
						document.head.appendChild(st);
					}
					document.getElementById('style-status').textContent = 'ok:' + Math.round(performance.now() - t0);

					// 2. Streaming fetch() + TextDecoderStream + for await
					const out = document.getElementById('ai-output');
					const res = await fetch('/async/folif?udm=50&_fmt:prog');
					const textStream = res.body.pipeThrough(new TextDecoderStream());
					let chunks = 0;
					for await (const chunk of textStream) {
						chunks++;
						out.textContent += chunk;
						out.setAttribute('data-chunks', String(chunks));
					}
					out.setAttribute('data-done', '1');
				})().catch((err) => {
					document.getElementById('ai-output').textContent = 'ERR:' + (err && err.message ? err.message : String(err));
				});

				// 3. Progressive XMLHttpRequest (_fmt:prog readyState === 3)
				(function () {
					const xhr = new XMLHttpRequest();
					const loadingSnapshots = [];
					xhr.onreadystatechange = function () {
						if (xhr.readyState === 3) {
							loadingSnapshots.push(xhr.responseText);
							document.getElementById('xhr-progress').textContent = JSON.stringify(loadingSnapshots);
						} else if (xhr.readyState === 4) {
							document.getElementById('xhr-progress').setAttribute('data-done', xhr.responseText);
						}
					};
					xhr.open('GET', '/async/folsrch?udm=50&_fmt:prog', true);
					xhr.send();
				})();

				// 4. AbortSignal cancellation of an open streaming fetch()
				(async function () {
					const ac = new AbortController();
					try {
						const res = await fetch('/async/folif?abort_test=1', { signal: ac.signal });
						const reader = res.body.getReader();
						await reader.read();
						ac.abort();
						try {
							await reader.read();
						} catch {}
						document.getElementById('abort-status').textContent = 'aborted';
					} catch (e) {
						document.getElementById('abort-status').textContent = 'aborted:' + (e && e.name);
					}
				})();
			</script>
		</body></html>`;

		const frame = createShadowFrame(container, {
			inProcess: false,
			workerUrl: 'https://stomp.fracit.al/stomp/vdomWorker.js',
			pool,
			hostDocument: hostDoc,
			fetchHtml: async (url) => {
				if (url.includes('udm=50')) {
					return { html: aiModeHtml, url, cookies: '' };
				}
				return { html: homeHtml, url: 'https://www.google.com/', cookies: '' };
			},
			fetchResource: async () => '',
			fetchBinaryResource: async (absUrl, init) => {
				if (absUrl.includes('/async/folif?udm=50')) {
					const bodyStream = new ReadableStream({
						start(controller) {
							fetchStreamCtrl = controller;
						},
					});
					return {
						status: 200,
						statusText: 'OK',
						url: absUrl,
						headers: { 'content-type': 'text/plain; charset=UTF-8' },
						body: new Uint8Array(0),
						bodyStream,
					};
				}
				if (absUrl.includes('/async/folsrch?udm=50')) {
					const bodyStream = new ReadableStream({
						start(controller) {
							xhrStreamCtrl = controller;
						},
					});
					return {
						status: 200,
						statusText: 'OK',
						url: absUrl,
						headers: { 'content-type': 'text/plain; charset=UTF-8' },
						body: new Uint8Array(0),
						bodyStream,
					};
				}
				if (absUrl.includes('abort_test=1')) {
					const bodyStream = new ReadableStream({
						start(controller) {
							controller.enqueue(encoder.encode('first-token'));
						},
						cancel() {
							abortStreamAborted = true;
						},
					});
					if (init?.signal) {
						init.signal.addEventListener(
							'abort',
							() => {
								abortStreamAborted = true;
							},
							{ once: true },
						);
					}
					return {
						status: 200,
						statusText: 'OK',
						url: absUrl,
						headers: { 'content-type': 'text/event-stream' },
						body: new Uint8Array(0),
						bodyStream,
					};
				}
				return {
					status: 200,
					statusText: 'OK',
					url: absUrl,
					headers: {},
					body: new Uint8Array(0),
				};
			},
			onNavigate: (nextUrl) => {
				navigations.push(nextUrl);
			},
		});

		try {
			// Step 1: Load google.com and click the AI Mode button
			await frame.navigate('https://www.google.com/');
			const aiBtn = await waitUntil(() =>
				findEl(container, (n) => n.getAttribute('aria-label') === 'AI Mode'),
			);
			assert.ok(aiBtn, 'AI Mode button should render on Google homepage');
			clickEl(aiBtn);
			const navTarget = await waitUntil(() =>
				navigations.find((u) => u.includes('udm=50')),
			);
			assert.ok(
				navTarget && navTarget.includes('udm=50'),
				`Clicking AI Mode button should navigate to udm=50, got: ${navigations.join(', ')}`,
			);

			// Step 2: Navigate to Google AI Mode (udm=50)
			const tNav = Date.now();
			await frame.navigate(navTarget);

			// Wait for both streaming controllers to be opened
			await waitUntil(() => Boolean(fetchStreamCtrl && xhrStreamCtrl), 5000);
			assert.ok(fetchStreamCtrl, 'Streaming fetch(/async/folif) should open');
			assert.ok(xhrStreamCtrl, 'Streaming XHR(/async/folsrch) should open');

			// Step 3: Enqueue chunk 1 ONLY and verify it renders BEFORE stream closes (proves zero EOF buffering)
			fetchStreamCtrl.enqueue(encoder.encode('WebAssembly '));
			const chunk1El = await waitUntil(() => {
				const el = findEl(
					container,
					(n) => n.getAttribute('id') === 'ai-output',
				);
				return el && el.textContent.includes('WebAssembly ') ? el : null;
			});
			assert.ok(
				chunk1El,
				'Chunk 1 of AI Mode fetch() stream must render before EOF',
			);
			assert.equal(
				chunk1El.getAttribute('data-done'),
				null,
				'Stream must still be open after chunk 1',
			);

			// Enqueue chunk 2 & close
			fetchStreamCtrl.enqueue(
				encoder.encode('is a binary instruction format.'),
			);
			fetchStreamCtrl.close();
			const doneEl = await waitUntil(() => {
				const el = findEl(
					container,
					(n) => n.getAttribute('id') === 'ai-output',
				);
				return el && el.getAttribute('data-done') === '1' ? el : null;
			});
			assert.ok(doneEl, 'AI Mode fetch() stream should complete cleanly');
			assert.equal(
				doneEl.textContent,
				'WebAssembly is a binary instruction format.',
			);

			// Step 4: Verify progressive XHR fires readyState === 3 incrementally before EOF
			xhrStreamCtrl.enqueue(encoder.encode('prog-1|'));
			const xhrChunk1 = await waitUntil(() => {
				const el = findEl(
					container,
					(n) => n.getAttribute('id') === 'xhr-progress',
				);
				return el && el.textContent.includes('prog-1|') ? el : null;
			});
			assert.ok(
				xhrChunk1,
				'Progressive XHR must emit readyState === 3 for chunk 1 before EOF',
			);
			assert.equal(
				xhrChunk1.getAttribute('data-done'),
				null,
				'XHR must not be DONE while stream is still open',
			);

			xhrStreamCtrl.enqueue(encoder.encode('prog-2'));
			xhrStreamCtrl.close();
			const xhrDone = await waitUntil(() => {
				const el = findEl(
					container,
					(n) => n.getAttribute('id') === 'xhr-progress',
				);
				return el && el.getAttribute('data-done') === 'prog-1|prog-2'
					? el
					: null;
			});
			assert.ok(xhrDone, 'Progressive XHR should finish with full text');
			const snapshots = JSON.parse(xhrDone.textContent);
			assert.ok(
				snapshots.length >= 2 && snapshots[0] === 'prog-1|',
				`Expected incremental readyState=3 snapshots, got: ${xhrDone.textContent}`,
			);

			// Step 5: Verify AbortSignal propagated to host and cancelled the open stream
			const abortedOk = await waitUntil(() => abortStreamAborted, 4000);
			assert.equal(
				abortedOk,
				true,
				'AbortSignal.abort() in worker must cancel upstream streaming fetch',
			);

			// Step 6: Verify 25 dynamic @keyframes <style> injections did not cause a lag storm
			const styleStatusEl = await waitUntil(() => {
				const el = findEl(
					container,
					(n) => n.getAttribute('id') === 'style-status',
				);
				return el && el.textContent.startsWith('ok:') ? el : null;
			});
			assert.ok(
				styleStatusEl,
				'Dynamic @keyframes style injection should succeed',
			);
			const elapsedMs = Date.now() - tNav;
			assert.ok(
				elapsedMs < 5000,
				`Google AI Mode load + 25 @keyframes sheets should stay fast (<5000ms), took ${elapsedMs}ms`,
			);
		} finally {
			await frame.destroy();
			pool.dispose();
			globalThis.Worker = prevWorker;
		}
	});
});
