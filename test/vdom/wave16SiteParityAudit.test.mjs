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
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-wave16-site-parity-'));
	const outFile = join(tempDir, 'bundle.mjs');
	const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
	await esbuild.build({
		stdin: {
			contents: `
				export { installWorkerBrowserParityApis } from './src/vdom/WorkerBrowserParityApis.ts';
				export {
					installWorkerPlatformApis,
					VirtualMessageChannel,
				} from './src/vdom/WorkerPlatformApis.ts';
				export {
					parseCssColor,
					VirtualCanvasGradient,
					VirtualDOMMatrix,
					VirtualImageBitmap,
					VirtualOffscreenCanvas,
					VirtualPath2D,
				} from './src/vdom/mdnCanvasGraphics.ts';
				export {
					GL_CONSTANTS,
					GL2_CONSTANTS,
					VirtualSVGAngle,
					VirtualSVGPathElement,
					VirtualWebGL2RenderingContext,
				} from './src/vdom/mdnWebGlSvg.ts';
				export {
					collectFormEntries,
					createHtmlElementForTag,
					setDocumentDialogModalHook,
					VirtualHTMLMediaElement,
				} from './src/vdom/mdnHtmlElements.ts';
				export {
					installWorkerGraphicsMediaApis,
					reemitMediaHostState,
					VirtualBatteryManager,
					VirtualEventSource,
					VirtualMediaDevices,
					VirtualMediaSource,
					VirtualNetworkInformation,
					VirtualSourceBuffer,
					VirtualVisualViewport,
				} from './src/vdom/WorkerGraphicsMediaApis.ts';
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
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

describe('WorkerBrowserParityApis parity fixes', () => {
	test('ARIA attributes, role, HTMLScriptElement.text, Event.returnValue, and proxyVal recursion guard', () => {
		class MockNode {}
		class MockElement extends MockNode {
			constructor() {
				super();
				this._attrs = new Map();
			}
			getAttribute(name) {
				return this._attrs.get(name) ?? null;
			}
			setAttribute(name, value) {
				this._attrs.set(name, String(value));
			}
			removeAttribute(name) {
				this._attrs.delete(name);
			}
		}
		class MockHTMLElement extends MockElement {}
		class MockHTMLScriptElement extends MockHTMLElement {
			constructor() {
				super();
				this.textContent = '';
			}
		}
		class MockDocument extends MockNode {}
		class MockEvent {
			constructor(type, init = {}) {
				this.type = type;
				this.cancelable = Boolean(init.cancelable);
				this.defaultPrevented = false;
			}
			preventDefault() {
				if (this.cancelable) this.defaultPrevented = true;
			}
		}

		const doc = new MockDocument();
		const docProxy = new Proxy(doc, {
			has(target, prop) {
				return prop in target;
			},
			get(target, prop, receiver) {
				return Reflect.get(target, prop, receiver);
			},
		});
		const target = {
			Node: MockNode,
			Element: MockElement,
			HTMLElement: MockHTMLElement,
			HTMLScriptElement: MockHTMLScriptElement,
			Document: MockDocument,
			Event: MockEvent,
			console,
		};

		mod.installWorkerBrowserParityApis({
			target,
			currentUrl: () => 'https://example.test/',
			documentProxy: docProxy,
			documentProto: MockDocument.prototype,
			nodeProto: MockNode.prototype,
			elementProto: MockElement.prototype,
			htmlElementProto: MockHTMLElement.prototype,
		});

		const el = new MockElement();
		el.ariaExpanded = 'true';
		assert.equal(el.getAttribute('aria-expanded'), 'true');
		assert.equal(el.ariaExpanded, 'true');
		el.ariaExpanded = null;
		assert.equal(el.getAttribute('aria-expanded'), null);
		assert.equal(el.ariaExpanded, null);

		el.role = 'button';
		assert.equal(el.getAttribute('role'), 'button');
		assert.equal(el.role, 'button');
		el.role = undefined;
		assert.equal(el.getAttribute('role'), null);

		assert.equal(MockElement.prototype.ariaExpanded, undefined);
		assert.throws(() => {
			MockElement.prototype.ariaExpanded = 'true';
		}, TypeError);

		const script = new MockHTMLScriptElement();
		script.text = 'window.__ok = 1;';
		assert.equal(script.textContent, 'window.__ok = 1;');
		assert.equal(script.text, 'window.__ok = 1;');

		const ev = new MockEvent('click', { cancelable: true });
		assert.equal(ev.returnValue, true);
		ev.returnValue = true;
		assert.equal(ev.defaultPrevented, false);
		ev.returnValue = false;
		assert.equal(ev.defaultPrevented, true);
		assert.equal(ev.returnValue, false);

		// Re-entrancy guard prevents infinite recursion when docProxy forwards to docProto.
		assert.equal(doc.URL, 'https://example.test/');
		assert.deepEqual(doc.styleSheets, []);
	});
});

describe('WorkerPlatformApis NativeNestedWorkerWrapper bridge port cleanup', () => {
	test('terminate closes bridged native MessagePorts and detaches virtual port listeners', () => {
		const savedWorker = globalThis.Worker;
		const savedWorkerGlobalScope = globalThis.WorkerGlobalScope;
		const savedURL = globalThis.URL;

		const createdPorts = [];
		const posted = [];
		const workers = [];

		class MockWorkerGlobalScope {}
		class MockNativeWorker {
			constructor() {
				this.onmessage = null;
				this.onmessageerror = null;
				this.onerror = null;
				this.terminated = false;
				workers.push(this);
			}
			postMessage(data, transfer) {
				posted.push({ data, transfer });
			}
			terminate() {
				this.terminated = true;
			}
		}

		const origSelf = globalThis.self;
		const origMessageChannel = globalThis.MessageChannel;
		class MockMessagePort {
			constructor() {
				this.onmessage = null;
				this.started = false;
				this.closed = false;
				this.posted = [];
				createdPorts.push(this);
			}
			start() {
				this.started = true;
			}
			close() {
				this.closed = true;
			}
			postMessage(msg) {
				this.posted.push(msg);
			}
		}
		class MockMessageChannel {
			constructor() {
				this.port1 = new MockMessagePort();
				this.port2 = new MockMessagePort();
			}
		}

		globalThis.WorkerGlobalScope = MockWorkerGlobalScope;
		globalThis.self = Object.create(MockWorkerGlobalScope.prototype);
		globalThis.Worker = MockNativeWorker;
		globalThis.MessageChannel = MockMessageChannel;
		const origCreate = savedURL.createObjectURL;
		const origRevoke = savedURL.revokeObjectURL;
		savedURL.createObjectURL = () => 'blob:https://example.test/nested-out';
		savedURL.revokeObjectURL = () => {};

		const target = {};
		const blob = new Blob(['// ok'], { type: 'text/javascript' });
		const handle = mod.installWorkerPlatformApis(target, {
			url: 'https://example.test/app.js',
			origin: 'https://example.test',
			resolveBlobUrl: (u) =>
				u === 'blob:https://example.test/w.js' ? blob : undefined,
		});

		try {
			const worker = new target.Worker('blob:https://example.test/w.js');
			const vch = new mod.VirtualMessageChannel();
			worker.postMessage({ port: vch.port2 }, [vch.port2]);

			assert.equal(posted.length, 1);
			assert.equal(createdPorts.length, 2);
			const bridgeLocal = createdPorts[0];
			assert.equal(bridgeLocal.closed, false);

			worker.terminate();
			assert.equal(workers[0].terminated, true);
			assert.equal(bridgeLocal.closed, true);
			assert.equal(bridgeLocal.onmessage, null);

			// Sending after terminate must not forward into the closed native bridge port.
			vch.port1.postMessage('after-terminate');
			assert.equal(bridgeLocal.posted.length, 0);
		} finally {
			handle.dispose();
			globalThis.Worker = savedWorker;
			globalThis.WorkerGlobalScope = savedWorkerGlobalScope;
			globalThis.self = origSelf;
			globalThis.MessageChannel = origMessageChannel;
			savedURL.createObjectURL = origCreate;
			savedURL.revokeObjectURL = origRevoke;
		}
	});
});

describe('mdnCanvasGraphics Path2D SVG and composite blend modes', () => {
	test('VirtualPath2D parses S/s, T/t, A/a, and compact concatenated arc flags', () => {
		const smoothCubic = new mod.VirtualPath2D(
			'M0 0 C10 20 30 20 40 0 S70 -20 80 0',
		);
		const scPts = smoothCubic.getSubpaths()[0].points;
		const scEnd = scPts[scPts.length - 1];
		assert.ok(Math.abs(scEnd.x - 80) < 1e-6);
		assert.ok(Math.abs(scEnd.y - 0) < 1e-6);

		const smoothQuad = new mod.VirtualPath2D('M0 0 Q10 20 20 0 T40 0');
		const sqPts = smoothQuad.getSubpaths()[0].points;
		const sqEnd = sqPts[sqPts.length - 1];
		assert.ok(Math.abs(sqEnd.x - 40) < 1e-6);
		assert.ok(Math.abs(sqEnd.y - 0) < 1e-6);

		// Compact flags "01" immediately followed by "10" must parse as largeArc=0, sweep=1, x=10, y=10.
		const compactArc = new mod.VirtualPath2D('M0 0 A10 10 0 0110 10 L25 10');
		const arcPts = compactArc.getSubpaths()[0].points;
		assert.ok(arcPts.length > 5);
		const end = arcPts[arcPts.length - 1];
		assert.equal(end.x, 25);
		assert.equal(end.y, 10);
		assert.ok(
			arcPts.some(
				(p) => Math.abs(p.x - 10) < 1e-3 && Math.abs(p.y - 10) < 1e-3,
			),
		);
	});

	test('globalCompositeOperation supports all 26 standard blend/composite modes', () => {
		const canvas = new mod.VirtualOffscreenCanvas(4, 4);
		const ctx = canvas.getContext('2d');
		const allOps = [
			'source-over',
			'source-in',
			'source-out',
			'source-atop',
			'destination-over',
			'destination-in',
			'destination-out',
			'destination-atop',
			'lighter',
			'copy',
			'xor',
			'multiply',
			'screen',
			'overlay',
			'darken',
			'lighten',
			'color-dodge',
			'color-burn',
			'hard-light',
			'soft-light',
			'difference',
			'exclusion',
			'hue',
			'saturation',
			'color',
			'luminosity',
		];
		for (const op of allOps) {
			ctx.globalCompositeOperation = op;
			assert.equal(ctx.globalCompositeOperation, op);
		}
		ctx.globalCompositeOperation = 'not-a-valid-op';
		assert.equal(ctx.globalCompositeOperation, 'luminosity');

		// Spot-check difference: |rgb(200, 100, 50) - rgb(50, 150, 50)| = rgb(150, 50, 0).
		ctx.globalCompositeOperation = 'source-over';
		ctx.fillStyle = 'rgb(200, 100, 50)';
		ctx.fillRect(0, 0, 4, 4);
		ctx.globalCompositeOperation = 'difference';
		ctx.fillStyle = 'rgb(50, 150, 50)';
		ctx.fillRect(0, 0, 4, 4);
		const px = ctx.getImageData(0, 0, 1, 1).data;
		assert.deepEqual([px[0], px[1], px[2], px[3]], [150, 50, 0, 255]);

		// Spot-check darken: min(rgb(150, 50, 0), rgb(100, 80, 20)) = rgb(100, 50, 0).
		ctx.globalCompositeOperation = 'darken';
		ctx.fillStyle = 'rgb(100, 80, 20)';
		ctx.fillRect(0, 0, 4, 4);
		const dpx = ctx.getImageData(0, 0, 1, 1).data;
		assert.deepEqual([dpx[0], dpx[1], dpx[2], dpx[3]], [100, 50, 0, 255]);
	});

	test('parseCssColor handles turn/grad/rad hue units and conic gradient wraps negative startAngle', () => {
		const turnCyan = mod.parseCssColor('hsl(0.5turn 100% 50%)');
		assert.deepEqual(turnCyan, { r: 0, g: 255, b: 255, a: 1 });
		const gradCyan = mod.parseCssColor('hsl(200grad 100% 50%)');
		assert.deepEqual(gradCyan, { r: 0, g: 255, b: 255, a: 1 });
		const radCyan = mod.parseCssColor(
			'hsla(3.141592653589793rad, 100%, 50%, 0.5)',
		);
		assert.deepEqual(radCyan, { r: 0, g: 255, b: 255, a: 0.5 });

		const conic = new mod.VirtualCanvasGradient('conic', [
			-100 * Math.PI,
			0,
			0,
		]);
		conic.addColorStop(0, '#ff0000');
		conic.addColorStop(1, '#0000ff');
		const s = conic.sample(1, 0);
		assert.deepEqual(s, { r: 255, g: 0, b: 0, a: 1 });
		const sNeg = conic.sample(0, -1);
		assert.ok(sNeg.r > 0 && sNeg.b > 0);
	});
});

describe('mdnWebGlSvg WebGL2 validation and SVG compact arc flags', () => {
	test('WebGL2 deleteBuffer, bindBufferBase/Range, texStorage/3D, getFragDataLocation, deleteQuery', () => {
		const GL = mod.GL_CONSTANTS;
		const GL2 = mod.GL2_CONSTANTS;
		const gl = new mod.VirtualWebGL2RenderingContext({ width: 8, height: 8 });

		const arrBuf = gl.createBuffer();
		gl.bindBuffer(GL.ARRAY_BUFFER, arrBuf);
		gl.bindBufferBase(GL.ARRAY_BUFFER, 0, arrBuf);
		assert.equal(gl.getError(), GL.INVALID_ENUM);
		assert.equal(gl.getParameter(GL.ARRAY_BUFFER_BINDING), arrBuf);

		const ubo = gl.createBuffer();
		gl.bindBuffer(GL2.UNIFORM_BUFFER, ubo);
		gl.bufferData(GL2.UNIFORM_BUFFER, 64, GL.STATIC_DRAW);
		gl.bindBufferRange(GL2.UNIFORM_BUFFER, 2, ubo, 0, 0);
		assert.equal(gl.getError(), GL.INVALID_VALUE);
		gl.bindBufferRange(GL2.UNIFORM_BUFFER, 2, ubo, 0, 64);
		assert.equal(gl.getIndexedParameter(GL2.UNIFORM_BUFFER_BINDING, 2), ubo);
		gl.deleteBuffer(ubo);
		assert.equal(gl.getParameter(GL2.UNIFORM_BUFFER_BINDING), null);
		assert.equal(gl.getIndexedParameter(GL2.UNIFORM_BUFFER_BINDING, 2), null);

		const tex = gl.createTexture();
		gl.bindTexture(GL.TEXTURE_2D, tex);
		gl.texStorage2D(GL.TEXTURE_2D, 1, GL2.RGBA8, -4, 4);
		assert.equal(gl.getError(), GL.INVALID_VALUE);

		const tex3d = gl.createTexture();
		gl.bindTexture(GL2.TEXTURE_3D, tex3d);
		gl.texStorage3D(GL2.TEXTURE_3D, 1, GL2.RGBA8, 4, 4, 0);
		assert.equal(gl.getError(), GL.INVALID_VALUE);
		gl.texImage3D(
			GL2.TEXTURE_3D,
			0,
			GL2.RGBA8,
			-1,
			2,
			2,
			0,
			GL.RGBA,
			GL.UNSIGNED_BYTE,
			null,
		);
		assert.equal(gl.getError(), GL.INVALID_VALUE);

		const vs = gl.createShader(GL.VERTEX_SHADER);
		gl.shaderSource(vs, 'void main() { gl_Position = vec4(0.0); }');
		gl.compileShader(vs);
		const fs = gl.createShader(GL.FRAGMENT_SHADER);
		gl.shaderSource(fs, 'void main() { gl_FragColor = vec4(1.0); }');
		gl.compileShader(fs);
		const prog = gl.createProgram();
		gl.attachShader(prog, vs);
		gl.attachShader(prog, fs);
		gl.linkProgram(prog);
		assert.equal(gl.getFragDataLocation(prog, 'nonexistent'), -1);

		const q = gl.createQuery();
		gl.beginQuery(GL2.ANY_SAMPLES_PASSED, q);
		assert.equal(gl.getQuery(GL2.ANY_SAMPLES_PASSED, GL2.CURRENT_QUERY), q);
		gl.deleteQuery(q);
		assert.equal(gl.getQuery(GL2.ANY_SAMPLES_PASSED, GL2.CURRENT_QUERY), null);
	});

	test('VirtualSVGPathElement parses compact concatenated arc flags accurately', () => {
		const doc = new mod.VirtualDocument('https://example.test/');
		const path = new mod.VirtualSVGPathElement(doc);
		path.setAttribute('d', 'M0 0 a10 10 0 0120 0 L25 0');
		const endPt = path.getPointAtLength(path.getTotalLength());
		assert.ok(Math.abs(endPt.x - 25) < 1e-2);
		assert.ok(Math.abs(endPt.y - 0) < 1e-2);
		// Semicircle radius 10 has length ~31.42 plus 5-unit line => ~36.42.
		const len = path.getTotalLength();
		assert.ok(len > 33 && len < 40, `unexpected path length ${len}`);
	});
});

describe('mdnHtmlElements form submitter/multiple-file and media load fixes', () => {
	test('button with empty/invalid type acts as submit button and multiple file input emits all files', () => {
		const doc = new mod.VirtualDocument({ url: 'https://example.test/' });
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);
		const form = mod.createHtmlElementForTag(doc, 'form');
		const emptyBtn = mod.createHtmlElementForTag(doc, 'button');
		emptyBtn.setAttribute('type', '');
		emptyBtn.setAttribute('name', 'go');
		emptyBtn.setAttribute('value', 'empty');
		const invalidBtn = mod.createHtmlElementForTag(doc, 'button');
		invalidBtn.setAttribute('type', 'mystery');
		invalidBtn.setAttribute('name', 'go2');
		invalidBtn.setAttribute('value', 'invalid');
		const fileInput = mod.createHtmlElementForTag(doc, 'input');
		fileInput.setAttribute('type', 'file');
		fileInput.setAttribute('name', 'upload');
		fileInput.setAttribute('multiple', '');
		fileInput.files = [{ name: 'a.txt' }, { name: 'b.txt' }];
		const textInput = mod.createHtmlElementForTag(doc, 'input');
		textInput.setAttribute('type', 'text');
		textInput.setAttribute('name', 'q');
		textInput.value = 'hi';

		form.appendChild(textInput);
		form.appendChild(fileInput);
		form.appendChild(emptyBtn);
		form.appendChild(invalidBtn);
		doc.body.appendChild(form);

		const entries1 = mod.collectFormEntries(form, emptyBtn);
		assert.deepEqual(entries1, [
			['q', 'hi'],
			['upload', 'a.txt'],
			['upload', 'b.txt'],
			['go', 'empty'],
		]);
		const entries2 = mod.collectFormEntries(form, invalidBtn);
		assert.deepEqual(entries2, [
			['q', 'hi'],
			['upload', 'a.txt'],
			['upload', 'b.txt'],
			['go2', 'invalid'],
		]);

		let submittedWith = null;
		form.addEventListener('submit', (ev) => {
			submittedWith = ev.submitter;
			ev.preventDefault();
		});
		form.requestSubmit(invalidBtn);
		assert.equal(submittedWith, invalidBtn);

		submittedWith = null;
		const enterEv = new Event('keydown', { bubbles: true, cancelable: true });
		Object.defineProperty(enterEv, 'key', { value: 'Enter' });
		textInput.dispatchEvent(enterEv);
		assert.equal(submittedWith, emptyBtn);
	});
});

describe('WorkerGraphicsMediaApis MSE remove, media load/srcObject, and EventSource close', () => {
	test('VirtualSourceBuffer.remove rejects NaN end and trims/splits overlapping ranges', async () => {
		const sb = new mod.VirtualSourceBuffer('video/mp4; codecs="avc1.42E01E"');
		assert.throws(() => sb.remove(0, Number.NaN), TypeError);

		// 480000 bytes / 16000 = 30s buffered range [0, 30].
		sb.appendBuffer(new Uint8Array(480000));
		await new Promise((r) => queueMicrotask(() => queueMicrotask(r)));
		assert.equal(sb.buffered.length, 1);
		assert.equal(sb.buffered.start(0), 0);
		assert.equal(sb.buffered.end(0), 30);

		// Remove interior [10, 20] -> splits into [0, 10] and [20, 30].
		sb.remove(10, 20);
		await new Promise((r) => queueMicrotask(() => queueMicrotask(r)));
		assert.equal(sb.buffered.length, 2);
		assert.equal(sb.buffered.start(0), 0);
		assert.equal(sb.buffered.end(0), 10);
		assert.equal(sb.buffered.start(1), 20);
		assert.equal(sb.buffered.end(1), 30);

		// Remove prefix [0, 5] -> trims to [5, 10], [20, 30].
		sb.remove(0, 5);
		await new Promise((r) => queueMicrotask(() => queueMicrotask(r)));
		assert.equal(sb.buffered.length, 2);
		assert.equal(sb.buffered.start(0), 5);
		assert.equal(sb.buffered.end(0), 10);

		// Remove suffix [25, 40] -> trims to [5, 10], [20, 25].
		sb.remove(25, 40);
		await new Promise((r) => queueMicrotask(() => queueMicrotask(r)));
		assert.equal(sb.buffered.length, 2);
		assert.equal(sb.buffered.start(1), 20);
		assert.equal(sb.buffered.end(1), 25);
	});

	test('srcObject tracks MediaSource for reemitMediaHostState and load() clears stale duration/dimensions', () => {
		const commands = [];
		const listeners = new Set();
		const bridge = {
			sendMediaCommand(cmd) {
				commands.push(cmd);
			},
			onMediaEvent(cb) {
				listeners.add(cb);
				return () => listeners.delete(cb);
			},
		};
		const target = {};
		const doc = new mod.VirtualDocument({ url: 'https://example.test/' });
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);
		target.document = doc;
		const handle = mod.installWorkerGraphicsMediaApis(target, {
			url: 'https://example.test/',
			origin: 'https://example.test',
			mediaBridge: bridge,
		});
		try {
			const video = mod.createHtmlElementForTag(doc, 'video');
			body.appendChild(video);
			const ms = new target.MediaSource();
			video.srcObject = ms;
			assert.ok(
				commands.some(
					(c) =>
						c.type === 'media_attach_ms' &&
						c.nodeId === video.nodeId &&
						c.msId === ms._msId,
				),
			);

			commands.length = 0;
			mod.reemitMediaHostState(video);
			assert.ok(
				commands.some(
					(c) =>
						c.type === 'media_attach_ms' &&
						c.nodeId === video.nodeId &&
						c.msId === ms._msId,
				),
			);

			for (const cb of listeners) {
				cb({
					kind: 'media',
					nodeId: video.nodeId,
					type: 'loadedmetadata',
					state: {
						duration: 42,
						videoWidth: 1280,
						videoHeight: 720,
						buffered: [[0, 10]],
					},
				});
			}
			assert.equal(video.duration, 42);
			assert.equal(video.videoWidth, 1280);
			assert.equal(video.buffered.length, 1);

			video.load();
			assert.ok(Number.isNaN(video.duration));
			assert.equal(video.videoWidth, 0);
			assert.equal(video.videoHeight, 0);
			assert.equal(video.buffered.length, 0);
		} finally {
			handle.dispose();
		}
	});

	test('VirtualEventSource invokes onCloseCallback at most once on close()', async () => {
		let closeCalls = 0;
		const es = new mod.VirtualEventSource(
			'https://example.test/events',
			{},
			'https://example.test/',
			'https://example.test',
			(_url, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener('abort', () =>
						reject(new DOMException('Aborted', 'AbortError')),
					);
				}),
			() => {
				closeCalls++;
			},
		);
		es.close();
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(closeCalls, 1);
	});

	test('native drawImage wrapper skips VirtualImageBitmap, closed bitmaps, and avoids double-wrapping', () => {
		const origOffscreen = globalThis.OffscreenCanvas;
		const calls = [];
		const sharedCtx = {
			drawImage(src, ...rest) {
				calls.push([src, ...rest]);
			},
		};
		globalThis.OffscreenCanvas = class FakeOffscreenCanvas {
			constructor(w, h) {
				this.width = w;
				this.height = h;
			}
			getContext() {
				return sharedCtx;
			}
		};
		try {
			const target = {};
			const doc = new mod.VirtualDocument({ url: 'https://www.reddit.com/' });
			target.document = doc;
			const handle = mod.installWorkerGraphicsMediaApis(target, {
				url: 'https://www.reddit.com/',
				origin: 'https://www.reddit.com',
			});
			try {
				const osc1 = new target.OffscreenCanvas(32, 32);
				const ctx1 = osc1.getContext('2d');
				const firstDrawImage = ctx1.drawImage;
				const osc2 = new target.OffscreenCanvas(32, 32);
				const ctx2 = osc2.getContext('2d');
				// Same native context must not be wrapped twice.
				assert.equal(ctx2.drawImage, firstDrawImage);

				const vBmp = new mod.VirtualImageBitmap(
					2,
					2,
					new Uint8ClampedArray(16),
				);
				const closedBmp = { width: 16, height: 16, closed: true };
				const zeroBmp = { width: 0, height: 16 };
				const img = mod.createHtmlElementForTag(doc, 'img');
				img._imageBitmap = closedBmp;

				ctx1.drawImage(vBmp, 0, 0);
				ctx1.drawImage(closedBmp, 0, 0);
				ctx1.drawImage(img, 0, 0);
				img._imageBitmap = zeroBmp;
				ctx1.drawImage(img, 0, 0);
				img._imageBitmap = vBmp;
				ctx1.drawImage(img, 0, 0);
				assert.equal(calls.length, 0);

				const liveBmp = { width: 16, height: 16 };
				img._imageBitmap = liveBmp;
				ctx1.drawImage(img, 4, 5);
				assert.equal(calls.length, 1);
				assert.equal(calls[0][0], liveBmp);
				assert.equal(calls[0][1], 4);
				assert.equal(calls[0][2], 5);
			} finally {
				handle.dispose();
			}
		} finally {
			globalThis.OffscreenCanvas = origOffscreen;
		}
	});

	test('IDL on* handlers fire via dispatchEvent on VisualViewport, MediaDevices, BatteryManager, NetworkInformation', () => {
		const vv = new mod.VirtualVisualViewport(
			() => 800,
			() => 600,
		);
		let vvHits = 0;
		vv.onresize = () => {
			vvHits++;
		};
		vv.dispatchEvent(new Event('resize'));
		assert.equal(vvHits, 1);

		const md = new mod.VirtualMediaDevices();
		let mdHits = 0;
		md.ondevicechange = () => {
			mdHits++;
		};
		md.dispatchEvent(new Event('devicechange'));
		assert.equal(mdHits, 1);

		const bm = new mod.VirtualBatteryManager();
		let bmHits = 0;
		bm.onlevelchange = () => {
			bmHits++;
		};
		bm.dispatchEvent(new Event('levelchange'));
		assert.equal(bmHits, 1);

		const ni = new mod.VirtualNetworkInformation();
		let niHits = 0;
		ni.onchange = () => {
			niHits++;
		};
		ni.dispatchEvent(new Event('change'));
		assert.equal(niHits, 1);
	});
});

describe('Wave 5 DOMMatrix CSS transform parsing and SVGAngle unit validation', () => {
	test('VirtualDOMMatrix parses chained CSS 2D transform functions and angle/length units', () => {
		const m = new mod.VirtualDOMMatrix(
			'translate(10px, 20px) rotate(90deg) scale(2)',
		);
		assert.equal(m.is2D, true);
		assert.ok(Math.abs(m.e - 10) < 1e-6);
		assert.ok(Math.abs(m.f - 20) < 1e-6);
		assert.ok(Math.abs(m.a - 0) < 1e-6);
		assert.ok(Math.abs(m.b - 2) < 1e-6);
		assert.ok(Math.abs(m.c - -2) < 1e-6);
		assert.ok(Math.abs(m.d - 0) < 1e-6);

		const rTurn = new mod.VirtualDOMMatrix('rotate(0.5turn)');
		assert.ok(Math.abs(rTurn.a - -1) < 1e-6);
		assert.ok(Math.abs(rTurn.b - 0) < 1e-6);
		assert.throws(() => new mod.VirtualDOMMatrix('bogus(1)'), SyntaxError);
	});

	test('VirtualSVGAngle rejects invalid unitType values with NotSupportedError', () => {
		const angle = new mod.VirtualSVGAngle();
		assert.throws(
			() => angle.newValueSpecifiedUnits(0, 45),
			(err) => err && err.name === 'NotSupportedError',
		);
		assert.throws(
			() => angle.convertToSpecifiedUnits(9),
			(err) => err && err.name === 'NotSupportedError',
		);
		angle.newValueSpecifiedUnits(mod.VirtualSVGAngle.SVG_ANGLETYPE_DEG, 180);
		angle.convertToSpecifiedUnits(mod.VirtualSVGAngle.SVG_ANGLETYPE_RAD);
		assert.ok(Math.abs(angle.valueInSpecifiedUnits - Math.PI) < 1e-6);
	});
});

describe('Wave 6 dialog/details attribute-path modal cleanup and toggle parity', () => {
	test('dialog.removeAttribute("open") clears modal state and fires modal hook once', () => {
		const doc = new mod.VirtualDocument({ url: 'https://example.test/' });
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);

		const hookCalls = [];
		mod.setDocumentDialogModalHook(doc, (_el, open) => {
			hookCalls.push(open);
		});
		const dlg = mod.createHtmlElementForTag(doc, 'dialog');
		body.appendChild(dlg);

		dlg.showModal();
		assert.equal(dlg._isModalOpen, true);
		dlg.removeAttribute('open');
		assert.equal(dlg._isModalOpen, false);
		assert.equal(dlg.open, false);
		assert.deepEqual(hookCalls, [true, false]);

		dlg.showModal();
		dlg.close();
		assert.deepEqual(hookCalls, [true, false, true, false]);
	});

	test('details setAttribute/removeAttribute("open") dispatches toggle and closes named group siblings', () => {
		const doc = new mod.VirtualDocument({ url: 'https://example.test/' });
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);

		const d1 = mod.createHtmlElementForTag(doc, 'details');
		d1.setAttribute('name', 'faq');
		const d2 = mod.createHtmlElementForTag(doc, 'details');
		d2.setAttribute('name', 'faq');
		body.appendChild(d1);
		body.appendChild(d2);

		const events = [];
		d1.addEventListener('toggle', (ev) =>
			events.push(['d1', ev.oldState, ev.newState]),
		);
		d2.addEventListener('toggle', (ev) =>
			events.push(['d2', ev.oldState, ev.newState]),
		);

		d1.setAttribute('open', '');
		assert.equal(d1.open, true);
		// Re-setting open when already open must not double-fire toggle.
		d1.setAttribute('open', '');
		d2.setAttribute('open', '');
		assert.equal(d1.open, false);
		assert.equal(d2.open, true);
		d2.removeAttribute('open');
		assert.equal(d2.open, false);

		assert.deepEqual(events, [
			['d1', 'closed', 'open'],
			['d1', 'open', 'closed'],
			['d2', 'closed', 'open'],
			['d2', 'open', 'closed'],
		]);
	});
});

describe('Wave 7 errorListeners once/signal and scheduler.postTask negative delay', () => {
	test('NativeNestedWorkerWrapper cleans up once and aborted-signal error listeners', () => {
		const savedWorker = globalThis.Worker;
		const savedWorkerGlobalScope = globalThis.WorkerGlobalScope;
		const savedURL = globalThis.URL;
		const savedSelf = globalThis.self;
		const savedErrorEvent = globalThis.ErrorEvent;
		const savedConsoleError = console.error;

		const workers = [];
		const consoleErrors = [];
		class MockWorkerGlobalScope {}
		class MockErrorEvent extends Event {
			constructor(type, init = {}) {
				super(type);
				this.message = init.message ?? '';
				this.filename = init.filename ?? '';
				this.error = init.error;
			}
		}
		class MockNativeWorker {
			constructor() {
				this.onmessage = null;
				this.onmessageerror = null;
				this.onerror = null;
				workers.push(this);
			}
			postMessage() {}
			terminate() {}
		}

		globalThis.WorkerGlobalScope = MockWorkerGlobalScope;
		globalThis.self = Object.create(MockWorkerGlobalScope.prototype);
		globalThis.Worker = MockNativeWorker;
		globalThis.ErrorEvent = MockErrorEvent;
		const origCreate = savedURL.createObjectURL;
		const origRevoke = savedURL.revokeObjectURL;
		savedURL.createObjectURL = () => 'blob:https://example.test/nested-err';
		savedURL.revokeObjectURL = () => {};
		console.error = (...args) => {
			consoleErrors.push(args);
		};

		const target = {};
		const blob = new Blob(['// ok'], { type: 'text/javascript' });
		const handle = mod.installWorkerPlatformApis(target, {
			url: 'https://example.test/app.js',
			origin: 'https://example.test',
			resolveBlobUrl: (u) =>
				u === 'blob:https://example.test/err.js' ? blob : undefined,
		});

		try {
			const worker = new target.Worker('blob:https://example.test/err.js');
			let onceCalls = 0;
			worker.addEventListener(
				'error',
				() => {
					onceCalls++;
				},
				{ once: true },
			);
			const ac = new AbortController();
			worker.addEventListener('error', () => {}, { signal: ac.signal });
			ac.abort();

			// First error triggers the once listener (no unhandled console.error).
			workers[0].onerror({ message: 'boom-1', error: new Error('boom-1') });
			assert.equal(onceCalls, 1);
			assert.equal(consoleErrors.length, 0);

			// Second error has no remaining active listener, so console.error logs it.
			workers[0].onerror({ message: 'boom-2', error: new Error('boom-2') });
			assert.equal(onceCalls, 1);
			assert.equal(consoleErrors.length, 1);

			// Already-aborted signal listener is ignored immediately.
			worker.addEventListener('error', () => {}, { signal: ac.signal });
			workers[0].onerror({ message: 'boom-3', error: new Error('boom-3') });
			assert.equal(consoleErrors.length, 2);

			worker.terminate();
		} finally {
			handle.dispose();
			globalThis.Worker = savedWorker;
			globalThis.WorkerGlobalScope = savedWorkerGlobalScope;
			globalThis.self = savedSelf;
			globalThis.ErrorEvent = savedErrorEvent;
			savedURL.createObjectURL = origCreate;
			savedURL.revokeObjectURL = origRevoke;
			console.error = savedConsoleError;
		}
	});

	test('scheduler.postTask rejects negative delay with TypeError', async () => {
		const target = { console };
		mod.installWorkerBrowserParityApis({
			target,
			currentUrl: () => 'https://example.test/',
		});
		await assert.rejects(
			() => target.scheduler.postTask(() => 'nope', { delay: -5 }),
			TypeError,
		);
	});
});

describe('Wave 8 VirtualAttributeTokenList ordered-set and validation parity', () => {
	test('relList deduplicates tokens and toggle validates empty/whitespace tokens even when force=false', () => {
		const doc = new mod.VirtualDocument({ url: 'https://example.test/' });
		const link = mod.createHtmlElementForTag(doc, 'link');
		link.setAttribute('rel', 'preload  stylesheet preload');
		assert.equal(link.relList.length, 2);
		assert.equal(link.relList.item(0), 'preload');
		assert.equal(link.relList.item(1), 'stylesheet');
		assert.equal(link.relList.item(2), null);
		assert.deepEqual([...link.relList], ['preload', 'stylesheet']);

		assert.throws(
			() => link.relList.toggle('', false),
			(err) => err && err.name === 'InvalidCharacterError',
		);
		assert.throws(
			() => link.relList.toggle('a b', false),
			(err) => err && err.name === 'InvalidCharacterError',
		);
		assert.equal(link.relList.replace('preload', 'preconnect'), true);
		assert.deepEqual([...link.relList], ['preconnect', 'stylesheet']);
	});
});

describe('Wave 9 input/textarea selection NaN guard and reset clamping', () => {
	test('input and textarea clamp selection on _reset() and ignore NaN selection indices', () => {
		const doc = new mod.VirtualDocument({ url: 'https://example.test/' });
		const input = mod.createHtmlElementForTag(doc, 'input');
		input.value = 'abcdef';
		input.setSelectionRange(2, 5);
		input._reset();
		assert.equal(input.value, '');
		assert.equal(input.selectionStart, 0);
		assert.equal(input.selectionEnd, 0);

		input.value = 'hello';
		input.selectionStart = Number.NaN;
		assert.equal(input.selectionStart, 0);
		input.selectionEnd = Number.NaN;
		assert.equal(input.selectionEnd, 0);
		input.setSelectionRange(Number.NaN, Number.NaN);
		assert.equal(input.selectionStart, 0);
		assert.equal(input.selectionEnd, 0);

		const ta = mod.createHtmlElementForTag(doc, 'textarea');
		ta.value = '123456';
		ta.setSelectionRange(3, 6);
		ta._reset();
		assert.equal(ta.value, '');
		assert.equal(ta.selectionStart, 0);
		assert.equal(ta.selectionEnd, 0);

		ta.value = 'world';
		ta.selectionStart = Number.NaN;
		ta.selectionEnd = Number.NaN;
		assert.equal(ta.selectionStart, 0);
		assert.equal(ta.selectionEnd, 0);
		ta.setSelectionRange(2, Number.NaN);
		assert.equal(ta.selectionStart, 2);
		assert.equal(ta.selectionEnd, 2);
	});
});
