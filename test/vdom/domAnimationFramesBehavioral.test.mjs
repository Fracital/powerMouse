import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadAnimationFrames() {
	const built = await esbuild.build({
		stdin: {
			contents: `export { default as AnimationFramesModule } from './src/inject/dom/modules/AnimationFrames.ts';`,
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
				name: 'stub-af-deps',
				setup(build) {
					const stubs = new Map([
						[
							'../../Module',
							`export default class Module { constructor(client) { this.client = client; } }`,
						],
						['../../modules/Proxy', `export default class ProxyModule {}`],
						['../Client', `export const addDocumentOpenListener = () => {};`],
						[
							'../pool',
							`export const Pool = { AnimationRequest: 0, TimeOrigin: 1 };`,
						],
						[
							'../siteWindows',
							`export const mainFrameElsewhere = () => false;`,
						],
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

test('AnimationFramesModule records native rAF/timeOrigin and parks callbacks for cross-origin nested frames until visible', async () => {
	const { AnimationFramesModule } = await loadAnimationFrames();

	// Top-level document: records pool slots without wrapping rAF.
	const topRaf = () => 1;
	const topClient = {
		nested: false,
		pool: [],
		global: {
			requestAnimationFrame: topRaf,
			performance: { timeOrigin: 1234.5 },
		},
	};
	new AnimationFramesModule(topClient).apply();
	assert.equal(topClient.pool[0], topRaf);
	assert.equal(topClient.pool[1], 1234.5);
	assert.equal(topClient.global.requestAnimationFrame, topRaf);

	// Nested cross-origin frame: parks callback while hidden and runs on intersection.
	let observerCb = null;
	let disconnected = 0;
	const frameEl = {};
	const parentDoc = {};
	const rafQueue = [];
	const listeners = new Map();
	class FakeObserver {
		constructor(cb) {
			observerCb = cb;
		}
		observe() {}
		disconnect() {
			disconnected++;
		}
	}
	class FakeEventTarget {}
	FakeEventTarget.prototype.addEventListener = function (type, fn) {
		listeners.set(type, fn);
	};
	class FakeElement {
		getClientRects() {
			return [];
		}
	}

	const win = {
		requestAnimationFrame: (cb) => {
			rafQueue.push(cb);
			return rafQueue.length;
		},
		cancelAnimationFrame: () => {},
		reportError: () => {},
		IntersectionObserver: FakeObserver,
		EventTarget: FakeEventTarget,
		Element: FakeElement,
		performance: { timeOrigin: 50 },
		document: {},
		frameElement: frameEl,
		parent: null,
	};
	const topWin = { document: parentDoc, frameElement: null, parent: null };
	topWin.parent = topWin;
	win.parent = topWin;

	const nestedClient = {
		names: { client: '__c' },
		nested: true,
		sandboxedOpaque: false,
		url: { url: new URL('https://ad.example/frame') },
		topOrigin: 'https://site.example',
		proxiedTop: topWin,
		parent: topWin,
		nativeFrameElement: () => frameEl,
		pool: [],
		getModule: () => ({
			wrapFunction: (orig, handler) =>
				function (...args) {
					return handler(orig, this, args);
				},
		}),
		global: win,
	};
	topWin.__c = { nested: false, global: topWin, parent: topWin };

	new AnimationFramesModule(nestedClient).apply();

	const ran = [];
	win.requestAnimationFrame((t) => ran.push(t));
	assert.equal(typeof observerCb, 'function');

	// Frame hidden -> native rAF fires, callback stays parked.
	observerCb([{ isIntersecting: false }]);
	assert.equal(rafQueue.length, 1);
	rafQueue.shift()(10);
	assert.deepEqual(ran, []);

	// Frame becomes visible -> parked callback runs in order.
	observerCb([{ isIntersecting: true }]);
	assert.equal(rafQueue.length, 1);
	rafQueue.shift()(25);
	assert.deepEqual(ran, [25]);

	// pagehide disconnects observers.
	assert.equal(listeners.has('pagehide'), true);
	listeners.get('pagehide')();
	assert.equal(disconnected, 1);
});
