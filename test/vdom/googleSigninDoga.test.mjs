import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import {
	createShadowFrame,
	decodeWireFrame,
	encodeWireFrame,
	MUTATION_OP,
	VdomWorkerRuntime,
	ViewportHost,
	WIRE_OP,
} from '../../dist/vdom.mjs';

function createMockHostDocument() {
	let idCounter = 0;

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
			setAttribute(name, value) {
				attrs.set(String(name).toLowerCase(), String(value));
			},
			removeAttribute(name) {
				attrs.delete(String(name).toLowerCase());
			},
			getAttribute(name) {
				const k = String(name).toLowerCase();
				return attrs.has(k) ? attrs.get(k) : null;
			},
			hasAttribute(name) {
				return attrs.has(String(name).toLowerCase());
			},
			appendChild(child) {
				if (child.parentNode && child.parentNode !== this) {
					const idx = child.parentNode.childNodes.indexOf(child);
					if (idx !== -1) child.parentNode.childNodes.splice(idx, 1);
				}
				child.parentNode = this;
				this.childNodes.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (!ref) return this.appendChild(child);
				if (child.parentNode) {
					const oldIdx = child.parentNode.childNodes.indexOf(child);
					if (oldIdx !== -1) child.parentNode.childNodes.splice(oldIdx, 1);
				}
				const idx = this.childNodes.indexOf(ref);
				child.parentNode = this;
				if (idx === -1) this.childNodes.push(child);
				else this.childNodes.splice(idx, 0, child);
				return child;
			},
			removeChild(child) {
				const idx = this.childNodes.indexOf(child);
				if (idx !== -1) {
					this.childNodes.splice(idx, 1);
					child.parentNode = null;
				}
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
			attachShadow({ mode }) {
				const sr = makeNode(11);
				sr.mode = mode;
				sr.host = this;
				sr.adoptedStyleSheets = [];
				this.shadowRoot = sr;
				return sr;
			},
			getBoundingClientRect() {
				return {
					x: 0,
					y: 0,
					width: 300,
					height: 40,
					top: 0,
					left: 0,
					right: 300,
					bottom: 40,
				};
			},
		};
		return node;
	}

	const hostDoc = {
		createElement(tag) {
			const el = makeNode(1, tag);
			el.ownerDocument = hostDoc;
			return el;
		},
		createElementNS(ns, tag) {
			const el = makeNode(1, tag, ns);
			el.ownerDocument = hostDoc;
			return el;
		},
		createTextNode(text) {
			const t = makeNode(3);
			t.textContent = text;
			t.ownerDocument = hostDoc;
			return t;
		},
		createDocumentFragment() {
			const f = makeNode(11);
			f.ownerDocument = hostDoc;
			return f;
		},
		addEventListener() {},
		removeEventListener() {},
	};

	return { hostDoc };
}

