import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let mod;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-w33-games-canvas-webgl-'));
	const outFile = join(tempDir, 'bundle.mjs');
	const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
	await esbuild.build({
		stdin: {
			contents: `
				export { ViewportHost } from './src/vdom/ViewportHost.ts';
				export { MUTATION_OP } from './src/vdom/MutationRing.ts';
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { installWorkerDomGlobals } from './src/vdom/WorkerDomBridge.ts';
				export { installWorkerGraphicsMediaApis } from './src/vdom/WorkerGraphicsMediaApis.ts';
			`,
			resolveDir: repoRoot,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		outfile: outFile,
		logLevel: 'silent',
	});
	mod = await import(pathToFileURL(outFile).href);
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

function flushMicrotasks(turns = 8) {
	let p = Promise.resolve();
	for (let i = 0; i < turns; i++) {
		p = p.then(() => undefined);
	}
	return p;
}

function createMockHostEnv() {
	const makeStyle = () => {
		const map = new Map();
		return {
			setProperty(k, v) {
				map.set(String(k).toLowerCase(), String(v));
			},
			removeProperty(k) {
				map.delete(String(k).toLowerCase());
			},
			getPropertyValue(k) {
				return map.get(String(k).toLowerCase()) ?? '';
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
					const k = part.slice(0, idx).trim().toLowerCase();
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
		const el = {
			nodeType: 1,
			tagName: String(tag).toUpperCase(),
			className: '',
			textContent: '',
			parentNode: null,
			children,
			childNodes: children,
			style,
			get attributes() {
				return Array.from(attrs.entries()).map(([name, value]) => ({
					name,
					value,
				}));
			},
			setAttribute(name, value) {
				const k = String(name);
				const v = String(value);
				attrs.set(k, v);
				if (k.toLowerCase() === 'style') {
					style.cssText = v;
				}
			},
			removeAttribute(name) {
				const k = String(name);
				attrs.delete(k);
				if (k.toLowerCase() === 'style') {
					style.cssText = '';
				}
			},
			getAttribute(name) {
				const k = String(name);
				if (k.toLowerCase() === 'style') {
					const css = style.cssText;
					return css || attrs.get(k) || null;
				}
				return attrs.has(k) ? attrs.get(k) : null;
			},
			hasAttribute(name) {
				return attrs.has(String(name));
			},
			appendChild(child) {
				if (child.parentNode) child.parentNode.removeChild(child);
				child.parentNode = el;
				children.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (child.parentNode) child.parentNode.removeChild(child);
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
			attachShadow() {
				const srChildren = [];
				return {
					mode: 'closed',
					adoptedStyleSheets: [],
					get firstChild() {
						return srChildren[0] ?? null;
					},
					appendChild(child) {
						child.parentNode = this;
						srChildren.push(child);
						return child;
					},
					removeChild(child) {
						const idx = srChildren.indexOf(child);
						if (idx >= 0) srChildren.splice(idx, 1);
						child.parentNode = null;
						return child;
					},
					addEventListener() {},
					removeEventListener() {},
				};
			},
			getBoundingClientRect() {
				return { x: 0, y: 0, width: 1280, height: 800 };
			},
		};
		return el;
	};

	const hostDoc = {
		createElement: (tag) => makeElement(tag),
		createTextNode: (data) => ({
			nodeType: 3,
			textContent: String(data),
			parentNode: null,
			appendChild() {
				return this;
			},
			insertBefore() {
				return this;
			},
			removeChild() {
				return this;
			},
		}),
	};

	const hostEl = makeElement('div');
	hostEl.ownerDocument = hostDoc;
	return { hostDoc, hostEl };
}

function createFakeNativeOffscreenCtor() {
	const instances = [];
	class FakeNativeOffscreenCanvas {
		constructor(w, h) {
			this.width = w;
			this.height = h;
			this.ctxType = null;
			this.ctx = null;
			this.transfers = 0;
			this.draws = 0;
			instances.push(this);
		}
		getContext(type) {
			if (this.ctxType && this.ctxType !== type) return null;
			this.ctxType = type;
			if (!this.ctx) {
				this.ctx = {
					canvas: this,
					clear: () => {
						this.draws++;
					},
					drawArrays: () => {
						this.draws++;
					},
					drawElements: () => {
						this.draws++;
					},
					fillRect: () => {
						this.draws++;
					},
				};
			}
			return this.ctx;
		}
		transferToImageBitmap() {
			this.transfers++;
			return {
				width: this.width,
				height: this.height,
				closed: false,
				close() {
					this.closed = true;
				},
			};
		}
	}
	return { FakeNativeOffscreenCanvas, instances };
}

describe('Wave 33 games Canvas/WebGL fixes', () => {
	test('ViewportHost.mountChildViewport does not inject inline display:block over CSS-hidden iframes (smashkarts #xsolla-iframe)', () => {
		const { ViewportHost, MUTATION_OP } = mod;
		const { hostDoc, hostEl } = createMockHostEnv();
		const vp = new ViewportHost(hostEl, {
			instanceId: 'w33-sk-test',
			hostDocument: hostDoc,
			scheduleFrame: () => 1,
			cancelFrame: () => {},
		});

		vp.enqueue([
			{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'html' },
			{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'body' },
			{ op: MUTATION_OP.APPEND_CHILD, parentId: 1, childId: 2 },
			{ op: MUTATION_OP.CREATE_EL, nodeId: 10, tagName: 'iframe' },
			{
				op: MUTATION_OP.SET_ATTR,
				nodeId: 10,
				name: 'id',
				value: 'xsolla-iframe',
			},
			{ op: MUTATION_OP.APPEND_CHILD, parentId: 2, childId: 10 },
		]);
		vp.flush();

		const childVp = vp.mountChildViewport(10, {
			instanceId: 'w33-sk-child-10',
		});
		assert.ok(childVp, 'child viewport should mount');

		const mountedNode = vp.getNode(10);
		assert.equal(mountedNode.getAttribute('id'), 'xsolla-iframe');
		assert.equal(
			mountedNode.style.getPropertyValue('display'),
			'',
			'mounted child viewport must not force inline display:block when source iframe had no inline display',
		);

		// Subsequent inline style mutations without display must not re-inject display:block.
		vp.enqueue([
			{
				op: MUTATION_OP.SET_ATTR,
				nodeId: 10,
				name: 'style',
				value: 'z-index: 30;',
			},
		]);
		vp.flush();
		assert.equal(mountedNode.style.getPropertyValue('display'), '');
		assert.equal(mountedNode.style.getPropertyValue('z-index'), '30');

		// Removing style attribute must also not inject display:block.
		vp.enqueue([{ op: MUTATION_OP.REMOVE_ATTR, nodeId: 10, name: 'style' }]);
		vp.flush();
		assert.equal(mountedNode.style.getPropertyValue('display'), '');

		// Explicit inline display on an iframe is still preserved.
		vp.enqueue([
			{ op: MUTATION_OP.CREATE_EL, nodeId: 11, tagName: 'iframe' },
			{
				op: MUTATION_OP.SET_ATTR,
				nodeId: 11,
				name: 'style',
				value: 'display: flex; width: 400px;',
			},
			{ op: MUTATION_OP.APPEND_CHILD, parentId: 2, childId: 11 },
		]);
		vp.flush();
		const childVp2 = vp.mountChildViewport(11, {
			instanceId: 'w33-sk-child-11',
		});
		assert.ok(childVp2);
		assert.equal(vp.getNode(11).style.getPropertyValue('display'), 'flex');

		vp.dispose();
	});

	test('transferControlToOffscreen tags [object OffscreenCanvas], matches instanceof, and blocks canvas resize', () => {
		const { VirtualDocument, installWorkerDomGlobals } = mod;
		const { FakeNativeOffscreenCanvas, instances } =
			createFakeNativeOffscreenCtor();
		const prevOffscreen = globalThis.OffscreenCanvas;
		globalThis.OffscreenCanvas = FakeNativeOffscreenCanvas;
		try {
			const doc = new VirtualDocument({ url: 'https://shellshock.io/' });
			const target = { document: doc };
			const hostOffscreen = new FakeNativeOffscreenCanvas(300, 150);
			const bridge = {
				sendMediaCommand() {},
				onMediaEvent: () => () => {},
				getTransferredCanvas: (nodeId) =>
					nodeId === canvas.nodeId ? hostOffscreen : null,
			};
			const domHandle = installWorkerDomGlobals(target, {
				doc,
				url: 'https://shellshock.io/',
				mediaBridge: bridge,
			});

			const canvas = doc.createElement('canvas');
			canvas.width = 1269;
			canvas.height = 703;
			const allocsBefore = instances.length;

			const offscreen = canvas.transferControlToOffscreen();
			assert.equal(
				instances.length,
				allocsBefore,
				'adopting an already-transferred OffscreenCanvas must not allocate a throwaway native OffscreenCanvas',
			);
			assert.equal(
				Object.prototype.toString.call(offscreen),
				'[object OffscreenCanvas]',
				'WorkerOffscreenCanvas must carry [object OffscreenCanvas] tag for VirtualWorker external-handle cloning',
			);
			assert.equal(
				offscreen instanceof target.OffscreenCanvas,
				true,
				'transferred canvas must satisfy instanceof window.OffscreenCanvas',
			);
			assert.equal(offscreen.width, 1269);
			assert.equal(offscreen.height, 703);
			assert.equal(hostOffscreen.width, 1269);
			assert.equal(hostOffscreen.height, 703);

			// Per HTML spec, resizing the HTMLCanvasElement after transfer throws InvalidStateError.
			assert.throws(
				() => {
					canvas.width = 500;
				},
				{ name: 'InvalidStateError' },
			);
			assert.throws(
				() => {
					canvas.height = 400;
				},
				{ name: 'InvalidStateError' },
			);
			assert.equal(hostOffscreen.width, 1269);
			assert.equal(hostOffscreen.height, 703);

			domHandle?.dispose?.();
		} finally {
			globalThis.OffscreenCanvas = prevOffscreen;
		}
	});

	test('transferControlToOffscreen before CANVAS_TRANSFER late-binds when host transfer arrives before getContext', () => {
		const { VirtualDocument, installWorkerDomGlobals } = mod;
		const { FakeNativeOffscreenCanvas } = createFakeNativeOffscreenCtor();
		const prevOffscreen = globalThis.OffscreenCanvas;
		globalThis.OffscreenCanvas = FakeNativeOffscreenCanvas;
		try {
			const doc = new VirtualDocument({ url: 'https://shellshock.io/' });
			const target = { document: doc };
			let transferCb = null;
			const transferredMap = new Map();
			const bridge = {
				sendMediaCommand() {},
				onMediaEvent: () => () => {},
				onCanvasTransfer: (cb) => {
					transferCb = cb;
					return () => {
						transferCb = null;
					};
				},
				getTransferredCanvas: (id) => transferredMap.get(id) ?? null,
			};
			const domHandle = installWorkerDomGlobals(target, {
				doc,
				url: 'https://shellshock.io/',
				mediaBridge: bridge,
			});

			const html = doc.createElement('html');
			const body = doc.createElement('body');
			html.appendChild(body);
			doc.appendChild(html);
			const canvas = doc.createElement('canvas');
			body.appendChild(canvas);
			// Synchronous transferControlToOffscreen before ViewportHost sends CANVAS_TRANSFER
			const offscreen = canvas.transferControlToOffscreen();
			offscreen.width = 1269;
			offscreen.height = 703;

			// Now host delivers CANVAS_TRANSFER
			const hostOffscreen = new FakeNativeOffscreenCanvas(300, 150);
			transferredMap.set(canvas.nodeId, hostOffscreen);
			transferCb?.(canvas.nodeId, hostOffscreen);

			assert.equal(hostOffscreen.width, 1269);
			assert.equal(hostOffscreen.height, 703);

			const gl = offscreen.getContext('webgl2');
			assert.ok(gl, 'webgl2 context should be created');
			assert.equal(
				offscreen.getNativeOffscreen(),
				hostOffscreen,
				'offscreen should late-bind to the host-transferred OffscreenCanvas',
			);
			assert.equal(hostOffscreen.ctxType, 'webgl2');

			domHandle?.dispose?.();
		} finally {
			globalThis.OffscreenCanvas = prevOffscreen;
		}
	});

	test('transferControlToOffscreen before CANVAS_TRANSFER presents bitmaps when getContext runs before host transfer', async () => {
		const { VirtualDocument, installWorkerDomGlobals } = mod;
		const { FakeNativeOffscreenCanvas } = createFakeNativeOffscreenCtor();
		const prevOffscreen = globalThis.OffscreenCanvas;
		globalThis.OffscreenCanvas = FakeNativeOffscreenCanvas;
		try {
			const doc = new VirtualDocument({ url: 'https://shellshock.io/' });
			const target = { document: doc };
			const presented = [];
			const bridge = {
				sendMediaCommand() {},
				onMediaEvent: () => () => {},
				onCanvasTransfer: () => () => {},
				getTransferredCanvas: () => null,
				presentBitmap: (nodeId, bitmap) => {
					presented.push({
						nodeId,
						width: bitmap.width,
						height: bitmap.height,
					});
				},
			};
			const domHandle = installWorkerDomGlobals(target, {
				doc,
				url: 'https://shellshock.io/',
				mediaBridge: bridge,
			});

			const html = doc.createElement('html');
			const body = doc.createElement('body');
			html.appendChild(body);
			doc.appendChild(html);
			const canvas = doc.createElement('canvas');
			body.appendChild(canvas);
			const offscreen = canvas.transferControlToOffscreen();
			offscreen.width = 1269;
			offscreen.height = 703;

			const gl = offscreen.getContext('webgl2');
			assert.ok(gl);
			gl.clear();
			gl.drawArrays();
			await flushMicrotasks();

			assert.equal(
				presented.length,
				1,
				'WebGL2 draw calls on pre-transfer WorkerOffscreenCanvas must flush presentBitmap to host',
			);
			assert.equal(presented[0].nodeId, canvas.nodeId);
			assert.equal(presented[0].width, 1269);
			assert.equal(presented[0].height, 703);

			domHandle?.dispose?.();
		} finally {
			globalThis.OffscreenCanvas = prevOffscreen;
		}
	});
});
