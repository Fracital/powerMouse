import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadMediaTaint() {
	const built = await esbuild.build({
		stdin: {
			contents: `export { default as MediaTaintModule } from './src/inject/dom/modules/MediaTaint.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
		plugins: [
			{
				name: 'stub-media-taint-deps',
				setup(build) {
					const stubs = new Map([
						[
							'../../Module',
							`export default class Module { constructor(client) { this.client = client; } }`,
						],
						['../../modules/Proxy', `export default class ProxyModule {}`],
						['../../nativeErrors', `export const withStack = (err) => err;`],
						['../Client', `export default class DocumentClient {}`],
						['./CanvasTaint', `export default class CanvasTaintModule {}`],
					]);
					build.onResolve({ filter: /.*/ }, (args) =>
						stubs.has(args.path)
							? { path: `stub:${args.path}`, namespace: 'stub' }
							: null,
					);
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
						contents: stubs.get(args.path.slice('stub:'.length)),
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('MediaTaintModule blocks captureStream on tainted canvas/media, tracks clones, and disables tracks while loading', async () => {
	const { MediaTaintModule } = await loadMediaTaint();

	class FakeDOMException extends Error {
		constructor(message, name) {
			super(message);
			this.name = name;
		}
	}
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
		constructor() {
			this._readyState = 2;
			this.tainted = false;
			this._tracks = [new FakeTrack()];
		}
		get readyState() {
			return this._readyState;
		}
		captureStream() {
			return new FakeStream(this._tracks);
		}
	}

	const watchers = new Map();
	const shared = {
		canvases: new WeakSet(),
		sourceTracks: new WeakMap(),
		trackSources: new WeakMap(),
	};
	const canvasTaint = {
		taints: (el) => Boolean(el?.tainted),
		watch: (el, events, fn) => {
			let map = watchers.get(el);
			if (!map) watchers.set(el, (map = new Map()));
			for (const ev of events) map.set(ev, fn);
		},
	};
	const proxyModule = {
		wrapFunction: (orig, handler) =>
			function (...args) {
				return handler(orig, this, args);
			},
	};
	const client = {
		canvasTaints: shared,
		getModule: (ctor) =>
			ctor.name === 'CanvasTaintModule' ? canvasTaint : proxyModule,
		global: {
			DOMException: FakeDOMException,
			HTMLCanvasElement: FakeCanvas,
			HTMLMediaElement: FakeMedia,
			MediaStreamTrack: FakeTrack,
			MediaStream: FakeStream,
		},
	};

	new MediaTaintModule(client).apply();

	// Canvas captureStream succeeds when clean and propagates source to clones.
	const cleanCanvas = new FakeCanvas();
	const cStream = cleanCanvas.captureStream();
	const cTrack = cStream.getTracks()[0];
	const cTrackClone = cTrack.clone();
	const cStreamClone = cStream.clone();
	assert.equal(shared.trackSources.get(cTrack), cleanCanvas);
	assert.equal(shared.trackSources.get(cTrackClone), cleanCanvas);
	assert.equal(
		shared.trackSources.get(cStreamClone.getTracks()[0]),
		cleanCanvas,
	);

	// Tainted canvas throws SecurityError.
	const dirtyCanvas = new FakeCanvas();
	shared.canvases.add(dirtyCanvas);
	assert.throws(
		() => dirtyCanvas.captureStream(),
		(err) => {
			assert.equal(err.name, 'SecurityError');
			assert.match(err.message, /Canvas is not origin-clean/);
			return true;
		},
	);

	// Media captureStream disables tracks during loadstart and restores on clean loadedmetadata.
	const media = new FakeMedia();
	const mStream = media.captureStream();
	const mTrack = mStream.getTracks()[0];
	assert.equal(mTrack.enabled, true);
	watchers.get(media).get('loadstart')();
	assert.equal(mTrack._enabled, false);
	assert.equal(mTrack.enabled, true, 'page still reads its own enabled value');
	watchers.get(media).get('loadedmetadata')();
	assert.equal(mTrack._enabled, true);

	// Tainted media throws SecurityError on captureStream and stops existing tracks on load.
	media.tainted = true;
	watchers.get(media).get('loadedmetadata')();
	assert.equal(mTrack.stopped, true);
	assert.throws(
		() => media.captureStream(),
		(err) => {
			assert.equal(err.name, 'SecurityError');
			assert.match(err.message, /cross-origin data/);
			return true;
		},
	);
});
