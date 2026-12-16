import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let controllerMod;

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
				if (child.parentNode && child.parentNode !== this) {
					child.parentNode.removeChild(child);
				}
				const idx = this.childNodes.indexOf(child);
				if (idx !== -1) this.childNodes.splice(idx, 1);
				child.parentNode = this;
				this.childNodes.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (!ref) return this.appendChild(child);
				if (child.parentNode && child.parentNode !== this) {
					child.parentNode.removeChild(child);
				}
				const existing = this.childNodes.indexOf(child);
				if (existing !== -1) this.childNodes.splice(existing, 1);
				const idx = this.childNodes.indexOf(ref);
				if (idx === -1) return this.appendChild(child);
				child.parentNode = this;
				this.childNodes.splice(idx, 0, child);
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
			remove() {
				if (this.parentNode) this.parentNode.removeChild(this);
			},
			attachShadow() {
				const sr = makeNode(11, '#shadow-root');
				sr.adoptedStyleSheets = [];
				sr.host = this;
				sr.ownerDocument = this.ownerDocument;
				this.shadowRoot = sr;
				return sr;
			},
			addEventListener(type, fn) {
				if (!listeners.has(type)) listeners.set(type, new Set());
				listeners.get(type).add(fn);
			},
			removeEventListener(type, fn) {
				listeners.get(type)?.delete(fn);
			},
			getBoundingClientRect() {
				return {
					x: 0,
					y: 0,
					top: 0,
					left: 0,
					width: 1024,
					height: 768,
					right: 1024,
					bottom: 768,
				};
			},
			querySelectorAll(selector) {
				const out = [];
				const walk = (n) => {
					for (const child of n.childNodes) {
						if (
							selector === 'style[data-stomp-fonts]' &&
							child.tagName === 'STYLE' &&
							child.hasAttribute('data-stomp-fonts')
						) {
							out.push(child);
						}
						walk(child);
					}
				};
				walk(this);
				return out;
			},
		};
		return node;
	}

	const head = makeNode(1, 'head');
	const body = makeNode(1, 'body');
	const root = makeNode(1, 'html');
	root.appendChild(head);
	root.appendChild(body);
	const doc = {
		head,
		body,
		documentElement: root,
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
			const t = makeNode(3);
			t.textContent = text;
			t.ownerDocument = doc;
			return t;
		},
		createComment(text) {
			const c = makeNode(8);
			c.textContent = text;
			c.ownerDocument = doc;
			return c;
		},
		addEventListener() {},
		removeEventListener() {},
		querySelectorAll(sel) {
			return root.querySelectorAll(sel);
		},
	};
	head.ownerDocument = doc;
	body.ownerDocument = doc;
	root.ownerDocument = doc;
	return doc;
}

function createTrackedEventTarget() {
	const active = new Map();
	return {
		active,
		count() {
			let n = 0;
			for (const set of active.values()) n += set.size;
			return n;
		},
		addEventListener(type, fn, opts) {
			if (!active.has(type)) active.set(type, new Set());
			const set = active.get(type);
			set.add(fn);
			const signal = opts && typeof opts === 'object' ? opts.signal : null;
			if (signal) {
				if (signal.aborted) {
					set.delete(fn);
				} else {
					signal.addEventListener('abort', () => set.delete(fn), {
						once: true,
					});
				}
			}
		},
		removeEventListener(type, fn) {
			active.get(type)?.delete(fn);
		},
		dispatchEvent() {
			return true;
		},
	};
}