describe('Google Sign-in & Shadow/Worker regressions', () => {
	test('VdomWorkerRuntime initializes cleanly when SharedArrayBuffer is unavailable', () => {
		const origSab = globalThis.SharedArrayBuffer;
		const outbound = [];
		try {
			Object.defineProperty(globalThis, 'SharedArrayBuffer', {
				value: undefined,
				configurable: true,
				writable: true,
			});
			const runtime = new VdomWorkerRuntime((msg) => {
				outbound.push(msg);
			});
			const initBuf = encodeWireFrame(WIRE_OP.INIT, {
				tabId: 'no-sab-tab',
				url: 'https://accounts.google.com/',
				origin: 'https://accounts.google.com',
			});
			runtime.handleMessage(initBuf);
			runtime.handleMessage({
				type: 'SYNC_DIALOG_INIT',
				tabId: 'no-sab-tab',
				dialogBuffer: undefined,
				syncLayoutBuffer: undefined,
			});
			runtime.handleMessage({
				type: 'SYNC_LAYOUT_INIT',
				tabId: 'no-sab-tab',
				syncLayoutBuffer: undefined,
			});
			const loadBuf = encodeWireFrame(WIRE_OP.LOAD_HTML, {
				html: '<!doctype html><html><head><title>Sign in</title></head><body><h1>Sign in</h1></body></html>',
				url: 'https://accounts.google.com/',
			});
			runtime.handleMessage(loadBuf);

			const frames = outbound
				.filter((m) => m instanceof ArrayBuffer)
				.map((buf) => decodeWireFrame(buf));
			assert.ok(
				frames.some((f) => f.opcode === WIRE_OP.READY),
				'Expected READY wire frame without SharedArrayBuffer',
			);
			assert.ok(
				!frames.some((f) => f.opcode === WIRE_OP.ERROR),
				'Expected zero ERROR wire frames without SharedArrayBuffer',
			);
			runtime.dispose();
		} finally {
			Object.defineProperty(globalThis, 'SharedArrayBuffer', {
				value: origSab,
				configurable: true,
				writable: true,
			});
		}
	});

	test('ViewportHost removes emptied sheets and ignores <noscript> styles', async () => {
		const { hostDoc } = createMockHostDocument();
		const hostEl = hostDoc.createElement('div');
		const frame = createShadowFrame(hostEl, {
			inProcess: true,
			hostDocument: hostDoc,
			url: 'https://accounts.google.com/',
		});
		try {
			frame.loadHTML(
				`<!doctype html>
				<html>
					<head>
						<noscript><style>body { opacity: 0; }</style></noscript>
						<style id="boot">body { opacity: 0; }</style>
						<style id="btn">.gb_A { background: #0b57d0; color: #fff; border-radius: 100px; }</style>
					</head>
					<body>
						<a class="gb_A">Sign in</a>
					</body>
				</html>`,
				'https://accounts.google.com/',
			);
			await new Promise((r) => setTimeout(r, 50));
			frame.viewport.flush();

			const sr = hostEl.shadowRoot;
			const getStyleTexts = () =>
				sr.childNodes
					.filter((n) => n.tagName === 'STYLE')
					.map((n) => n.textContent);

			assert.ok(
				getStyleTexts().some((t) => t.includes('opacity: 0')),
				'Initial boot style should be applied',
			);

			// Remove the boot <style> (as Google Accounts does after hydration)
			await frame.eval(
				`(() => { const s = document.getElementById('boot'); if (s) s.remove(); return 'removed'; })()`,
			);
			await new Promise((r) => setTimeout(r, 30));
			frame.viewport.flush();

			assert.ok(
				!getStyleTexts().some((t) => t.includes('opacity: 0')),
				'Removed boot style and <noscript> style must not keep opacity: 0 in ShadowRoot',
			);

			// Repeatedly mutating a <style> element must not leak duplicate sheets
			for (let i = 0; i < 5; i++) {
				await frame.eval(
					`(() => { document.getElementById('btn').textContent = '.gb_A { padding: ${10 + i}px 12px; }'; return 'ok'; })()`,
				);
			}
			await new Promise((r) => setTimeout(r, 30));
			frame.viewport.flush();

			const btnSheets = getStyleTexts().filter((t) => t.includes('.gb_A'));
			assert.equal(
				btnSheets.length,
				1,
				`Expected 1 active sheet for mutated <style>, got ${btnSheets.length}`,
			);
			assert.ok(btnSheets[0].includes('14px 12px'));
		} finally {
			frame.dispose();
		}
	});

	test('ViewportHost direct SET_SHEET empty clears previous sheet entry', () => {
		const { hostDoc } = createMockHostDocument();
		const hostEl = hostDoc.createElement('div');
		const vp = new ViewportHost(hostEl, {
			instanceId: 'sheet-clear-test',
			hostDocument: hostDoc,
		});
		try {
			vp.enqueue([
				{
					op: MUTATION_OP.SET_SHEET,
					sheetId: 7,
					cssText: 'body { opacity: 0; }',
				},
			]);
			vp.flush();
			const sr = hostEl.shadowRoot;
			assert.ok(
				sr.childNodes.some(
					(n) => n.tagName === 'STYLE' && n.textContent.includes('opacity: 0'),
				),
			);

			vp.enqueue([{ op: MUTATION_OP.SET_SHEET, sheetId: 7, cssText: '' }]);
			vp.flush();
			assert.ok(
				!sr.childNodes.some(
					(n) => n.tagName === 'STYLE' && n.textContent.includes('opacity: 0'),
				),
				'Empty SET_SHEET must delete the stylesheet from the ShadowRoot',
			);
		} finally {
			vp.dispose();
		}
	});

	test('ShadowFrame marks child iframe fetchHtml with childFrame:true and dispatches iframe load', async () => {
		const { hostDoc } = createMockHostDocument();
		const hostEl = hostDoc.createElement('div');
		const fetchCalls = [];
		const frame = createShadowFrame(hostEl, {
			inProcess: true,
			hostDocument: hostDoc,
			url: 'https://accounts.google.com/v3/signin/identifier',
			fetchHtml: async (url, init) => {
				fetchCalls.push({ url, childFrame: Boolean(init?.childFrame) });
				return {
					html: '<!doctype html><html><head></head><body>ok</body></html>',
					url,
				};
			},
		});
		try {
			frame.loadHTML(
				`<!doctype html>
				<html>
					<head><title>Sign in</title></head>
					<body>
						<script>
							window.__iframeLoaded = false;
							const f = document.createElement('iframe');
							f.id = 'bsc';
							f.addEventListener('load', () => { window.__iframeLoaded = true; });
							f.src = '/_/bscframe';
							document.body.appendChild(f);
						</script>
					</body>
				</html>`,
				'https://accounts.google.com/v3/signin/identifier',
			);

			await new Promise((r) => setTimeout(r, 120));
			frame.viewport.flush();

			const childCall = fetchCalls.find((c) => c.url.includes('/_/bscframe'));
			assert.ok(
				childCall,
				'Expected child iframe fetchHtml call for /_/bscframe',
			);
			assert.equal(
				childCall.childFrame,
				true,
				'Child iframe fetchHtml must set childFrame: true so parent referer is not clobbered',
			);

			const loaded = await frame.eval('Boolean(window.__iframeLoaded)');
			assert.equal(
				loaded,
				true,
				'Child iframe load event must fire on parent iframe element',
			);

			// Same-origin child iframe contentWindow must expose standard JS built-ins
			const builtins = await frame.eval(`JSON.stringify({
				hasObject: typeof document.getElementById('bsc').contentWindow.Object === 'function',
				hasFunction: typeof document.getElementById('bsc').contentWindow.Function === 'function',
				hasArray: typeof document.getElementById('bsc').contentWindow.Array === 'function',
				hasUint8Array: typeof document.getElementById('bsc').contentWindow.Uint8Array === 'function',
				hasPromise: typeof document.getElementById('bsc').contentWindow.Promise === 'function',
			})`);
			assert.deepEqual(JSON.parse(builtins), {
				hasObject: true,
				hasFunction: true,
				hasArray: true,
				hasUint8Array: true,
				hasPromise: true,
			});
		} finally {
			frame.dispose();
		}
	});

	test('FetchModule materializes ReadableStream bodies on WebKit NotSupportedError (POST batchexecute?rpcids=MI613e)', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'stomp-fetch-stream-'));
		const savedResponseProto = Object.getOwnPropertyDescriptors(
			Response.prototype,
		);
		const savedRequestProto = Object.getOwnPropertyDescriptors(
			Request.prototype,
		);
		const savedHeadersProto = Object.getOwnPropertyDescriptors(
			Headers.prototype,
		);
		const savedResponseRedirect = Response.redirect;
		try {
			const outfile = join(dir, 'fetchModule.mjs');
			await esbuild.build({
				stdin: {
					contents: `
						export { default as FetchModule, isReadableStream, isReadableStreamUploadError, materializeReadableStream, materializeRequestInit } from './src/inject/modules/Fetch.ts';
						export { default as StompURL } from './src/StompURL.ts';
					`,
					resolveDir: resolve('.'),
					loader: 'ts',
				},
				outfile,
				bundle: true,
				format: 'esm',
				platform: 'neutral',
				mainFields: ['module', 'main'],
				inject: [resolve('src/inject/snapshot.ts')],
				logLevel: 'silent',
			});
			const mod = await import(pathToFileURL(outfile).href);
			const {
				FetchModule,
				StompURL,
				isReadableStream,
				isReadableStreamUploadError,
				materializeReadableStream,
				materializeRequestInit,
			} = mod;

			const payload =
				'f.req=%5B%5B%5B%22MI613e%22%2C%22%5B%5D%22%2Cnull%2C%22generic%22%5D%5D%5D';
			const encoded = new TextEncoder().encode(payload);
			const makeStream = () =>
				new ReadableStream({
					start(controller) {
						controller.enqueue(encoded.subarray(0, 16));
						controller.enqueue(encoded.subarray(16));
						controller.close();
					},
				});

			assert.equal(isReadableStream(makeStream()), true);
			assert.equal(isReadableStream('plain-string'), false);

			const bytes = await materializeReadableStream(makeStream());
			assert.ok(bytes instanceof Uint8Array);
			assert.equal(new TextDecoder().decode(bytes), payload);

			const matInit = await materializeRequestInit({
				method: 'POST',
				body: makeStream(),
			});
			assert.ok(matInit.body instanceof Uint8Array);
			assert.equal(new TextDecoder().decode(matInit.body), payload);

			const webkitErr = new DOMException(
				'ReadableStream uploading is not supported',
				'NotSupportedError',
			);
			assert.equal(isReadableStreamUploadError(webkitErr), true);
			assert.equal(
				isReadableStreamUploadError(new TypeError('Failed to fetch')),
				false,
			);

			// Exercise FetchModule.apply() with a simulated WebKit routedFetch that rejects
			// Request/ReadableStream uploads with NotSupportedError and accepts buffered bytes.
			const routedCalls = [];
			const fakeRealm = {
				EventSource: class FakeEventSource {
					get url() {
						return '';
					}
				},
				MessageEvent: class FakeMessageEvent {
					get origin() {
						return '';
					}
				},
				Event: class FakeEvent {
					get target() {
						return null;
					}
				},
				Response,
				Request,
				Headers,
				TypeError,
				DOMException,
				Promise,
				ArrayBuffer,
				Uint8Array,
				Blob,
				JSON,
				location: { href: 'https://stomp.local/stomp/test/' },
				fetch: async () => new Response('unused'),
			};
			const fakeProxy = {
				wrapFunction(target, handler, isCtor) {
					if (isCtor) {
						return new Proxy(target, {
							construct(t, args, newTarget) {
								return handler(t, undefined, args, newTarget);
							},
						});
					}
					return function (...args) {
						return handler(target, this, args);
					};
				},
			};
			const fakeCodec = {
				encode: (s) => encodeURIComponent(s),
				encodeStable: (s) => encodeURIComponent(s),
				decode: (s) => decodeURIComponent(s),
			};
			const clientUrl = new StompURL(
				'https://accounts.google.com/v3/signin/identifier',
				fakeCodec,
				'https://stomp.local/stomp/test/',
			);
			const fakeClient = {
				global: fakeRealm,
				isWorker: false,
				opaqueRequests: false,
				baseHref: 'https://accounts.google.com/v3/signin/identifier',
				url: clientUrl,
				getModule: () => fakeProxy,
				encodingParse: (text, base) => new URL(text, base),
				originOf: () => 'https://stomp.local',
				notifyResponse: () => {},
				abortRequest: () => {},
				routedFetch: async (url, init) => {
					const isStreamBody =
						init instanceof Request || isReadableStream(init?.body);
					routedCalls.push({ url, isStreamBody, body: init?.body });
					if (isStreamBody) {
						throw new DOMException(
							'ReadableStream uploading is not supported',
							'NotSupportedError',
						);
					}
					const bodyText =
						init?.body instanceof ArrayBuffer
							? new TextDecoder().decode(new Uint8Array(init.body))
							: init?.body instanceof Uint8Array
								? new TextDecoder().decode(init.body)
								: String(init?.body ?? '');
					return new Response(JSON.stringify({ received: bodyText }), {
						status: 200,
						headers: { 'content-type': 'application/json' },
					});
				},
			};

			const fetchMod = new FetchModule(fakeClient);
			fetchMod.apply();

			const req = new fakeRealm.Request(
				'https://accounts.google.com/_/AccountsSignInUi/data/batchexecute?rpcids=MI613e',
				{
					method: 'POST',
					headers: {
						'content-type': 'application/x-www-form-urlencoded;charset=UTF-8',
					},
					body: payload,
				},
			);
			const res1 = await fakeRealm.fetch(req);
			assert.equal(res1.status, 200);
			assert.deepEqual(await res1.json(), { received: payload });

			const res2 = await fakeRealm.fetch(
				'https://accounts.google.com/_/AccountsSignInUi/data/batchexecute?rpcids=MI613e',
				{
					method: 'POST',
					body: makeStream(),
					duplex: 'half',
				},
			);
			assert.equal(res2.status, 200);
			assert.deepEqual(await res2.json(), { received: payload });
			assert.ok(
				routedCalls.some((c) => !c.isStreamBody),
				'Expected buffered retry/materialized payload to reach routedFetch',
			);
		} finally {
			Response.redirect = savedResponseRedirect;
			Object.defineProperties(Response.prototype, savedResponseProto);
			Object.defineProperties(Request.prototype, savedRequestProto);
			Object.defineProperties(Headers.prototype, savedHeadersProto);
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
