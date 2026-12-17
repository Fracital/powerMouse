import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RealmEnvironment } from '../../dist/realm.mjs';
import {
	installWorkerDomGlobals,
	LayoutGeometryCache,
	MUTATION_OP,
	ScopedStyleEngine,
	ShadowFrame,
	ViewportHost,
	VirtualDocument,
} from '../../dist/vdom.mjs';

function flushMicrotasks(turns = 8) {
	let p = Promise.resolve();
	for (let i = 0; i < turns; i++) {
		p = p.then(() => undefined);
	}
	return p;
}

function createResizableCanvasHostEnv(initialW = 1280, initialH = 720) {
	let vpW = initialW;
	let vpH = initialH;
	let rootOriginReads = 0;
	const hostListeners = new Map();

	const makeStyle = () => {
		const map = new Map();
		return {
			setProperty(k, v) {
				map.set(k, String(v));
			},
			removeProperty(k) {
				map.delete(k);
			},
			getPropertyValue(k) {
				return map.get(k) ?? '';
			},
			get cssText() {
				return Array.from(map.entries())
					.map(([k, v]) => `${k}: ${v}`)
					.join('; ');
			},
			set cssText(val) {
				map.clear();
				for (const part of String(val ?? '').split(';')) {
					const idx = part.indexOf(':');
					if (idx <= 0) continue;
					const k = part.slice(0, idx).trim();
					const v = part.slice(idx + 1).trim();
					if (k) map.set(k, v);
				}
			},
		};
	};

	const makeElement = (tag) => {
		const attrs = new Map();
		const children = [];
		const style = makeStyle();
		const tagLower = String(tag).toLowerCase();
		let transferred = false;
		let offscreenRef = null;
		let backingW = 300;
		let backingH = 150;

		const el = {
			nodeType: 1,
			tagName: tagLower.toUpperCase(),
			localName: tagLower,
			parentNode: null,
			childNodes: children,
			children,
			style,
			className: '',
			textContent: '',
			scrollTop: 0,
			scrollLeft: 0,
			get width() {
				return backingW;
			},
			set width(v) {
				if (transferred) {
					throw new DOMException(
						'Cannot resize canvas after transferControlToOffscreen',
						'InvalidStateError',
					);
				}
				backingW = Number(v) | 0;
			},
			get height() {
				return backingH;
			},
			set height(v) {
				if (transferred) {
					throw new DOMException(
						'Cannot resize canvas after transferControlToOffscreen',
						'InvalidStateError',
					);
				}
				backingH = Number(v) | 0;
			},
			setAttribute(k, v) {
				const lk = String(k).toLowerCase();
				if (transferred && (lk === 'width' || lk === 'height')) {
					throw new DOMException(
						'Cannot set width/height attribute after transferControlToOffscreen',
						'InvalidStateError',
					);
				}
				attrs.set(lk, String(v));
				if (lk === 'class') el.className = String(v);
				if (lk === 'style') style.cssText = String(v);
			},
			getAttribute(k) {
				const lk = String(k).toLowerCase();
				return attrs.has(lk) ? attrs.get(lk) : null;
			},
			removeAttribute(k) {
				attrs.delete(String(k).toLowerCase());
			},
			appendChild(child) {
				if (child && child.nodeType === 11 && Array.isArray(child.childNodes)) {
					const items = child.childNodes.splice(0, child.childNodes.length);
					for (const item of items) el.appendChild(item);
					return child;
				}
				if (child.parentNode && child.parentNode !== el) {
					child.parentNode.removeChild(child);
				}
				child.parentNode = el;
				children.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (child && child.nodeType === 11 && Array.isArray(child.childNodes)) {
					const items = child.childNodes.splice(0, child.childNodes.length);
					for (const item of items) el.insertBefore(item, ref);
					return child;
				}
				if (child.parentNode && child.parentNode !== el) {
					child.parentNode.removeChild(child);
				}
				child.parentNode = el;
				const idx = ref ? children.indexOf(ref) : -1;
				if (idx >= 0) children.splice(idx, 0, child);
				else children.push(child);
				return child;
			},
			removeChild(child) {
				const idx = children.indexOf(child);
				if (idx >= 0) children.splice(idx, 1);
				child.parentNode = null;
				return child;
			},
			addEventListener() {},
			removeEventListener() {},
			getBoundingClientRect() {
				if (el === rootEl) {
					rootOriginReads++;
				}
				return {
					x: 0,
					y: 0,
					left: 0,
					top: 0,
					right: vpW,
					bottom: vpH,
					width: vpW,
					height: vpH,
				};
			},
		};

		if (tagLower === 'canvas') {
			el.transferControlToOffscreen = () => {
				if (transferred) {
					throw new DOMException('Already transferred', 'InvalidStateError');
				}
				transferred = true;
				offscreenRef = {
					width: backingW,
					height: backingH,
					getContext() {
						return { canvas: offscreenRef };
					},
				};
				return offscreenRef;
			};
			el.__getOffscreen = () => offscreenRef;
		}
		return el;
	};

	const rootEl = makeElement('div');
	Object.defineProperty(rootEl, 'clientWidth', { get: () => vpW });
	Object.defineProperty(rootEl, 'clientHeight', { get: () => vpH });

	const shadowRoot = {
		children: [],
		childNodes: [],
		adoptedStyleSheets: [],
		appendChild(child) {
			child.parentNode = shadowRoot;
			shadowRoot.children.push(child);
			shadowRoot.childNodes.push(child);
			return child;
		},
		removeChild(child) {
			const i = shadowRoot.children.indexOf(child);
			if (i >= 0) shadowRoot.children.splice(i, 1);
			const j = shadowRoot.childNodes.indexOf(child);
			if (j >= 0) shadowRoot.childNodes.splice(j, 1);
			child.parentNode = null;
			return child;
		},
		addEventListener(type, fn) {
			let list = hostListeners.get(type);
			if (!list) {
				list = [];
				hostListeners.set(type, list);
			}
			list.push(fn);
		},
		removeEventListener(type, fn) {
			const list = hostListeners.get(type);
			if (!list) return;
			const idx = list.indexOf(fn);
			if (idx >= 0) list.splice(idx, 1);
		},
	};

	const hostEl = {
		style: makeStyle(),
		attachShadow() {
			return shadowRoot;
		},
		getBoundingClientRect() {
			return {
				x: 0,
				y: 0,
				left: 0,
				top: 0,
				right: vpW,
				bottom: vpH,
				width: vpW,
				height: vpH,
			};
		},
		get clientWidth() {
			return vpW;
		},
		get clientHeight() {
			return vpH;
		},
		addEventListener() {},
		removeEventListener() {},
	};

	let createCount = 0;
	const hostDoc = {
		createElement(tag) {
			createCount++;
			// First div created by ViewportHost is its rootEl container.
			if (createCount === 1 && String(tag).toLowerCase() === 'div') {
				return rootEl;
			}
			return makeElement(tag);
		},
		createTextNode(text) {
			return { nodeType: 3, textContent: String(text), parentNode: null };
		},
		createComment(text) {
			return { nodeType: 8, textContent: String(text), parentNode: null };
		},
		createDocumentFragment() {
			const kids = [];
			return {
				nodeType: 11,
				childNodes: kids,
				appendChild(c) {
					kids.push(c);
					return c;
				},
			};
		},
		addEventListener() {},
		removeEventListener() {},
	};

	return {
		hostEl,
		hostDoc,
		shadowRoot,
		rootEl,
		hostListeners,
		getRootOriginReads: () => rootOriginReads,
		resetRootOriginReads: () => {
			rootOriginReads = 0;
		},
		setSize(w, h) {
			vpW = w;
			vpH = h;
		},
	};
}

