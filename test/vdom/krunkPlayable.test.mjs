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

	it('exports WIRE_OP cleanly', () => {
		assert.equal(typeof WIRE_OP.WS_EVENT, 'number');
	});
});