describe('Zero-Service-Worker Worker mode and live teardown', () => {
	const savedGlobals = {};

	before(async () => {
		tempDir = mkdtempSync(join(tmpdir(), 'stomp-no-sw-test-'));
		const outfile = join(tempDir, 'controller.mjs');
		await esbuild.build({
			entryPoints: [resolve('src/controller/index.ts')],
			outfile,
			bundle: true,
			format: 'esm',
			platform: 'browser',
			target: 'es2022',
			external: ['node:*'],
		});
		controllerMod = await import(pathToFileURL(outfile).href);
	});

	after(() => {
		for (const [k, v] of Object.entries(savedGlobals)) {
			if (v === undefined) delete globalThis[k];
			else Object.defineProperty(globalThis, k, v);
		}
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	});

	function installBrowserMocks({ withSw = false } = {}) {
		const keys = [
			'window',
			'document',
			'location',
			'navigator',
			'fetch',
			'Worker',
			'ServiceWorker',
			'ServiceWorkerRegistration',
			'localStorage',
			'sessionStorage',
		];
		for (const k of keys) {
			if (!(k in savedGlobals)) {
				savedGlobals[k] = Object.getOwnPropertyDescriptor(globalThis, k);
			}
		}

		const doc = createMockHostDocument();
		const winTarget = createTrackedEventTarget();
		const swTarget = createTrackedEventTarget();
		const fetchedUrls = [];
		const spawnedWorkers = [];
		const swCalls = {
			register: 0,
			getRegistration: 0,
			getRegistrations: 0,
			addEventListener: 0,
		};

		const store = new Map();
		const memStorage = {
			getItem: (k) => (store.has(k) ? store.get(k) : null),
			setItem: (k, v) => store.set(String(k), String(v)),
			removeItem: (k) => store.delete(String(k)),
			clear: () => store.clear(),
		};

		const loc = new URL('https://example.test/');
		const win = {
			...winTarget,
			location: loc,
			document: doc,
			localStorage: memStorage,
			sessionStorage: memStorage,
		};

		class MockWorker {
			constructor(url) {
				this.url = String(url);
				this.terminated = false;
				spawnedWorkers.push(this);
			}
			postMessage() {}
			addEventListener() {}
			removeEventListener() {}
			terminate() {
				this.terminated = true;
			}
		}

		class MockServiceWorker extends EventTarget {
			constructor(scriptURL, state = 'activated') {
				super();
				this.scriptURL = scriptURL;
				this.state = state;
				this.posted = [];
			}
			postMessage(msg) {
				this.posted.push(msg);
			}
		}

		class MockServiceWorkerRegistration extends EventTarget {
			constructor(scope, worker) {
				super();
				this.scope = scope;
				this.active = worker;
				this.installing = null;
				this.waiting = null;
				this.unregistered = false;
			}
			async unregister() {
				this.unregistered = true;
				return true;
			}
		}

		const registrations = [];
		const swContainer = {
			controller: null,
			async register() {
				swCalls.register++;
				throw new Error('SW register should not be called in zero-SW mode');
			},
			async getRegistration(scope) {
				swCalls.getRegistration++;
				return registrations.find((r) => !r.unregistered && r.scope === scope);
			},
			async getRegistrations() {
				swCalls.getRegistrations++;
				return registrations.filter((r) => !r.unregistered);
			},
			addEventListener(type, fn, opts) {
				swCalls.addEventListener++;
				swTarget.addEventListener(type, fn, opts);
			},
			removeEventListener(type, fn) {
				swTarget.removeEventListener(type, fn);
			},
		};

		const nav = withSw
			? { serviceWorker: swContainer, language: 'en-US', languages: ['en-US'] }
			: { language: 'en-US', languages: ['en-US'] };

		Object.defineProperty(globalThis, 'window', {
			value: win,
			configurable: true,
			writable: true,
		});
		Object.defineProperty(globalThis, 'document', {
			value: doc,
			configurable: true,
			writable: true,
		});
		Object.defineProperty(globalThis, 'location', {
			value: loc,
			configurable: true,
			writable: true,
		});
		Object.defineProperty(globalThis, 'navigator', {
			value: nav,
			configurable: true,
			writable: true,
		});
		Object.defineProperty(globalThis, 'localStorage', {
			value: memStorage,
			configurable: true,
			writable: true,
		});
		Object.defineProperty(globalThis, 'sessionStorage', {
			value: memStorage,
			configurable: true,
			writable: true,
		});
		Object.defineProperty(globalThis, 'Worker', {
			value: MockWorker,
			configurable: true,
			writable: true,
		});
		Object.defineProperty(globalThis, 'ServiceWorker', {
			value: MockServiceWorker,
			configurable: true,
			writable: true,
		});
		Object.defineProperty(globalThis, 'ServiceWorkerRegistration', {
			value: MockServiceWorkerRegistration,
			configurable: true,
			writable: true,
		});
		Object.defineProperty(globalThis, 'fetch', {
			value: async (input) => {
				const url = String(input);
				fetchedUrls.push(url);
				return new Response(new Uint8Array(0), { status: 200 });
			},
			configurable: true,
			writable: true,
		});

		return {
			doc,
			winTarget,
			swTarget,
			fetchedUrls,
			spawnedWorkers,
			swCalls,
			registrations,
			MockServiceWorker,
			MockServiceWorkerRegistration,
		};
	}

	test('serviceWorker: false boots with zero SW, zero WASM/rewriter fetches, and working ShadowFrame + in-memory cookies', async () => {
		const env = installBrowserMocks({ withSw: false });
		const { StompController } = controllerMod;

		const seenCookies = [];
		const mockTransport = {
			ready: true,
			async init() {},
			async request(url, method, _body, headers) {
				const cookieHeader = headers.find(
					([k]) => k.toLowerCase() === 'cookie',
				)?.[1];
				seenCookies.push({ url: url.href, cookie: cookieHeader ?? '' });
				if (url.pathname === '/first') {
					return {
						status: 200,
						statusText: 'OK',
						headers: [
							['content-type', 'text/html; charset=utf-8'],
							['set-cookie', 'sid=abc123; Path=/; SameSite=Lax'],
						],
						body: new TextEncoder().encode(
							'<!doctype html><html><head><title>Zero SW</title></head><body><h1>No SW!</h1></body></html>',
						),
					};
				}
				return {
					status: 200,
					statusText: 'OK',
					headers: [['content-type', 'text/html; charset=utf-8']],
					body: new TextEncoder().encode(
						'<!doctype html><html><head><title>Second</title></head><body><p>OK</p></body></html>',
					),
				};
			},
			connect() {
				return [() => {}, () => {}];
			},
		};

		const controller = new StompController({
			serviceWorker: false,
			renderMode: 'shadow',
			transport: mockTransport,
			directory: 'https://example.test/stomp/',
		});

		assert.equal(controller.directOnly, true);
		assert.equal(controller.serviceworker, undefined);
		await controller.wait();
		assert.equal(controller.isReady, true);

		// Zero SW / WASM / rewriterLib / RewriteWorkers / keepalive clock overhead
		assert.equal(env.swCalls.register, 0);
		assert.equal(env.swCalls.addEventListener, 0);
		assert.equal(
			env.fetchedUrls.some((u) =>
				/(core\.wasm|blocker\.wasm|rewriterLib|serviceWorker)/.test(u),
			),
			false,
			`Unexpected SW/WASM fetch: ${env.fetchedUrls.join(', ')}`,
		);
		assert.equal(env.spawnedWorkers.length, 0);

		// ShadowFrame works end-to-end with in-memory cookies and zero SW
		const host = env.doc.createElement('div');
		env.doc.body.appendChild(host);
		const frame = controller.createShadowFrame(host, { inProcess: true });
		await frame.navigate('https://site.test/first');
		assert.equal(
			await controller.cookies.get('https://site.test/second'),
			'sid=abc123',
		);
		await frame.navigate('https://site.test/second');
		assert.equal(seenCookies[1].cookie, 'sid=abc123');

		// setAdblock / clearCache do not throw in directOnly mode
		const adblockRes = await controller.setAdblock(false);
		assert.equal(adblockRes.applied, 'off');
		await controller.clearCache();

		// Full dispose tears down ShadowFrames, listeners, and cookies
		controller.dispose();
		assert.equal(controller.isReady, false);
		assert.equal(controller.shadowFrames.length, 0);
		assert.equal(env.winTarget.count(), 0);
		assert.equal(await controller.cookies.get('https://site.test/second'), '');
	});

	test('StompController.unregisterServiceWorker removes only matching STomp scopes', async () => {
		const env = installBrowserMocks({ withSw: true });
		const { StompController } = controllerMod;

		const swMain = new env.MockServiceWorker(
			'https://example.test/stomp/serviceWorker.js',
		);
		const swSub = new env.MockServiceWorker(
			'https://example.test/stomp/sub/serviceWorker.js',
		);
		const swOther = new env.MockServiceWorker(
			'https://example.test/app-worker.js',
		);
		const regMain = new env.MockServiceWorkerRegistration(
			'https://example.test/stomp/',
			swMain,
		);
		const regSub = new env.MockServiceWorkerRegistration(
			'https://example.test/stomp/sub/',
			swSub,
		);
		const regOther = new env.MockServiceWorkerRegistration(
			'https://example.test/',
			swOther,
		);
		env.registrations.push(regMain, regSub, regOther);

		const removed = await StompController.unregisterServiceWorker(
			'https://example.test/stomp/',
		);
		assert.equal(removed, true);
		assert.equal(regMain.unregistered, true);
		assert.equal(regSub.unregistered, true);
		assert.equal(regOther.unregistered, false);

		const secondPass = await StompController.unregisterServiceWorker(
			'https://example.test/stomp/',
		);
		assert.equal(secondPass, false);
	});

	test('repeated Worker <-> Iframe <-> Worker cycles leak zero frames, fonts, listeners, or workers', async () => {
		const env = installBrowserMocks({ withSw: true });
		const { StompController } = controllerMod;

		const mockTransport = {
			ready: true,
			async init() {},
			async request() {
				return {
					status: 200,
					statusText: 'OK',
					headers: [['content-type', 'text/html; charset=utf-8']],
					body: new TextEncoder().encode(
						'<!doctype html><html><head><style>@font-face{font-family:T;src:url("https://site.test/t.woff2")}</style></head><body><p>Hi</p></body></html>',
					),
				};
			},
			connect() {
				return [() => {}, () => {}];
			},
		};

		for (let cycle = 0; cycle < 3; cycle++) {
			// 1. Boot SW-backed controller
			const swWorker = new env.MockServiceWorker(
				'https://example.test/stomp/serviceWorker.js',
			);
			const swReg = new env.MockServiceWorkerRegistration(
				'https://example.test/stomp/',
				swWorker,
			);
			env.registrations.push(swReg);
			const iframeCtrl = new StompController({
				serviceworker: swReg,
				renderMode: 'iframe',
				transport: mockTransport,
				directory: 'https://example.test/stomp/',
				rewriteWorkers: 0,
				adblock: false,
			});
			assert.equal(iframeCtrl.directOnly, false);

			// Unregister SW and dispose Iframe controller
			const unregistered = await iframeCtrl.unregisterServiceWorker();
			assert.equal(unregistered, true);
			assert.equal(swReg.unregistered, true);
			assert.equal(env.winTarget.count(), 0);
			assert.equal(env.swTarget.count(), 0);

			// 2. Boot zero-SW Worker controller + mount ShadowFrame
			const workerCtrl = new StompController({
				serviceWorker: false,
				renderMode: 'shadow',
				transport: mockTransport,
				directory: 'https://example.test/stomp/',
			});
			await workerCtrl.wait();
			const host = env.doc.createElement('div');
			env.doc.body.appendChild(host);
			const sf = workerCtrl.createShadowFrame(host, { inProcess: true });
			await sf.navigate('https://site.test/');

			// Dispose Worker controller completely
			workerCtrl.dispose();
			host.remove();
			assert.equal(workerCtrl.shadowFrames.length, 0);
			assert.equal(
				env.doc.querySelectorAll('style[data-stomp-fonts]').length,
				0,
			);
			assert.equal(env.winTarget.count(), 0);
			assert.equal(env.swTarget.count(), 0);
		}

		// Every spawned worker (if any) must be terminated
		for (const w of env.spawnedWorkers) {
			assert.equal(w.terminated, true);
		}
	});

	test('demo main.js stores Worker mode in PMProfile.storage, never leaks ?engine= to URL, and toggles live without reload', () => {
		const mainJs = readFileSync(resolve('demo/public/pm/main.js'), 'utf8');
		const indexHtml = readFileSync(resolve('demo/public/index.html'), 'utf8');

		// 1. Settings stored in PMProfile.storage under stomp-demo:worker-mode
		assert.match(mainJs, /WORKER_MODE_KEY\s*=\s*'stomp-demo:worker-mode'/);
		assert.match(mainJs, /UI_STORAGE\.getItem\(WORKER_MODE_KEY\)/);
		assert.match(mainJs, /UI_STORAGE\.setItem\(WORKER_MODE_KEY,/);

		// 2. Zero URL leakage: never sets ?engine= in location / URLSearchParams
		assert.equal(
			/searchParams\.set\(\s*['"]engine['"]/.test(mainJs),
			false,
			'main.js must never write ?engine= into URL searchParams',
		);
		// Legacy ?engine= param is stripped via history.replaceState
		assert.match(mainJs, /clean\.searchParams\.delete\(['"]engine['"]\)/);
		assert.match(
			mainJs,
			/history\.replaceState\(history\.state,\s*'',\s*clean\.href\)/,
		);

		// 3. Zero-SW boot in Worker mode
		assert.match(mainJs, /serviceWorker:\s*false/);

		// 4. Live toggle without location.reload() or location.replace()
		const switchFnStart = mainJs.indexOf('async function switchWorkerMode(');
		assert.notEqual(switchFnStart, -1, 'switchWorkerMode must be async');
		const switchFnEnd = mainJs.indexOf(
			'workerModeToggle.addEventListener',
			switchFnStart,
		);
		const switchBody = mainJs.slice(switchFnStart, switchFnEnd);
		assert.equal(
			/location\.(reload|replace)\(/.test(switchBody),
			false,
			'switchWorkerMode must not reload or replace the page',
		);
		assert.match(switchBody, /StompController\.unregisterServiceWorker/);
		assert.match(switchBody, /style\[data-stomp-fonts\]/);

		// 5. index.html documents live toggle on #workerMode
		assert.match(indexHtml, /id="workerMode"/);
		assert.match(indexHtml, /switches live/);
	});
});