describe('Automatic <canvas> resize & OffscreenCanvas sync in Worker mode', () => {
	it('re-measures <canvas> and ancestor containers BEFORE VIEWPORT_RESIZE and fires ResizeObserver + window.resize with updated rects', async () => {
		const env = createResizableCanvasHostEnv(1280, 720);
		const frame = new ShadowFrame(env.hostEl, {
			inProcess: true,
			hostDocument: env.hostDoc,
			viewportOptions: {
				scheduleFrame: (cb) => setTimeout(cb, 0),
				cancelFrame: (id) => clearTimeout(id),
			},
		});

		try {
			await frame.loadHTML(
				`<!doctype html>
				<html>
				<head>
					<style>
						html, body, #game-overlay, #game-canvas {
							margin: 0;
							width: 100%;
							height: 100%;
						}
					</style>
				</head>
				<body>
					<div id="game-overlay">
						<canvas id="game-canvas" width="1280" height="720"></canvas>
					</div>
					<script>
						window.__resizeLog = [];
						window.__roLog = [];
						const c = document.getElementById('game-canvas');
						const ro = new ResizeObserver((entries) => {
							for (const e of entries) {
								window.__roLog.push({
									w: Math.round(e.contentRect.width),
									h: Math.round(e.contentRect.height),
								});
							}
						});
						ro.observe(c);
						window.addEventListener('resize', () => {
							const rect = c.getBoundingClientRect();
							window.__resizeLog.push({
								innerW: window.innerWidth,
								innerH: window.innerHeight,
								rectW: Math.round(rect.width),
								rectH: Math.round(rect.height),
								clientW: c.clientWidth,
								clientH: c.clientHeight,
								offsetW: c.offsetWidth,
								offsetH: c.offsetHeight,
							});
							c.width = Math.round(rect.width);
							c.height = Math.round(rect.height);
						});
					</script>
				</body>
				</html>`,
				'https://krunk.example/',
			);
			await flushMicrotasks(12);
			frame.viewport.flush();
			await flushMicrotasks(12);

			// Resize host viewport from 1280x720 to 1920x1080.
			env.setSize(1920, 1080);
			frame.notifyViewportResize();
			await flushMicrotasks(16);

			const resizeLog = JSON.parse(
				await frame.eval('JSON.stringify(window.__resizeLog)'),
			);
			assert.equal(resizeLog.length, 1, 'window.resize should fire once');
			assert.deepEqual(resizeLog[0], {
				innerW: 1920,
				innerH: 1080,
				rectW: 1920,
				rectH: 1080,
				clientW: 1920,
				clientH: 1080,
				offsetW: 1920,
				offsetH: 1080,
			});

			// ResizeObserver should have fired promptly via handleLayoutSync without
			// waiting for the 120ms polling interval.
			const roLog = JSON.parse(
				await frame.eval('JSON.stringify(window.__roLog)'),
			);
			const lastRo = roLog[roLog.length - 1];
			assert.deepEqual(lastRo, { w: 1920, h: 1080 });
		} finally {
			frame.dispose();
		}
	});

	it('emits LAYOUT_SYNC before VIEWPORT_RESIZE on ViewportHost.setViewportSize and syncs transferred OffscreenCanvas dimensions without InvalidStateError', () => {
		const env = createResizableCanvasHostEnv(800, 600);
		const events = [];
		const transferred = new Map();

		const host = new ViewportHost(env.hostEl, {
			instanceId: 'canvas-resize-test',
			hostDocument: env.hostDoc,
			scheduleFrame: (cb) => setTimeout(cb, 0),
			cancelFrame: (id) => clearTimeout(id),
			onCanvasTransfer: (nodeId, offscreen) => {
				transferred.set(nodeId, offscreen);
			},
			onLayoutSync: (entries) => {
				events.push({ kind: 'layout', entries });
			},
			onViewportResize: (w, h) => {
				events.push({ kind: 'resize', w, h });
			},
		});

		try {
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'html' },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'body' },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 3, tagName: 'div' },
				{ op: MUTATION_OP.CREATE_EL, nodeId: 4, tagName: 'canvas' },
				{ op: MUTATION_OP.SET_ATTR, nodeId: 4, name: 'width', value: '800' },
				{ op: MUTATION_OP.SET_ATTR, nodeId: 4, name: 'height', value: '600' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
				{ op: MUTATION_OP.APPEND, parentId: 1, childId: 2 },
				{ op: MUTATION_OP.APPEND, parentId: 2, childId: 3 },
				{ op: MUTATION_OP.APPEND, parentId: 3, childId: 4 },
			]);
			host.flush();
			assert.ok(
				transferred.has(4),
				'host canvas should transfer to OffscreenCanvas',
			);

			events.length = 0;
			env.setSize(1440, 900);
			host.setViewportSize(1440, 900);

			assert.equal(events.length, 2);
			assert.equal(events[0].kind, 'layout');
			assert.equal(events[1].kind, 'resize');
			const canvasEntry = events[0].entries.find((e) => e.nodeId === 4);
			const containerEntry = events[0].entries.find((e) => e.nodeId === 3);
			assert.ok(canvasEntry, 'canvas must be re-measured on viewport resize');
			assert.equal(canvasEntry.width, 1440);
			assert.equal(canvasEntry.height, 900);
			assert.ok(
				containerEntry,
				'canvas parent container must be re-measured on viewport resize',
			);
			assert.equal(containerEntry.width, 1440);
			assert.equal(containerEntry.height, 900);
		} finally {
			host.dispose();
		}
	});

	it('syncs transferred OffscreenCanvas dimensions on CANVAS_TRANSFER, canvas.width/height, setAttribute, and inline 100% style', () => {
		const doc = new VirtualDocument();
		const styleEngine = new ScopedStyleEngine();
		const geometryCache = new LayoutGeometryCache();
		const target = {};
		let transferCb = null;
		const transferredMap = new Map();

		const bridge = installWorkerDomGlobals(target, {
			doc,
			styleEngine,
			geometryCache,
			innerWidth: 1280,
			innerHeight: 720,
			mediaBridge: {
				sendMediaCommand() {},
				onMediaEvent() {
					return () => {};
				},
				onCanvasTransfer(cb) {
					transferCb = cb;
					return () => {
						transferCb = null;
					};
				},
				getTransferredCanvas(nodeId) {
					return transferredMap.get(nodeId) ?? null;
				},
			},
		});

		try {
			const html = doc.createElement('html');
			const body = doc.createElement('body');
			doc.appendChild(html);
			html.appendChild(body);
			const canvas = doc.createElement('canvas');
			canvas.setAttribute('width', '1280');
			canvas.setAttribute('height', '720');
			canvas.style.position = 'fixed';
			canvas.style.width = '100%';
			canvas.style.height = '100%';
			body.appendChild(canvas);

			// Host transfers canvas at default 300x150 before SET_ATTR arrived.
			const offscreen = {
				width: 300,
				height: 150,
				getContext() {
					return { canvas: offscreen };
				},
			};
			transferredMap.set(canvas.nodeId, offscreen);
			transferCb(canvas.nodeId, offscreen);

			// CANVAS_TRANSFER listener immediately syncs 1280x720 from virtual attributes.
			assert.equal(offscreen.width, 1280);
			assert.equal(offscreen.height, 720);

			// setAttribute('width'/'height') updates transferred OffscreenCanvas too.
			canvas.setAttribute('width', '1600');
			canvas.setAttribute('height', '900');
			assert.equal(offscreen.width, 1600);
			assert.equal(offscreen.height, 900);

			// Property setters update transferred OffscreenCanvas.
			canvas.width = 1920;
			canvas.height = 1080;
			assert.equal(offscreen.width, 1920);
			assert.equal(offscreen.height, 1080);

			// Inline `position: fixed; width: 100%; height: 100%` reflects live viewport resize.
			bridge.setViewport(1920, 1080);
			const rect = canvas.getBoundingClientRect();
			assert.equal(rect.width, 1920);
			assert.equal(rect.height, 1080);
		} finally {
			bridge.dispose();
		}
	});
});

