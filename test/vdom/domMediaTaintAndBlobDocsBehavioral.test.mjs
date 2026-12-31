import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as BlobDocumentsModule } from './src/inject/dom/modules/BlobDocuments.ts';
				export { default as MediaTaintModule } from './src/inject/dom/modules/MediaTaint.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		plugins: [
			{
				name: 'media-taint-stubs',
				setup(build) {
					const stubs = [
						[/inject\/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/nativeErrors$/, 'nativeErrors'],
						[/ownCollections$/, 'ownCollections'],
						[/CanvasTaint$/, 'CanvasTaint'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							nativeErrors: `export const withStack = (err) => err;`,
							ownCollections: `export class LazyWeakMap extends WeakMap {}`,
							CanvasTaint: `export default class CanvasTaintModule {}`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
					});
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const proxyModule = {
	wrapFunction(native, wrap, isCtor) {
		if (isCtor) {
			return new Proxy(native, {
				construct: (t, args, newTarget) => wrap(t, undefined, args, newTarget),
			});
		}
		return function (...args) {
			return wrap(native, this, args);
		};
	},
};

class FakeDOMException extends Error {
	constructor(message, name) {
		super(message);
		this.name = name;
	}
}

test('BlobDocumentsModule captures native Blob constructor', async () => {
	const { BlobDocumentsModule } = await loadModules();
	const mod = new BlobDocumentsModule({ global: { Blob } });
	mod.apply();
	assert.equal(mod.nativeBlob, Blob);
});

test('MediaTaintModule blocks tainted captureStream, holds tracks during load, and gates Web Audio source', async () => {
	const { MediaTaintModule } = await loadModules();

	class FakeTrack {
		constructor() {
			this._enabled = true;
			this.stopped = false;
		}
		get enabled() {
			return this._enabled;
		}
		set enabled(v) {
			this._enabled = Boolean(v);
		}
		stop() {
			this.stopped = true;
		}
		clone() {
			return new FakeTrack();
		}
	}
	class FakeStream {
		constructor(tracks) {
			this._tracks = tracks;
		}
		getTracks() {
			return this._tracks;
		}
		clone() {
			return new FakeStream(this._tracks.map((t) => t.clone()));
		}
	}
	class FakeCanvas {
		captureStream() {
			return new FakeStream([new FakeTrack()]);
		}
	}
	class FakeMedia {
		constructor(readyState = 1, tainted = false) {
			this._readyState = readyState;
			this._tainted = tainted;
			this._stream = new FakeStream([new FakeTrack()]);
		}
		get readyState() {
			return this._readyState;
		}
		captureStream() {
			return this._stream;
		}
	}
	const connects = [];
	const disconnects = [];
	class FakeAudioNode {
		constructor(context) {
			this._context = context;
		}
		get context() {
			return this._context;
		}
		connect(dest) {
			connects.push([this, dest]);
		}
		disconnect(dest) {
			disconnects.push([this, dest]);
		}
	}
	class FakeGainNode extends FakeAudioNode {
		constructor(ctx) {
			super(ctx);
			this.isGate = true;
		}
	}
	class FakeMediaElementAudioSourceNode extends FakeAudioNode {
		constructor(ctx, opts) {
			super(ctx);
			this._mediaElement = opts.mediaElement;
		}
		get mediaElement() {
			return this._mediaElement;
		}
	}
	class FakeBaseAudioContext {
		createGain() {
			return new FakeGainNode(this);
		}
	}
	class FakeAudioContext extends FakeBaseAudioContext {
		createMediaElementSource(el) {
			return new FakeMediaElementAudioSourceNode(this, { mediaElement: el });
		}
	}

	const global = {
		DOMException: FakeDOMException,
		HTMLMediaElement: FakeMedia,
		HTMLCanvasElement: FakeCanvas,
		MediaStreamTrack: FakeTrack,
		MediaStream: FakeStream,
		AudioNode: FakeAudioNode,
		BaseAudioContext: FakeBaseAudioContext,
		AudioContext: FakeAudioContext,
		MediaElementAudioSourceNode: FakeMediaElementAudioSourceNode,
	};
	const shared = {
		canvases: new WeakSet(),
		sourceTracks: new WeakMap(),
		trackSources: new WeakMap(),
		gates: new WeakMap(),
	};
	const watchers = new WeakMap();
	const emit = (el, ev) => {
		for (const { events, cb } of watchers.get(el) ?? []) {
			if (events.includes(ev)) cb();
		}
	};
	const canvasTaint = {
		taints: (el) => el?._tainted === true,
		watch: (el, events, cb) => {
			let list = watchers.get(el);
			if (!list) watchers.set(el, (list = []));
			list.push({ events, cb });
		},
	};
	const client = {
		global,
		canvasTaints: shared,
		getModule: (cls) =>
			cls.name === 'CanvasTaintModule' ? canvasTaint : proxyModule,
	};

	new MediaTaintModule(client).apply();

	// Tainted canvas captureStream throws SecurityError
	const taintedCanvas = new FakeCanvas();
	shared.canvases.add(taintedCanvas);
	assert.throws(
		() => taintedCanvas.captureStream(),
		(e) => e instanceof FakeDOMException && e.name === 'SecurityError',
	);

	// Clean canvas derives tracks & clones inherit source
	const cleanCanvas = new FakeCanvas();
	const cStream = cleanCanvas.captureStream();
	const cTrack = cStream.getTracks()[0];
	const cClone = cTrack.clone();
	assert.equal(shared.trackSources.get(cClone), cleanCanvas);

	// Media element: hold tracks during loadstart, keep page enabled getter, stop on taint
	const media = new FakeMedia(1, false);
	const mStream = media.captureStream();
	const mTrack = mStream.getTracks()[0];
	assert.equal(mTrack.enabled, true);
	emit(media, 'loadstart');
	// Underlying flag is off, page still reads true
	assert.equal(mTrack._enabled, false);
	assert.equal(mTrack.enabled, true);
	// Clean loadedmetadata restores underlying flag
	emit(media, 'loadedmetadata');
	assert.equal(mTrack._enabled, true);
	// Tainted loadedmetadata stops captured tracks
	media._tainted = true;
	emit(media, 'loadedmetadata');
	assert.equal(mTrack.stopped, true);

	// Web Audio source node connects destination to its gate node
	const audioCtx = new FakeAudioContext();
	const srcMedia = new FakeMedia(1, false);
	const sourceNode = audioCtx.createMediaElementSource(srcMedia);
	const gate = shared.gates.get(sourceNode);
	assert.ok(gate.isGate);
	const dest = { id: 'dest' };
	sourceNode.connect(dest);
	assert.equal(connects.at(-1)[0], gate);
	assert.equal(connects.at(-1)[1], dest);
	// Tainting disconnects source from gate
	srcMedia._tainted = true;
	emit(srcMedia, 'loadedmetadata');
	assert.equal(disconnects.at(-1)[0], sourceNode);
	assert.equal(disconnects.at(-1)[1], gate);
});
