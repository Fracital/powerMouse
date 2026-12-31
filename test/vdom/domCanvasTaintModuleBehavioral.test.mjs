import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCanvasTaintModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as CanvasTaintModule } from './src/inject/dom/modules/CanvasTaint.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		banner: {
			js: `
				if (typeof globalThis.EventTarget === 'undefined') {
					globalThis.EventTarget = class EventTarget {
						addEventListener() {}
					};
				}
			`,
		},
		plugins: [
			{
				name: 'canvas-taint-stubs',
				setup(build) {
					const stubs = [
						[/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/ResourceTiming$/, 'ResourceTiming'],
						[/Unroute$/, 'Unroute'],
						[/nativeErrors$/, 'nativeErrors'],
						[/ownCollections$/, 'ownCollections'],
						[/blobLoads$/, 'blobLoads'],
						[/cloneNode$/, 'cloneNode'],
						[/deferred$/, 'deferred'],
						[/lazyInterface$/, 'lazyInterface'],
						[/\.\/Sync$/, 'Sync'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							ResourceTiming: `export default class ResourceTimingModule {}`,
							Unroute: `
								export function unrouteURL(_c, u) {
									if (String(u).startsWith('https://proxy.example/stomp/img/')) {
										return decodeURIComponent(String(u).slice('https://proxy.example/stomp/img/'.length));
									}
									return null;
								}
							`,
							nativeErrors: `export const withStack = (err) => err;`,
							ownCollections: `
								export class LazyWeakMap extends WeakMap {}
								export class LazyWeakSet extends WeakSet {}
							`,
							blobLoads: `
								export const blobLoads = new Map();
								export const opaqueCopies = new Set();
							`,
							cloneNode: `export function createHTMLElement(doc, tag) { return doc.createElement(tag); }`,
							deferred: `export function deferred(name) { return () => 'deferred:' + name; }`,
							lazyInterface: `export function lazyInterface() { return () => {}; }`,
							Sync: `export default class SyncModule {}`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
					});
				},
			},
		],
	});
	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
	return mod.CanvasTaintModule;
}

const proxyModule = {
	wrapFunction: (native, wrap) =>
		function (...args) {
			return wrap(native, this, args);
		},
};

class FakeDOMException extends Error {
	constructor(message, name) {
		super(message);
		this.name = name;
	}
}

