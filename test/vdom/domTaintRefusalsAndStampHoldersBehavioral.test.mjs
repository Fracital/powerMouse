import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					textureRefusal,
					videoFrameRefusal,
					exportRefusal,
				} from './src/inject/dom/taintRefusals.ts';
				export {
					hold,
					othersHold,
					onLeave,
				} from './src/inject/dom/stampHolders.ts';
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
				name: 'taint-stamp-stubs',
				setup(build) {
					build.onResolve({ filter: /ownCollections$/ }, () => ({
						path: 'ownCollections',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /\.\/Client$/ }, () => ({
						path: 'Client',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						if (args.path === 'ownCollections') {
							return {
								loader: 'js',
								contents: `
									export class LazyMap extends Map {}
									export class LazySet extends Set {}
								`,
							};
						}
						if (args.path === 'Client') {
							return {
								loader: 'js',
								contents: `
									export const openListeners = [];
									export const addDocumentOpenListener = (_g, fn) => { openListeners.push(fn); };
								`,
							};
						}
						return null;
					});
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('taintRefusals: formats WebGL, VideoFrame, and OffscreenCanvas messages for old and new Chrome', async () => {
	const { textureRefusal, videoFrameRefusal, exportRefusal } =
		await loadModules();

	assert.equal(
		textureRefusal('texImage2D', 'WebGLRenderingContext', 'image'),
		"Failed to execute 'texImage2D' on 'WebGLRenderingContext': The image element contains cross-origin data, and may not be loaded.",
	);
	assert.equal(
		textureRefusal('texImage2D', 'WebGL2RenderingContext', 'svgImage'),
		"Failed to execute 'texImage2D' on 'WebGL2RenderingContext': The image element contains cross-origin data, and may not be loaded.",
	);
	assert.equal(
		textureRefusal('texImage2D', 'WebGLRenderingContext', 'video'),
		"Failed to execute 'texImage2D' on 'WebGLRenderingContext': The video element contains cross-origin data, and may not be loaded.",
	);
	assert.equal(
		textureRefusal('texImage2D', 'WebGLRenderingContext', 'canvas'),
		"Failed to execute 'texImage2D' on 'WebGLRenderingContext': The canvas element contains cross-origin data, and may not be loaded.",
	);
	assert.equal(
		textureRefusal('texImage2D', 'WebGLRenderingContext', 'other'),
		"Failed to execute 'texImage2D' on 'WebGLRenderingContext': The source image contains cross-origin data, and may not be loaded.",
	);
	assert.equal(
		videoFrameRefusal(),
		"Failed to construct 'VideoFrame': VideoFrames can't be created from tainted sources.",
	);

	class FakeOffscreenCanvas {
		constructor(w, h) {
			this.w = w;
			this.h = h;
		}
	}
	const oldMsg = await exportRefusal(
		{ OffscreenCanvas: FakeOffscreenCanvas },
		() =>
			Promise.reject(
				new Error('No rendering context on "OffscreenCanvas" yet.'),
			),
	);
	assert.equal(
		oldMsg,
		"Failed to execute 'convertToBlob' on 'OffscreenCanvas': Tainted \"OffscreenCanvas\" may not be exported.",
	);

	const newMsg = await exportRefusal(
		{ OffscreenCanvas: FakeOffscreenCanvas },
		() => Promise.reject(new Error('No rendering context on OffscreenCanvas.')),
	);
	assert.equal(
		newMsg,
		"Failed to execute 'convertToBlob' on 'OffscreenCanvas': A tainted OffscreenCanvas may not be exported.",
	);

	const resolvedMsg = await exportRefusal(
		{ OffscreenCanvas: FakeOffscreenCanvas },
		() => Promise.resolve({}),
	);
	assert.equal(
		resolvedMsg,
		"Failed to execute 'convertToBlob' on 'OffscreenCanvas': A tainted OffscreenCanvas may not be exported.",
	);
});

test('stampHolders: hold, othersHold, overflow past MOST=16, and pagehide/pageshow lifecycle', async () => {
	const listeners = new Map();
	const origAdd = EventTarget.prototype.addEventListener;
	EventTarget.prototype.addEventListener = function (type, fn) {
		listeners.set(type, fn);
	};
	try {
		const { hold, othersHold, onLeave } = await loadModules();
		const backing = new Map();
		const store = {
			storage: backing,
			getItem(k) {
				return backing.get(k) ?? null;
			},
			setItem(k, v) {
				backing.set(k, v);
			},
			removeItem(k) {
				backing.delete(k);
			},
		};

		let dropped = 0;
		onLeave(() => {
			dropped++;
		});
		assert.equal(typeof listeners.get('pagehide'), 'function');
		assert.equal(typeof listeners.get('pageshow'), 'function');

		// Empty list -> no other holder.
		assert.equal(othersHold(store, 'jar'), false);

		// Self holds only -> othersHold still false.
		assert.equal(hold(store, 'jar'), true);
		assert.equal(othersHold(store, 'jar'), false);

		// Another realm joins -> othersHold true.
		const key = '$stomp$held:jar';
		backing.set(key, `${backing.get(key)} other1`);
		assert.equal(othersHold(store, 'jar'), true);

		// Overflow past MOST (16) flips list to '*'.
		backing.set(
			'$stomp$held:many',
			Array.from({ length: 16 }, (_, i) => `r${i}`).join(' '),
		);
		assert.equal(hold(store, 'many'), true);
		assert.equal(backing.get('$stomp$held:many'), '*');
		assert.equal(othersHold(store, 'many'), true);

		// pagehide removes self, calls drop(), keeps other1, and blocks new hold() until pageshow.
		listeners.get('pagehide')();
		assert.equal(dropped, 1);
		assert.equal(backing.get(key), 'other1');
		assert.equal(backing.get('$stomp$held:many'), '*');
		assert.equal(hold(store, 'jar'), false);

		// pageshow allows holding again.
		listeners.get('pageshow')();
		assert.equal(hold(store, 'jar'), true);
	} finally {
		EventTarget.prototype.addEventListener = origAdd;
	}
});
