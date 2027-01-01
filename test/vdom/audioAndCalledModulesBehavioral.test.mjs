import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as AudioModule } from './src/inject/dom/modules/Audio.ts';
				export { default as CalledModule } from './src/inject/dom/modules/Called.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		plugins: [
			{
				name: 'stub-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/\.\.\/modules\/Proxy$/ }, () => ({
						path: 'proxy-stub',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\.\/Client$/ }, () => ({
						path: 'client-stub',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\.\/deferred$/ }, () => ({
						path: 'deferred-stub',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /^proxy-stub$/, namespace: 'stub' }, () => ({
						contents: `export default class ProxyModule {}`,
						loader: 'js',
					}));
					build.onLoad({ filter: /^client-stub$/, namespace: 'stub' }, () => ({
						contents: `export default class DocumentClient {}`,
						loader: 'js',
					}));
					build.onLoad(
						{ filter: /^deferred-stub$/, namespace: 'stub' },
						() => ({
							contents: `
							export const deferred = (name) => (client) => {
								client.deferredCalls.push(name);
							};
						`,
							loader: 'js',
						}),
					);
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('AudioModule constructs empty native Audio, coerces src via HTMLMediaElement setter, and preserves HTMLAudioElement constructor', async () => {
	const { AudioModule } = await loadModules();
	const ctorArgs = [];
	const srcWrites = [];

	class FakeHTMLMediaElement {}
	Object.defineProperty(FakeHTMLMediaElement.prototype, 'src', {
		configurable: true,
		get() {
			return this._src ?? '';
		},
		set(value) {
			srcWrites.push([this, value]);
			this._src = value;
		},
	});
	class FakeHTMLAudioElement extends FakeHTMLMediaElement {}
	class FakeAudio extends FakeHTMLAudioElement {
		constructor(...args) {
			super();
			ctorArgs.push(args);
		}
	}

	const proxyModule = {
		wrapFunction(target, handler) {
			return new Proxy(target, {
				construct(t, args, newTarget) {
					return handler(t, undefined, args, newTarget);
				},
			});
		},
	};
	const global = {
		HTMLMediaElement: FakeHTMLMediaElement,
		HTMLAudioElement: FakeHTMLAudioElement,
		Audio: FakeAudio,
	};
	const client = {
		global,
		getModule: () => proxyModule,
	};

	new AudioModule(client).apply();

	// Constructor descriptor on HTMLAudioElement.prototype remains FakeHTMLAudioElement.
	assert.equal(
		Reflect.getOwnPropertyDescriptor(
			global.HTMLAudioElement.prototype,
			'constructor',
		).value,
		FakeHTMLAudioElement,
	);

	// No arg and undefined skip src setter.
	const a0 = new global.Audio();
	const a1 = new global.Audio(undefined);
	assert.equal(a0 instanceof FakeAudio, true);
	assert.equal(a1 instanceof FakeAudio, true);
	assert.deepEqual(ctorArgs, [[], []]);
	assert.equal(srcWrites.length, 0);

	// String, object with toString(), and empty string all route through src setter.
	const a2 = new global.Audio('blob:https://example.com/1');
	const a3 = new global.Audio({
		toString: () => 'https://example.com/clip.mp3',
	});
	const a4 = new global.Audio('');
	assert.deepEqual(ctorArgs, [[], [], [], [], []]);
	assert.deepEqual(
		srcWrites.map(([, v]) => v),
		['blob:https://example.com/1', 'https://example.com/clip.mp3', ''],
	);
	assert.equal(srcWrites[0][0], a2);
	assert.equal(srcWrites[1][0], a3);
	assert.equal(srcWrites[2][0], a4);
});

test('CalledModule invokes deferred calledHooks with its client', async () => {
	const { CalledModule } = await loadModules();
	const client = { deferredCalls: [] };
	new CalledModule(client).apply();
	assert.deepEqual(client.deferredCalls, ['calledHooks']);
});