test('CanvasTaintModule taints 2D canvas on cross-origin image without CORS, allows same-origin/CORS, and blocks tainted ImageBitmap clones', async () => {
	const CanvasTaintModule = await loadCanvasTaintModule();
	const stoppedTracks = [];

	class FakeEvent {
		constructor(type, target) {
			this._type = type;
			this._target = target;
			this.stopped = false;
		}
		get type() {
			return this._type;
		}
		get target() {
			return this._target;
		}
		stopImmediatePropagation() {
			this.stopped = true;
		}
	}
	class FakeImage {
		constructor(src, crossOrigin = null) {
			this._src = src;
			this._crossOrigin = crossOrigin;
		}
		get currentSrc() {
			return this._src;
		}
		get crossOrigin() {
			return this._crossOrigin;
		}
	}
	class FakeCanvas2D {
		constructor(canvas) {
			this._canvas = canvas;
		}
		get canvas() {
			return this._canvas;
		}
		get [Symbol.toStringTag]() {
			return 'CanvasRenderingContext2D';
		}
		drawImage() {
			return 'drawn';
		}
		createPattern() {
			return { kind: 'pattern' };
		}
		get fillStyle() {
			return this._fill;
		}
		set fillStyle(v) {
			this._fill = v;
		}
		getImageData() {
			return 'pixels';
		}
	}
	Object.defineProperty(FakeCanvas2D.prototype, Symbol.toStringTag, {
		value: 'CanvasRenderingContext2D',
		configurable: true,
	});
	class FakeHTMLCanvas {
		get width() {
			return 10;
		}
		getContext() {
			return new FakeCanvas2D(this);
		}
		toDataURL() {
			return 'data:image/png;base64,AA';
		}
		toBlob() {
			return 'blob';
		}
	}
	class FakeMessagePort {
		postMessage() {
			return 'posted';
		}
	}
	class FakeHistory {
		pushState() {
			return 'pushed';
		}
		replaceState() {
			return 'replaced';
		}
	}

	const g = {
		ArrayBuffer,
		DOMException: FakeDOMException,
		Event: FakeEvent,
		Map,
		Set,
		Promise,
		HTMLImageElement: FakeImage,
		HTMLCanvasElement: FakeHTMLCanvas,
		CanvasRenderingContext2D: FakeCanvas2D,
		MessagePort: FakeMessagePort,
		History: FakeHistory,
		document: { createElement: () => new FakeHTMLCanvas() },
		createImageBitmap: async () => ({ id: 'bmp' }),
		structuredClone: (v) => v,
	};

	const shared = {
		canvases: new WeakSet(),
		contexts: new WeakSet(),
		sources: new WeakSet(),
		bitmaps: new WeakSet(),
		bitmapCount: 0,
		watched: new WeakMap(),
		sourceTracks: new WeakMap(),
		stopTrack: (t) => stoppedTracks.push(t),
	};
	const client = {
		global: g,
		opaqueRequests: false,
		url: { url: new URL('https://a.example/page') },
		canvasTaints: shared,
		getModule(Mod) {
			if (Mod.name === 'ProxyModule') return proxyModule;
			if (Mod.name === 'ResourceTimingModule')
				return { opaqueLoads: () => () => false };
			return null;
		},
	};

	const mod = new CanvasTaintModule(client);
	mod.apply();

	const crossNoCors = new FakeImage(
		'https://proxy.example/stomp/img/' +
			encodeURIComponent('https://evil.example/a.png'),
		null,
	);
	const crossWithCors = new FakeImage(
		'https://proxy.example/stomp/img/' +
			encodeURIComponent('https://cdn.example/a.png'),
		'anonymous',
	);
	const sameImg = new FakeImage(
		'https://proxy.example/stomp/img/' +
			encodeURIComponent('https://a.example/a.png'),
		null,
	);

	assert.equal(mod.taints(crossNoCors), true);
	assert.equal(mod.taints(crossWithCors), false);
	assert.equal(mod.taints(sameImg), false);
	assert.equal(mod.taints(new Uint8Array(4)), false);

	// Same-origin draw keeps canvas readable
	const cleanCanvas = new FakeHTMLCanvas();
	const cleanCtx = cleanCanvas.getContext('2d');
	assert.equal(cleanCtx.drawImage(sameImg), 'drawn');
	assert.equal(cleanCtx.getImageData(), 'pixels');
	assert.equal(cleanCanvas.toDataURL(), 'data:image/png;base64,AA');

	// Cross-origin draw without CORS taints context/canvas and stops captured tracks
	const dirtyCanvas = new FakeHTMLCanvas();
	const dirtyCtx = dirtyCanvas.getContext('2d');
	shared.sourceTracks.set(dirtyCanvas, ['track-1']);
	assert.equal(dirtyCtx.drawImage(crossNoCors), 'drawn');
	assert.deepEqual(stoppedTracks, ['track-1']);
	assert.throws(() => dirtyCtx.getImageData(), { name: 'SecurityError' });
	assert.throws(() => dirtyCanvas.toDataURL(), { name: 'SecurityError' });
	assert.throws(() => dirtyCanvas.toBlob(), { name: 'SecurityError' });

	// Tainted ImageBitmap cannot be cloned or transferred
	const bmp = await g.createImageBitmap(crossNoCors);
	assert.equal(shared.bitmapCount, 1);
	const port = new FakeMessagePort();
	assert.throws(() => port.postMessage({ bmp }), {
		name: 'DataCloneError',
		message: /cannot be cloned/,
	});
	assert.throws(() => g.structuredClone({ bmp }, [bmp]), {
		name: 'DataCloneError',
		message: /cannot be transferred/,
	});
	assert.throws(() => new FakeHistory().pushState({ bmp }), {
		name: 'DataCloneError',
	});
});
