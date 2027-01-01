import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const out = await esbuild.build({
		stdin: {
			contents: `
				export { default as MediaSessionModule } from './src/inject/dom/modules/MediaSession';
				export { default as MediaEncryptedModule } from './src/inject/dom/modules/MediaEncrypted';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
		plugins: [
			{
				name: 'stubs',
				setup(build) {
					build.onResolve({ filter: /inject\/Module$/ }, () => ({
						path: 'Module',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /modules\/Proxy$/ }, () => ({
						path: 'Proxy',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /ownCollections$/ }, () => ({
						path: 'ownCollections',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /CanvasTaint$/ }, () => ({
						path: 'CanvasTaint',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /deferred$/ }, () => ({
						path: 'deferred',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Module:
								'export default class Module { constructor(c) { this.client = c; } }',
							Proxy: 'export default class ProxyModule {}',
							ownCollections: 'export class LazyWeakMap extends WeakMap {}',
							CanvasTaint: 'export default class CanvasTaintModule {}',
							deferred: `
								export function deferred(name) {
									return globalThis.__testDeferred(name);
								}
							`,
						};
						return { loader: 'js', contents: defs[args.path] };
					});
				},
			},
		],
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

function makeProxyModule() {
	return {
		wrapFunction(fn, handler, construct) {
			if (construct) {
				const wrapped = function (...args) {
					return handler(fn, this, args, new.target);
				};
				wrapped.prototype = fn.prototype;
				return wrapped;
			}
			return function (...args) {
				return handler(fn, this, args);
			};
		},
	};
}

test('MediaSessionModule routes constructor/setter artwork and memoizes artworkView per array', async () => {
	const { MediaSessionModule } = await loadModules();
	const proxyModule = makeProxyModule();

	// Missing MediaMetadata is a no-op.
	assert.doesNotThrow(() =>
		new MediaSessionModule({
			global: {},
			getModule: () => proxyModule,
		}).apply(),
	);

	const deferredCalls = [];
	globalThis.__testDeferred = (name) => {
		deferredCalls.push(name);
		if (name === 'routedArtwork') {
			return (_c, list) =>
				list.map((item) => ({ ...item, src: `/routed${item.src}` }));
		}
		if (name === 'artworkView') {
			return (_c, list) =>
				list.map((item) => ({
					...item,
					src: item.src.replace(/^\/routed/, ''),
				}));
		}
		throw new Error(`unexpected deferred ${name}`);
	};

	try {
		class FakeMediaMetadata {
			constructor(init = {}) {
				this.title = init.title ?? '';
				this._artwork = init.artwork ?? [];
			}
			get artwork() {
				return this._artwork;
			}
			set artwork(v) {
				this._artwork = v;
			}
		}
		const global = { MediaMetadata: FakeMediaMetadata };
		new MediaSessionModule({
			global,
			getModule: () => proxyModule,
		}).apply();

		// Init without artwork never calls deferred.
		const plain = new global.MediaMetadata({ title: 'song' });
		assert.equal(plain.title, 'song');
		assert.equal(deferredCalls.length, 0);

		// Init with artwork routes it and getter memoizes view per underlying array.
		const meta = new global.MediaMetadata({
			title: 'track',
			artwork: [{ src: '/cover.png' }],
		});
		assert.equal(meta._artwork[0].src, '/routed/cover.png');
		const v1 = meta.artwork;
		const v2 = meta.artwork;
		assert.equal(v1, v2);
		assert.equal(v1[0].src, '/cover.png');
		assert.deepEqual(deferredCalls, ['routedArtwork', 'artworkView']);

		// Setter routes new artwork.
		meta.artwork = [{ src: '/next.png' }];
		assert.equal(meta._artwork[0].src, '/routed/next.png');
		assert.equal(meta.artwork[0].src, '/next.png');
	} finally {
		delete globalThis.__testDeferred;
	}
});

test('MediaEncryptedModule hides initData/initDataType only on trusted events for tainting media', async () => {
	const { MediaEncryptedModule } = await loadModules();
	const proxyModule = makeProxyModule();

	class FakeEvent {
		constructor(target, isTrusted) {
			this._target = target;
			this._isTrusted = isTrusted;
		}
		get target() {
			return this._target;
		}
		get isTrusted() {
			return this._isTrusted;
		}
	}
	class FakeMediaEncryptedEvent extends FakeEvent {
		constructor(target, isTrusted, initDataType, initData) {
			super(target, isTrusted);
			this._type = initDataType;
			this._data = initData;
		}
		get initDataType() {
			if (!(this instanceof FakeMediaEncryptedEvent)) {
				throw new TypeError('Illegal invocation');
			}
			return this._type;
		}
		get initData() {
			if (!(this instanceof FakeMediaEncryptedEvent)) {
				throw new TypeError('Illegal invocation');
			}
			return this._data;
		}
	}

	const taintingEl = { id: 'taint' };
	const cleanEl = { id: 'clean' };
	const taintModule = {
		taints: (el, hasData) => el === taintingEl && hasData === true,
	};
	const global = {
		Event: FakeEvent,
		MediaEncryptedEvent: FakeMediaEncryptedEvent,
		ArrayBuffer,
	};
	new MediaEncryptedModule({
		global,
		getModule: (mod) =>
			mod?.name === 'CanvasTaintModule' ? taintModule : proxyModule,
	}).apply();

	const secret = new Uint8Array([1, 2, 3, 4]).buffer;

	const untrusted = new FakeMediaEncryptedEvent(
		taintingEl,
		false,
		'cenc',
		secret,
	);
	assert.equal(untrusted.initDataType, 'cenc');
	assert.equal(untrusted.initData, secret);

	const clean = new FakeMediaEncryptedEvent(cleanEl, true, 'cenc', secret);
	assert.equal(clean.initDataType, 'cenc');
	assert.equal(clean.initData, secret);

	const hidden = new FakeMediaEncryptedEvent(taintingEl, true, 'cenc', secret);
	assert.equal(hidden.initDataType, '');
	const buf1 = hidden.initData;
	const buf2 = hidden.initData;
	assert.equal(buf1.byteLength, 0);
	assert.equal(buf1, buf2);

	const badGet = Reflect.getOwnPropertyDescriptor(
		FakeMediaEncryptedEvent.prototype,
		'initDataType',
	).get;
	assert.throws(() => badGet.call({}), TypeError);
});