describe('High-FPS Worker rAF pacing, deadlock watchdog & coalesced input', () => {
	it('RealmEnvironment uses native Worker rAF when alive, falls back to 60 Hz timer on deadlock, and recovers when native rAF wakes up', async () => {
		const origRaf = globalThis.requestAnimationFrame;
		const origCancelRaf = globalThis.cancelAnimationFrame;

		let nativeMode = 'fast'; // 'fast' | 'deadlock'
		let nextNativeId = 1;
		const nativeQueue = new Map();

		globalThis.requestAnimationFrame = (cb) => {
			const id = nextNativeId++;
			if (nativeMode === 'fast') {
				const t = setTimeout(() => {
					nativeQueue.delete(id);
					cb(performance.now());
				}, 8);
				nativeQueue.set(id, { cb, timer: t });
			} else {
				// Simulate Chromium WorkerAnimationFrameProvider permanent stall.
				nativeQueue.set(id, { cb, timer: null });
			}
			return id;
		};
		globalThis.cancelAnimationFrame = (id) => {
			const entry = nativeQueue.get(id);
			if (entry?.timer) clearTimeout(entry.timer);
			nativeQueue.delete(id);
		};

		const env = new RealmEnvironment({ url: 'https://krunk.example/' });
		try {
			// 1. Native Worker rAF alive: batched callbacks share one timestamp at ~120 Hz.
			const batchTs = [];
			await new Promise((resolve) => {
				env.requestAnimationFrame((ts) => batchTs.push(ts));
				env.requestAnimationFrame((ts) => {
					batchTs.push(ts);
					resolve();
				});
			});
			assert.equal(batchTs.length, 2);
			assert.equal(
				batchTs[0],
				batchTs[1],
				'callbacks in the same frame must share the same timestamp',
			);

			// 2. Native Worker rAF deadlocks (YouTube desktop_polymer.js scenario):
			// watchdog fires (~50ms) and subsequent frames run via deadline-paced 60 Hz timer.
			nativeMode = 'deadlock';
			const t0 = performance.now();
			let fallbackCount = 0;
			await new Promise((resolve) => {
				const step = () => {
					fallbackCount++;
					if (fallbackCount >= 4) {
						resolve();
					} else {
						env.requestAnimationFrame(step);
					}
				};
				env.requestAnimationFrame(step);
			});
			const elapsed = performance.now() - t0;
			assert.equal(fallbackCount, 4);
			assert.ok(
				elapsed < 220,
				`4 frames (1 watchdog + 3 paced 60Hz frames) should complete promptly, took ${elapsed.toFixed(1)}ms`,
			);

			// 3. Native Worker rAF recovers via passive probe.
			nativeMode = 'fast';
			for (const [id, entry] of Array.from(nativeQueue.entries())) {
				if (!entry.timer) {
					nativeQueue.delete(id);
					entry.cb(performance.now());
				}
			}
			const recovered = await new Promise((resolve) => {
				env.requestAnimationFrame((ts) => resolve(ts));
			});
			assert.ok(typeof recovered === 'number' && recovered > 0);
		} finally {
			env.dispose();
			globalThis.requestAnimationFrame = origRaf;
			globalThis.cancelAnimationFrame = origCancelRaf;
		}
	});

	it('deadline-paced 60 Hz timer compensates for frame render time instead of adding fixed 16ms sleep after work', async () => {
		const origRaf = globalThis.requestAnimationFrame;
		const origCancelRaf = globalThis.cancelAnimationFrame;
		globalThis.requestAnimationFrame = undefined;
		globalThis.cancelAnimationFrame = undefined;

		const env = new RealmEnvironment({ url: 'https://krunk.example/' });
		try {
			const timestamps = [];
			await new Promise((resolve) => {
				const loop = (ts) => {
					timestamps.push(ts);
					// Burn ~8ms synchronously per frame (simulating WebGL draw loop).
					const busyEnd = performance.now() + 8;
					while (performance.now() < busyEnd) {
						// spin
					}
					if (timestamps.length >= 6) {
						resolve();
					} else {
						env.requestAnimationFrame(loop);
					}
				};
				env.requestAnimationFrame(loop);
			});
			// 5 intervals after frame 0: with old setTimeout(..., 16) after 8ms work,
			// each frame took >= 24ms (5 * 24 = 120ms+). With deadline pacing, each
			// frame stays near ~16.7ms (~83ms total).
			const totalSpan = timestamps[timestamps.length - 1] - timestamps[0];
			const avgFrameMs = totalSpan / (timestamps.length - 1);
			assert.ok(
				avgFrameMs < 22,
				`deadline-paced 60 Hz loop with 8ms work should average <22ms/frame (got ${avgFrameMs.toFixed(2)}ms)`,
			);
		} finally {
			env.dispose();
			globalThis.requestAnimationFrame = origRaf;
			globalThis.cancelAnimationFrame = origCancelRaf;
		}
	});

	it('ViewportHost caches rootOrigin across coalesced mousemove events within a frame', () => {
		const env = createResizableCanvasHostEnv(1280, 720);
		const forwarded = [];
		let pendingMoveCb = null;

		const host = new ViewportHost(env.hostEl, {
			instanceId: 'canvas-resize-test',
			hostDocument: env.hostDoc,
			scheduleFrame: (cb) => {
				pendingMoveCb = cb;
				return 1;
			},
			cancelFrame: () => {
				pendingMoveCb = null;
			},
			onEvent: (ev) => forwarded.push(ev),
		});

		try {
			host.enqueue([
				{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'canvas' },
				{ op: MUTATION_OP.APPEND, parentId: 0, childId: 1 },
			]);
			host.flush();
			env.resetRootOriginReads();

			const shadowMoveListeners = env.hostListeners.get('mousemove') ?? [];
			assert.ok(shadowMoveListeners.length > 0);
			const canvasNode = host.getNode(1);

			for (let i = 0; i < 50; i++) {
				for (const fn of shadowMoveListeners) {
					fn({
						type: 'mousemove',
						target: canvasNode,
						clientX: 100 + i,
						clientY: 200 + i,
						movementX: 2,
						movementY: -1,
						bubbles: true,
						cancelable: true,
					});
				}
			}

			assert.ok(
				env.getRootOriginReads() <= 1,
				`50 rapid mousemove events must read rootEl.getBoundingClientRect() at most once (got ${env.getRootOriginReads()})`,
			);
			assert.ok(pendingMoveCb, 'coalesced move flush should be scheduled');
			pendingMoveCb();

			const moveEvents = forwarded.filter((e) => e.type === 'mousemove');
			assert.equal(moveEvents.length, 1);
			assert.equal(moveEvents[0].movementX, 100);
			assert.equal(moveEvents[0].movementY, -50);
		} finally {
			host.dispose();
		}
	});
});
