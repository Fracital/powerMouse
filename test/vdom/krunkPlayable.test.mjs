import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
	installWorkerDomGlobals,
	installWorkerGraphicsMediaApis,
	LayoutGeometryCache,
	ScopedStyleEngine,
	ShadowFrame,
	VdomWorkerRuntime,
	VirtualDocument,
	WIRE_OP,
} from '../../dist/vdom.mjs';

describe('krunk.io playability & low-latency game rendering', () => {
	it('keeps WebGL2RenderingContext distinct from WebGLRenderingContext for Emscripten instanceof checks', () => {
		const target = {};
		const doc = new VirtualDocument({ url: 'https://krunk.io/' });
		doc.parseHTML('<!doctype html><html><body></body></html>');
		const handle = installWorkerGraphicsMediaApis(target, {
			getDocument: () => doc,
		});
		try {
			const c1 = new target.HTMLCanvasElement(320, 200);
			const c2 = new target.HTMLCanvasElement(320, 200);
			const gl1 = c1.getContext('webgl');
			const gl2 = c2.getContext('webgl2');

			assert.ok(gl1, 'webgl context created');
			assert.ok(gl2, 'webgl2 context created');

			// Emscripten GL.createContext Safari check:
			// ("webgl" == contextId) == (ctx instanceof WebGLRenderingContext)
			assert.equal(gl1 instanceof target.WebGLRenderingContext, true);
			assert.equal(gl1 instanceof target.WebGL2RenderingContext, false);
			assert.equal(gl2 instanceof target.WebGLRenderingContext, false);
			assert.equal(gl2 instanceof target.WebGL2RenderingContext, true);
			assert.equal(
				Object.prototype.toString.call(gl1),
				'[object WebGLRenderingContext]',
			);
			assert.equal(
				Object.prototype.toString.call(gl2),
				'[object WebGL2RenderingContext]',
			);
		} finally {
			handle.dispose();
		}
	});

	it('honors WebGL2 dstOffset/srcOffset/srcLength so readPixels never corrupts WASM heap at offset 0', () => {
		const target = {};
		const doc = new VirtualDocument({ url: 'https://krunk.io/' });
		doc.parseHTML('<!doctype html><html><body></body></html>');
		const handle = installWorkerGraphicsMediaApis(target, {
			getDocument: () => doc,
		});
		try {
			const canvas = new target.HTMLCanvasElement(4, 4);
			const gl = canvas.getContext('webgl2');
			assert.ok(gl instanceof target.WebGL2RenderingContext);

			gl.clearColor(1, 0, 0, 1);
			gl.clear(gl.COLOR_BUFFER_BIT);

			const heap = new Uint8Array(64);
			heap.fill(0xaa);
			const dstOffset = 32;
			gl.readPixels(0, 0, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, heap, dstOffset);

			// Bytes before dstOffset must remain untouched (no WASM memory corruption).
			for (let i = 0; i < dstOffset; i++) {
				assert.equal(heap[i], 0xaa, `byte ${i} before dstOffset was modified`);
			}
			// Pixels written at dstOffset must contain the cleared red color.
			assert.equal(heap[dstOffset], 255);
			assert.equal(heap[dstOffset + 1], 0);
			assert.equal(heap[dstOffset + 2], 0);
			assert.equal(heap[dstOffset + 3], 255);

			// Verify uniform4fv with srcOffset/srcLength reads only the slice.
			const vs = gl.createShader(gl.VERTEX_SHADER);
			const fs = gl.createShader(gl.FRAGMENT_SHADER);
			gl.shaderSource(vs, 'void main() {}');
			gl.shaderSource(fs, 'uniform vec4 uColor; void main() {}');
			gl.compileShader(vs);
			gl.compileShader(fs);
			const prog = gl.createProgram();
			gl.attachShader(prog, vs);
			gl.attachShader(prog, fs);
			gl.linkProgram(prog);
			gl.useProgram(prog);
			const loc = gl.getUniformLocation(prog, 'uColor');
			const f32Heap = new Float32Array([0, 0, 1, 2, 3, 4, 9, 9]);
			gl.uniform4fv(loc, f32Heap, 2, 4);
			assert.equal(gl.getError(), gl.NO_ERROR);
		} finally {
			handle.dispose();
		}
	});

	it('returns live viewport dimensions when a fixed 100% canvas clears inline size before getBoundingClientRect()', () => {
		const doc = new VirtualDocument({ url: 'https://krunk.io/' });
		doc.parseHTML('<!doctype html><html><body></body></html>');
		const styleEngine = new ScopedStyleEngine('krunk-test');
		const geometryCache = new LayoutGeometryCache();
		styleEngine.addStylesheet(
			'#canvas { position: fixed; left: 0; top: 0; width: 100%; height: 100%; }',
		);

		const target = {};
		const bridge = installWorkerDomGlobals(target, {
			doc,
			styleEngine,
			geometryCache,
			url: 'https://krunk.io/',
			innerWidth: 1280,
			innerHeight: 703,
		});
		try {
			const canvas = doc.createElement('canvas');
			canvas.setAttribute('id', 'canvas');
			doc.body.appendChild(canvas);

			// Simulate stale pre-CSS 300x150 host measurement after GLFW locked inline style.
			canvas.style.setProperty('width', '300px', 'important');
			canvas.style.setProperty('height', '150px', 'important');
			geometryCache.writeGeometry(canvas.nodeId, {
				x: 0,
				y: 49,
				width: 300,
				height: 150,
				scrollTop: 0,
				scrollLeft: 0,
			});

			// With inline 300x150 still set, cached geometry is returned.
			const locked = canvas.getBoundingClientRect();
			assert.equal(locked.width, 300);
			assert.equal(locked.height, 150);

			// Emscripten resize probe clears inline width/height and calls getBoundingClientRect() synchronously.
			canvas.style.width = '';
			canvas.style.height = '';
			const measured = canvas.getBoundingClientRect();
			assert.equal(measured.width, 1280);
			assert.equal(measured.height, 703);

			// Updating viewport size updates subsequent measurements.
			bridge.setViewport(1920, 1080);
			const resized = canvas.getBoundingClientRect();
			assert.equal(resized.width, 1920);
			assert.equal(resized.height, 1080);
		} finally {
			bridge.dispose();
		}
	});

	it('syncs window.innerWidth/innerHeight when LAYOUT_SYNC updates documentElement', () => {
		const posted = [];
		const runtime = new VdomWorkerRuntime((msg) => posted.push(msg));
		try {
			runtime.handleMessage({
				type: 'INIT',
				tabId: 'krunk-vp',
				url: 'https://krunk.io/',
				html: '<!doctype html><html><body><canvas id="canvas"></canvas></body></html>',
			});
			const docElId = runtime.document.documentElement.nodeId;
			runtime.handleMessage({
				type: 'LAYOUT_SYNC',
				entries: [
					{
						nodeId: docElId,
						x: 0,
						y: 0,
						width: 1440,
						height: 810,
						scrollTop: 0,
						scrollLeft: 0,
					},
				],
			});
			const dims = JSON.parse(
				runtime.realm.evaluate('JSON.stringify([innerWidth, innerHeight])'),
			);
			assert.deepEqual(dims, [1440, 810]);
		} finally {
			runtime.dispose();
		}
	});

	it('forwards high-performance and desynchronized options to transferred OffscreenCanvas WebGL2', () => {
		const calls = [];
		const fakeNativeCtx = {
			canvas: null,
			texImage2D() {},
			texSubImage2D() {},
		};
		const fakeOffscreen = {
			width: 300,
			height: 150,
			getContext(id, opts) {
				calls.push({ id, opts });
				return fakeNativeCtx;
			},
		};
		const target = {};
		const doc = new VirtualDocument({ url: 'https://krunk.io/' });
		doc.parseHTML('<!doctype html><html><body></body></html>');
		const handle = installWorkerGraphicsMediaApis(target, {
			getDocument: () => doc,
			canvasBridge: {
				getTransferredCanvas: () => fakeOffscreen,
			},
		});
		try {
			const canvas = new target.HTMLCanvasElement(1280, 703);
			canvas.nodeId = 42;
			const ctx = canvas.getContext('webgl2', {
				antialias: false,
				desynchronized: true,
			});
			assert.equal(ctx, fakeNativeCtx);
			assert.equal(calls.length, 1);
			assert.equal(calls[0].id, 'webgl2');
			assert.equal(calls[0].opts.powerPreference, 'high-performance');
			assert.equal(calls[0].opts.desynchronized, true);
			assert.equal(calls[0].opts.antialias, false);
		} finally {
			handle.dispose();
		}
	});

	it('dispatches keyboard, mouse movementX/movementY, and pointerlockchange into VdomWorkerRuntime', () => {
		const runtime = new VdomWorkerRuntime(() => {});
		try {
			runtime.handleMessage({
				type: 'INIT',
				tabId: 'krunk-input',
				url: 'https://krunk.io/',
				html: '<!doctype html><html><body><canvas id="canvas"></canvas></body></html>',
			});
			const doc = runtime.document;
			const canvas = doc.getElementById('canvas');
			assert.ok(canvas);

			runtime.realm.evaluate(`
				globalThis.__seen = [];
				document.addEventListener('pointerlockchange', () => {
					globalThis.__seen.push(['plock', document.pointerLockElement === document.getElementById('canvas')]);
				});
				document.getElementById('canvas').addEventListener('mousemove', (e) => {
					globalThis.__seen.push(['move', e.movementX, e.movementY]);
				});
				window.addEventListener('keydown', (e) => {
					globalThis.__seen.push(['down', e.key, e.code]);
				});
			`);

			runtime.handleMessage({
				type: 'EVENT',
				event: {
					type: 'pointerlockchange',
					nodeId: canvas.nodeId,
					pointerLockNodeId: canvas.nodeId,
				},
			});
			runtime.handleMessage({
				type: 'EVENT',
				event: {
					type: 'mousemove',
					nodeId: canvas.nodeId,
					clientX: 640,
					clientY: 400,
					movementX: 18,
					movementY: -7,
				},
			});
			runtime.handleMessage({
				type: 'EVENT',
				event: {
					type: 'keydown',
					nodeId: canvas.nodeId,
					bubbles: true,
					cancelable: true,
					key: 'w',
					code: 'KeyW',
					keyCode: 87,
				},
			});

			const seen = JSON.parse(
				runtime.realm.evaluate('JSON.stringify(globalThis.__seen)'),
			);
			assert.deepEqual(seen, [
				['plock', true],
				['move', 18, -7],
				['down', 'w', 'KeyW'],
			]);
		} finally {
			runtime.dispose();
		}
	});

	it('pins font blob URLs in ShadowFrame so heavy image pages never evict @font-face fonts', async () => {
		const origCreate = URL.createObjectURL;
		const origRevoke = URL.revokeObjectURL;
		let seq = 0;
		const revoked = [];
		URL.createObjectURL = () => `blob:test-${++seq}`;
		URL.revokeObjectURL = (u) => revoked.push(u);

		try {
			const makeMockEl = (tag) => ({
				tagName: tag.toUpperCase(),
				style: {
					cssText: '',
					setProperty() {},
					removeProperty() {},
					getPropertyValue: () => '',
				},
				childNodes: [],
				appendChild(c) {
					this.childNodes.push(c);
					return c;
				},
				removeChild() {},
				insertBefore(c) {
					this.childNodes.push(c);
					return c;
				},
				setAttribute() {},
				removeAttribute() {},
				getAttribute: () => null,
				addEventListener() {},
				removeEventListener() {},
			});
			const hostDoc = {
				createElement: (tag) => makeMockEl(tag),
				createElementNS: (_ns, tag) => makeMockEl(tag),
				createTextNode: (t) => ({ nodeType: 3, textContent: t }),
				createComment: (t) => ({ nodeType: 8, textContent: t }),
				head: makeMockEl('head'),
				body: makeMockEl('body'),
				addEventListener() {},
				removeEventListener() {},
			};
			const shadow = new ShadowFrame(
				{
					...makeMockEl('div'),
					attachShadow: () => ({
						...makeMockEl('shadow'),
						querySelector: () => null,
						querySelectorAll: () => [],
						adoptedStyleSheets: [],
					}),
				},
				{
					inProcess: true,
					hostDocument: hostDoc,
					url: 'https://krunk.io/',
					fetchBinaryResource: async (url) => ({
						status: 200,
						headers: {
							'content-type': url.endsWith('.woff2')
								? 'font/woff2'
								: 'image/png',
						},
						body: new Uint8Array([1, 2, 3, 4]),
					}),
				},
			);
			try {
				const fontBlob = await shadow.loadAssetBlobUrl(
					'https://krunk.io/css/fonts/material.woff2',
				);
				assert.ok(fontBlob && fontBlob.startsWith('blob:test-'));
				for (let i = 0; i < 1050; i++) {
					await shadow.loadAssetBlobUrl(`https://krunk.io/img/item-${i}.png`);
				}
				assert.equal(
					revoked.includes(fontBlob),
					false,
					'font blob URL must remain pinned across image evictions',
				);
				assert.ok(
					revoked.length > 0,
					'older image blob URLs should still be evicted above cap',
				);
			} finally {
				shadow.dispose();
			}
		} finally {
			URL.createObjectURL = origCreate;
			URL.revokeObjectURL = origRevoke;
		}
	});

	it('delivers PointerLock mousemove and pointerrawupdate deltas end-to-end through ViewportHost -> ShadowFrame binary wire -> vdomWorker for krunk.io web_take_look', async () => {
		const docListeners = new Map();
		const shadowListeners = new Map();
		let rafQueue = [];
		const addListenerTo = (map, type, fn, opts) => {
			const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
			let list = map.get(type);
			if (!list) {
				list = [];
				map.set(type, list);
			}
			list.push({ fn, capture });
		};
		const removeListenerFrom = (map, type, fn, opts) => {
			const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
			const list = map.get(type);
			if (!list) return;
			const idx = list.findIndex((x) => x.fn === fn && x.capture === capture);
			if (idx >= 0) list.splice(idx, 1);
		};
		const makeMockEl = (tag) => {
			const attrs = new Map();
			const el = {
				nodeType: 1,
				tagName: tag.toUpperCase(),
				localName: tag.toLowerCase(),
				parentNode: null,
				childNodes: [],
				style: {
					cssText: '',
					setProperty() {},
					removeProperty() {},
					getPropertyValue: () => '',
				},
				appendChild(c) {
					c.parentNode = this;
					this.childNodes.push(c);
					return c;
				},
				removeChild(c) {
					const idx = this.childNodes.indexOf(c);
					if (idx >= 0) this.childNodes.splice(idx, 1);
					c.parentNode = null;
					return c;
				},
				insertBefore(c, ref) {
					c.parentNode = this;
					const idx = ref ? this.childNodes.indexOf(ref) : -1;
					if (idx >= 0) this.childNodes.splice(idx, 0, c);
					else this.childNodes.push(c);
					return c;
				},
				setAttribute(k, v) {
					attrs.set(String(k), String(v));
				},
				removeAttribute(k) {
					attrs.delete(String(k));
				},
				getAttribute(k) {
					return attrs.has(String(k)) ? attrs.get(String(k)) : null;
				},
				addEventListener() {},
				removeEventListener() {},
				focus() {},
				requestPointerLock() {
					// Simulate real Chrome closed ShadowRoot PointerLock:
					// shadowRoot.pointerLockElement is the canvas; hostDoc.pointerLockElement is retargeted to hostEl.
					shadowRoot.pointerLockElement = el;
					hostDoc.pointerLockElement = hostEl;
					for (const entry of docListeners.get('pointerlockchange') ?? []) {
						entry.fn({ type: 'pointerlockchange', bubbles: false });
					}
					return Promise.resolve();
				},
			};
			return el;
		};

		const shadowRoot = {
			...makeMockEl('shadow'),
			pointerLockElement: null,
			querySelector: () => null,
			querySelectorAll: () => [],
			adoptedStyleSheets: [],
			addEventListener: (type, fn, opts) =>
				addListenerTo(shadowListeners, type, fn, opts),
			removeEventListener: (type, fn, opts) =>
				removeListenerFrom(shadowListeners, type, fn, opts),
		};
		const hostEl = {
			...makeMockEl('div'),
			attachShadow: () => shadowRoot,
		};
		const hostDoc = {
			pointerLockElement: null,
			createElement: (tag) => makeMockEl(tag),
			createElementNS: (_ns, tag) => makeMockEl(tag),
			createTextNode: (t) => ({ nodeType: 3, textContent: t }),
			createComment: (t) => ({ nodeType: 8, textContent: t }),
			head: makeMockEl('head'),
			body: makeMockEl('body'),
			addEventListener: (type, fn, opts) =>
				addListenerTo(docListeners, type, fn, opts),
			removeEventListener: (type, fn, opts) =>
				removeListenerFrom(docListeners, type, fn, opts),
			exitPointerLock() {
				shadowRoot.pointerLockElement = null;
				hostDoc.pointerLockElement = null;
				for (const entry of docListeners.get('pointerlockchange') ?? []) {
					entry.fn({ type: 'pointerlockchange', bubbles: false });
				}
			},
		};

		const origRaf = globalThis.requestAnimationFrame;
		const origCaf = globalThis.cancelAnimationFrame;
		let rafId = 0;
		globalThis.requestAnimationFrame = (cb) => {
			const id = ++rafId;
			rafQueue.push({ id, cb });
			return id;
		};
		globalThis.cancelAnimationFrame = (id) => {
			rafQueue = rafQueue.filter((item) => item.id !== id);
		};
		const flushRaf = () => {
			const batch = rafQueue.splice(0, rafQueue.length);
			for (const item of batch) item.cb(16);
		};

		const shadow = new ShadowFrame(hostEl, {
			inProcess: true,
			hostDocument: hostDoc,
			url: 'https://krunk.io/',
		});
		try {
			await shadow.loadHTML(
				'<!doctype html><html><body><canvas id="canvas" width="1280" height="720"></canvas></body></html>',
				'https://krunk.io/',
			);
			flushRaf();

			// Install krunk.io's exact web_take_look listeners inside the worker compartment.
			await shadow.eval(`
				globalThis.Module = { knMouse: { flick: 0, clamp: 200, raw: 0 } };
				globalThis.__plockMatched = false;
				globalThis.__aliases = null;
				const n = document.getElementById('canvas');
				document.addEventListener('pointerlockchange', () => {
					globalThis.__plockMatched = (document.pointerLockElement === n);
				});
				const r = (Module.knLook = { x: 0, y: 0, lx: 0, ly: 0 });
				const hasRaw = n && void 0 !== n.onpointerrawupdate && null != PointerEvent.prototype.getCoalescedEvents;
				globalThis.__hasRaw = Boolean(hasRaw);
				const applyDelta = (e) => {
					const t = Module.knMouse || { flick: 0, clamp: 200, raw: 0 };
					const dx = e.movementX || 0;
					const dy = e.movementY || 0;
					if (!globalThis.__aliases) {
						globalThis.__aliases = [e.mozMovementX, e.mozMovementY, e.webkitMovementX, e.webkitMovementY];
					}
					if (!t.flick || (dx < t.clamp && dx > -t.clamp)) r.lx = dx;
					r.x += r.lx || 0;
					if (!t.flick || (dy < t.clamp && dy > -t.clamp)) r.ly = dy;
					r.y += r.ly || 0;
				};
				n.addEventListener('mousemove', (e) => {
					if ((document.pointerLockElement || document.webkitPointerLockElement) !== n || (hasRaw && Module.knMouse && Module.knMouse.raw)) return;
					applyDelta(e);
				});
				if (hasRaw) {
					n.addEventListener('pointerrawupdate', (e) => {
						if ((document.pointerLockElement || document.webkitPointerLockElement) === n && Module.knMouse && Module.knMouse.raw) {
							const list = e.getCoalescedEvents();
							for (let idx = 0; idx < list.length; idx++) {
								if (list[idx].isTrusted) applyDelta(list[idx]);
							}
						}
					});
				}
				n.requestPointerLock();
				undefined;
			`);

			assert.equal(
				await shadow.eval('globalThis.__plockMatched'),
				true,
				'document.pointerLockElement === canvas must be true after requestPointerLock',
			);
			assert.equal(
				await shadow.eval('globalThis.__hasRaw'),
				true,
				'krunk.io detects onpointerrawupdate + PointerEvent.prototype.getCoalescedEvents',
			);

			const hostCanvas = shadowRoot.pointerLockElement;
			assert.ok(hostCanvas, 'host canvas should be pointer-locked');

			// 1. Standard mousemove (raw: 0): dispatch on BOTH hostDoc (capture) and shadowRoot
			// with the same event object, mimicking real Chrome propagation, and verify no double-counting.
			const moveEv = {
				type: 'mousemove',
				target: hostCanvas,
				bubbles: true,
				cancelable: true,
				clientX: 640,
				clientY: 360,
				movementX: 25,
				movementY: -12,
			};
			for (const entry of docListeners.get('mousemove') ?? []) {
				if (entry.capture) entry.fn(moveEv);
			}
			for (const entry of shadowListeners.get('mousemove') ?? []) {
				entry.fn(moveEv);
			}
			for (const entry of docListeners.get('mousemove') ?? []) {
				if (!entry.capture) entry.fn(moveEv);
			}
			flushRaf();

			assert.deepEqual(
				JSON.parse(
					String(
						await shadow.eval(
							'JSON.stringify([Module.knLook.x, Module.knLook.y, globalThis.__aliases])',
						),
					),
				),
				[25, -12, [25, -12, 25, -12]],
				'standard mousemove in PointerLock must deliver exact non-doubled movementX/movementY and vendor aliases',
			);

			// 2. Raw Mouse Input mode (raw: 1): krunk.io ignores mousemove and reads pointerrawupdate.getCoalescedEvents().
			await shadow.eval(
				'Module.knMouse.raw = 1; Module.knLook.x = 0; Module.knLook.y = 0;',
			);
			const rawEv = {
				type: 'pointerrawupdate',
				target: hostCanvas,
				bubbles: true,
				cancelable: false,
				clientX: 640,
				clientY: 360,
				movementX: 0,
				movementY: 0,
				getCoalescedEvents() {
					return [
						{ movementX: 11, movementY: -4 },
						{ movementX: 9, movementY: -6 },
					];
				},
			};
			for (const entry of docListeners.get('pointerrawupdate') ?? []) {
				if (entry.capture) entry.fn(rawEv);
			}
			for (const entry of shadowListeners.get('pointerrawupdate') ?? []) {
				entry.fn(rawEv);
			}
			flushRaf();

			assert.deepEqual(
				JSON.parse(
					String(
						await shadow.eval(
							'JSON.stringify([Module.knLook.x, Module.knLook.y])',
						),
					),
				),
				[20, -10],
				'pointerrawupdate coalesced deltas must reach krunk.io web_take_look with isTrusted=true',
			);
		} finally {
			shadow.dispose();
			globalThis.requestAnimationFrame = origRaf;
			globalThis.cancelAnimationFrame = origCaf;
		}
	});

	it('delivers real-worker (inProcess: false) PointerLock retry on user gesture, hostEl fallback, and zero-coalesced/mousemove pointerrawupdate aim deltas', async () => {
		const { resolve } = await import('node:path');
		const { Worker: NodeWorker } = await import('node:worker_threads');
		const { WorkerPool } = await import('../../dist/vdom.mjs');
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
				if (type === 'message') listeners.delete(fn);
			};
			parentPort.on('message', (data) => {
				const ev = { data, ports: [] };
				if (typeof globalThis.onmessage === 'function') globalThis.onmessage(ev);
				for (const fn of Array.from(listeners)) fn(ev);
			});
			(0, eval)(readFileSync(workerData.workerBundlePath, 'utf8'));
		`;

		const spawnedWorkers = [];
		class RealWorkerShim {
			constructor() {
				this._listeners = new Map();
				this._nw = new NodeWorker(workerBootstrap, {
					eval: true,
					workerData: { workerBundlePath },
				});
				spawnedWorkers.push(this._nw);
				this._nw.on('message', (data) => {
					const ev = { data, ports: [] };
					for (const fn of Array.from(this._listeners.get('message') ?? [])) {
						fn(ev);
					}
				});
				this._nw.on('error', (err) => {
					for (const fn of Array.from(this._listeners.get('error') ?? [])) {
						fn(err);
					}
				});
			}
			postMessage(msg, transfer) {
				const xfer = Array.isArray(transfer)
					? transfer.filter((t) => t instanceof ArrayBuffer)
					: [];
				this._nw.postMessage(msg, xfer);
			}
			addEventListener(type, fn) {
				let set = this._listeners.get(type);
				if (!set) {
					set = new Set();
					this._listeners.set(type, set);
				}
				set.add(fn);
			}
			removeEventListener(type, fn) {
				this._listeners.get(type)?.delete(fn);
			}
			terminate() {
				this._nw.terminate();
			}
		}

		const docListeners = new Map();
		const shadowListeners = new Map();
		let rafQueue = [];
		let allowPointerLock = false;
		let hostLockCalls = 0;

		const makeHostEl = (tag) => {
			const attrs = new Map();
			const styleProps = new Map();
			const children = [];
			const el = {
				nodeType: 1,
				tagName: tag.toUpperCase(),
				localName: tag.toLowerCase(),
				className: '',
				parentNode: null,
				childNodes: children,
				textContent: '',
				style: {
					setProperty(k, v) {
						styleProps.set(k, v);
					},
					removeProperty(k) {
						styleProps.delete(k);
					},
					getPropertyValue(k) {
						return styleProps.get(k) ?? '';
					},
				},
				setAttribute(k, v) {
					attrs.set(k, String(v));
				},
				removeAttribute(k) {
					attrs.delete(k);
				},
				getAttribute(k) {
					return attrs.has(k) ? attrs.get(k) : null;
				},
				appendChild(ch) {
					ch.parentNode = el;
					children.push(ch);
					return ch;
				},
				insertBefore(ch, ref) {
					ch.parentNode = el;
					const idx = ref ? children.indexOf(ref) : -1;
					if (idx >= 0) children.splice(idx, 0, ch);
					else children.push(ch);
					return ch;
				},
				removeChild(ch) {
					const idx = children.indexOf(ch);
					if (idx >= 0) children.splice(idx, 1);
					ch.parentNode = null;
					return ch;
				},
				focus() {},
				requestPointerLock() {
					// Simulate closed-ShadowRoot canvas lock rejection so ViewportHost
					// must fall back to hostEl.requestPointerLock() and retry on gesture.
					return Promise.reject(new Error('NotAllowedError'));
				},
			};
			return el;
		};

		const hostDoc = {
			head: makeHostEl('head'),
			pointerLockElement: null,
			createElement(tag) {
				return makeHostEl(tag);
			},
			createTextNode(data) {
				return { nodeType: 3, textContent: data, parentNode: null };
			},
			addEventListener(type, fn, opts) {
				const capture =
					typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
				if (!docListeners.has(type)) docListeners.set(type, []);
				docListeners.get(type).push({ fn, capture });
			},
			removeEventListener(type, fn) {
				const list = docListeners.get(type);
				if (!list) return;
				const idx = list.findIndex((item) => item.fn === fn);
				if (idx >= 0) list.splice(idx, 1);
			},
			exitPointerLock() {
				shadowRoot.pointerLockElement = null;
				hostDoc.pointerLockElement = null;
				for (const entry of docListeners.get('pointerlockchange') ?? []) {
					entry.fn({ type: 'pointerlockchange' });
				}
			},
		};

		const shadowRoot = {
			mode: 'closed',
			pointerLockElement: null,
			firstChild: null,
			children: [],
			appendChild(ch) {
				ch.parentNode = shadowRoot;
				shadowRoot.children.push(ch);
				shadowRoot.firstChild = shadowRoot.children[0] ?? null;
				return ch;
			},
			removeChild(ch) {
				const idx = shadowRoot.children.indexOf(ch);
				if (idx >= 0) shadowRoot.children.splice(idx, 1);
				shadowRoot.firstChild = shadowRoot.children[0] ?? null;
				ch.parentNode = null;
				return ch;
			},
			addEventListener(type, fn, opts) {
				const capture =
					typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
				if (!shadowListeners.has(type)) shadowListeners.set(type, []);
				shadowListeners.get(type).push({ fn, capture });
			},
			removeEventListener(type, fn) {
				const list = shadowListeners.get(type);
				if (!list) return;
				const idx = list.findIndex((item) => item.fn === fn);
				if (idx >= 0) list.splice(idx, 1);
			},
		};

		const hostEl = {
			ownerDocument: hostDoc,
			attachShadow() {
				return shadowRoot;
			},
			requestPointerLock() {
				hostLockCalls += 1;
				if (!allowPointerLock) {
					return Promise.reject(new Error('NotAllowedError: no user gesture'));
				}
				hostDoc.pointerLockElement = hostEl;
				for (const entry of docListeners.get('pointerlockchange') ?? []) {
					entry.fn({ type: 'pointerlockchange' });
				}
				return Promise.resolve();
			},
		};

		const origRaf = globalThis.requestAnimationFrame;
		const origCaf = globalThis.cancelAnimationFrame;
		const prevWorker = globalThis.Worker;
		let rafId = 0;
		globalThis.requestAnimationFrame = (cb) => {
			const id = ++rafId;
			rafQueue.push({ id, cb });
			return id;
		};
		globalThis.cancelAnimationFrame = (id) => {
			rafQueue = rafQueue.filter((item) => item.id !== id);
		};
		globalThis.Worker = RealWorkerShim;
		const flushRaf = () => {
			const batch = rafQueue.splice(0, rafQueue.length);
			for (const item of batch) item.cb(16);
		};
		const waitFor = async (pred, timeoutMs = 4000) => {
			const start = Date.now();
			while (Date.now() - start < timeoutMs) {
				flushRaf();
				if (await pred()) return;
				await new Promise((r) => setTimeout(r, 15));
			}
			throw new Error('Timed out waiting for real-worker condition');
		};

		const pool = new WorkerPool({
			workerFactory: () => new RealWorkerShim(),
		});
		const shadow = new ShadowFrame(hostEl, {
			inProcess: false,
			workerUrl: 'https://stomp.fracit.al/stomp/vdomWorker.js',
			pool,
			hostDocument: hostDoc,
			url: 'https://krunk.io/',
		});
		try {
			await shadow.loadHTML(
				'<!doctype html><html><body><canvas id="canvas" width="1280" height="720"></canvas></body></html>',
				'https://krunk.io/',
			);
			flushRaf();

			await shadow.eval(`
				globalThis.Module = { knMouse: { flick: 0, clamp: 200, raw: 1 } };
				globalThis.__plockMatched = false;
				globalThis.__plockTrusted = false;
				const n = document.getElementById('canvas');
				document.addEventListener('pointerlockchange', (e) => {
					globalThis.__plockMatched = (document.pointerLockElement === n);
					globalThis.__plockTrusted = Boolean(e.isTrusted);
				});
				const r = (Module.knLook = { x: 0, y: 0, lx: 0, ly: 0 });
				const hasRaw = n && void 0 !== n.onpointerrawupdate && null != PointerEvent.prototype.getCoalescedEvents;
				const applyDelta = (e) => {
					const dx = e.movementX || 0;
					const dy = e.movementY || 0;
					r.lx = dx;
					r.x += dx;
					r.ly = dy;
					r.y += dy;
				};
				n.addEventListener('mousemove', (e) => {
					if ((document.pointerLockElement || document.webkitPointerLockElement) !== n || (hasRaw && Module.knMouse && Module.knMouse.raw)) return;
					applyDelta(e);
				});
				if (hasRaw) {
					n.addEventListener('pointerrawupdate', (e) => {
						if ((document.pointerLockElement || document.webkitPointerLockElement) === n && Module.knMouse && Module.knMouse.raw) {
							const list = e.getCoalescedEvents();
							for (let idx = 0; idx < list.length; idx++) {
								if (list[idx].isTrusted) applyDelta(list[idx]);
							}
						}
					});
				}
				n.requestPointerLock();
				undefined;
			`);

			// First async requestPointerLock() failed without user gesture, so ViewportHost armed a retry.
			await waitFor(() => hostLockCalls >= 1);
			assert.equal(hostDoc.pointerLockElement, null);

			// User clicks canvas inside closed ShadowRoot: ViewportHost retries synchronously inside mousedown.
			allowPointerLock = true;
			const findCanvas = (node) => {
				if (!node) return null;
				if (node.tagName === 'CANVAS') return node;
				for (const ch of node.childNodes ?? node.children ?? []) {
					const found = findCanvas(ch);
					if (found) return found;
				}
				return null;
			};
			const hostCanvas = findCanvas(shadowRoot);
			assert.ok(hostCanvas, 'host canvas should exist in closed shadowRoot');
			for (const entry of shadowListeners.get('mousedown') ?? []) {
				entry.fn({
					type: 'mousedown',
					target: hostCanvas,
					button: 0,
					buttons: 1,
				});
			}
			await waitFor(
				async () => (await shadow.eval('globalThis.__plockMatched')) === true,
			);
			assert.equal(
				await shadow.eval('globalThis.__plockTrusted'),
				true,
				'pointerlockchange must be isTrusted=true',
			);

			// 1. Even if Brave/Chromium never fires pointerrawupdate, mousemove synthesizes pointerrawupdate in raw mode.
			const moveEv = {
				type: 'mousemove',
				target: hostCanvas,
				bubbles: true,
				cancelable: true,
				movementX: 14,
				movementY: -7,
			};
			for (const entry of docListeners.get('mousemove') ?? []) {
				if (entry.capture) entry.fn(moveEv);
			}
			flushRaf();
			await waitFor(async () => (await shadow.eval('Module.knLook.x')) === 14);
			assert.equal(await shadow.eval('Module.knLook.y'), -7);

			// 2. Native pointerrawupdate whose coalesced events have 0,0 must fall back to top-level movementX/movementY.
			const zeroCoalescedRawEv = {
				type: 'pointerrawupdate',
				target: hostCanvas,
				bubbles: true,
				cancelable: false,
				movementX: 19,
				movementY: -11,
				getCoalescedEvents() {
					return [{ movementX: 0, movementY: 0 }];
				},
			};
			for (const entry of docListeners.get('pointerrawupdate') ?? []) {
				if (entry.capture) entry.fn(zeroCoalescedRawEv);
			}
			flushRaf();
			await waitFor(async () => (await shadow.eval('Module.knLook.x')) === 33);
			assert.equal(await shadow.eval('Module.knLook.y'), -18);
		} finally {
			shadow.dispose();
			pool.dispose();
			for (const nw of spawnedWorkers) {
				try {
					nw.terminate();
				} catch {
					// Ignore already terminated worker.
				}
			}
			globalThis.Worker = prevWorker;
			globalThis.requestAnimationFrame = origRaf;
			globalThis.cancelAnimationFrame = origCaf;
		}
	});

	it('registers hoisted krunk.io GameFont and Material Icons via document.fonts FontFace API and pins font blobs across >512 viewport assets', async () => {
		const addedFonts = new Set();
		const loadedFamilies = [];
		const origFontFace = globalThis.FontFace;
		class FakeFontFace {
			constructor(family, source, descriptors) {
				this.family = family;
				this.source = source;
				this.descriptors = descriptors;
			}
			load() {
				loadedFamilies.push(this.family);
				return Promise.resolve(this);
			}
		}
		globalThis.FontFace = FakeFontFace;

		const makeHostEl = (tag) => {
			const attrs = new Map();
			const styleProps = new Map();
			const children = [];
			const el = {
				nodeType: 1,
				tagName: tag.toUpperCase(),
				localName: tag.toLowerCase(),
				className: '',
				parentNode: null,
				childNodes: children,
				textContent: '',
				style: {
					setProperty(k, v) {
						styleProps.set(k, v);
					},
					removeProperty(k) {
						styleProps.delete(k);
					},
				},
				setAttribute(k, v) {
					attrs.set(k, String(v));
				},
				removeAttribute(k) {
					attrs.delete(k);
				},
				getAttribute(k) {
					return attrs.has(k) ? attrs.get(k) : null;
				},
				appendChild(ch) {
					ch.parentNode = el;
					children.push(ch);
					return ch;
				},
				insertBefore(ch, ref) {
					ch.parentNode = el;
					const idx = ref ? children.indexOf(ref) : -1;
					if (idx >= 0) children.splice(idx, 0, ch);
					else children.push(ch);
					return ch;
				},
				removeChild(ch) {
					const idx = children.indexOf(ch);
					if (idx >= 0) children.splice(idx, 1);
					ch.parentNode = null;
					return ch;
				},
			};
			return el;
		};

		const hostHead = makeHostEl('head');
		const hostDoc = {
			head: hostHead,
			fonts: {
				add(ff) {
					addedFonts.add(ff);
				},
				delete(ff) {
					addedFonts.delete(ff);
				},
			},
			createElement(tag) {
				return makeHostEl(tag);
			},
			createTextNode(data) {
				return { nodeType: 3, textContent: data, parentNode: null };
			},
		};
		const shadowRoot = {
			mode: 'closed',
			firstChild: null,
			children: [],
			appendChild(ch) {
				ch.parentNode = shadowRoot;
				shadowRoot.children.push(ch);
				shadowRoot.firstChild = shadowRoot.children[0] ?? null;
				return ch;
			},
			removeChild(ch) {
				const idx = shadowRoot.children.indexOf(ch);
				if (idx >= 0) shadowRoot.children.splice(idx, 1);
				shadowRoot.firstChild = shadowRoot.children[0] ?? null;
				ch.parentNode = null;
				return ch;
			},
			addEventListener() {},
			removeEventListener() {},
		};
		const hostEl = {
			ownerDocument: hostDoc,
			attachShadow() {
				return shadowRoot;
			},
		};

		let blobSeq = 0;
		const origCreateObjectURL = URL.createObjectURL;
		const origRevokeObjectURL = URL.revokeObjectURL;
		const revoked = new Set();
		URL.createObjectURL = () =>
			`blob:https://stomp.fracit.al/font-${++blobSeq}`;
		URL.revokeObjectURL = (u) => {
			revoked.add(u);
		};

		const shadow = new ShadowFrame(hostEl, {
			inProcess: true,
			hostDocument: hostDoc,
			url: 'https://krunk.io/',
			fetchResource: async (url) => {
				if (url.endsWith('/css/main.css')) {
					return `@font-face{font-family:'GameFont';src:url("./fonts/FrVrKrunkerBold2.ttf")}*{font-family:'GameFont'}`;
				}
				if (url.endsWith('/css/material-icons.css')) {
					return `@font-face{font-family:'Material Icons';font-style:normal;font-weight:400;src:url(./fonts/flUhRq6tzZclQEJ-Vdg-IuiaDsNc.woff2) format('woff2')}.material-icons{font-family:'Material Icons'}`;
				}
				return '';
			},
			fetchBinaryResource: async (url) => ({
				status: 200,
				statusText: 'OK',
				url,
				headers: {
					'content-type': url.endsWith('.woff2') ? 'font/woff2' : 'font/ttf',
				},
				body: new Uint8Array([0, 1, 2, 3]),
			}),
		});
		try {
			await shadow.loadHTML(
				'<!doctype html><html><head><link rel="stylesheet" href="css/main.css"><link rel="stylesheet" href="css/material-icons.css"></head><body><i class="material-icons">settings</i></body></html>',
				'https://krunk.io/',
			);
			await new Promise((r) => setTimeout(r, 80));

			const families = [...addedFonts].map((ff) => ff.family);
			assert.ok(
				families.some((f) => f.endsWith('-GameFont')),
				`expected GameFont registered in document.fonts, got: ${JSON.stringify(families)}`,
			);
			assert.ok(
				families.some((f) => f.endsWith('-Material Icons')),
				`expected Material Icons registered in document.fonts, got: ${JSON.stringify(families)}`,
			);
			assert.ok(
				loadedFamilies.some((f) => f.endsWith('-Material Icons')),
				'expected FontFace.load() to be invoked for Material Icons',
			);

			// Flood ViewportHost.resolvedBlobUrls with >512 non-font image blobs and confirm fonts stay pinned.
			const vp = shadow.viewport;
			for (let i = 0; i < 600; i++) {
				vp.preloadAssetBlobUrl(
					`https://assets.krunk.io/textures/tex_${i}.png`,
					`blob:https://stomp.fracit.al/tex-${i}`,
				);
			}
			assert.ok(
				vp.resolvedBlobUrls.has(
					'https://krunk.io/css/fonts/FrVrKrunkerBold2.ttf',
				),
				'GameFont URL must remain pinned in ViewportHost.resolvedBlobUrls after >512 image assets',
			);
			assert.ok(
				vp.resolvedBlobUrls.has(
					'https://krunk.io/css/fonts/flUhRq6tzZclQEJ-Vdg-IuiaDsNc.woff2',
				),
				'Material Icons URL must remain pinned in ViewportHost.resolvedBlobUrls after >512 image assets',
			);
			const gameFontBlob = vp.resolvedBlobUrls.get(
				'https://krunk.io/css/fonts/FrVrKrunkerBold2.ttf',
			);
			const materialIconsBlob = vp.resolvedBlobUrls.get(
				'https://krunk.io/css/fonts/flUhRq6tzZclQEJ-Vdg-IuiaDsNc.woff2',
			);
			assert.equal(
				revoked.has(gameFontBlob),
				false,
				'GameFont blob URL must not be revoked',
			);
			assert.equal(
				revoked.has(materialIconsBlob),
				false,
				'Material Icons blob URL must not be revoked',
			);

			shadow.dispose();
			assert.equal(
				addedFonts.size,
				0,
				'dispose() must remove registered FontFace instances from document.fonts',
			);
		} finally {
			shadow.dispose();
			globalThis.FontFace = origFontFace;
			URL.createObjectURL = origCreateObjectURL;
			URL.revokeObjectURL = origRevokeObjectURL;
		}
	});

	it('exports WIRE_OP cleanly', () => {
		assert.equal(typeof WIRE_OP.WS_EVENT, 'number');
	});
});
