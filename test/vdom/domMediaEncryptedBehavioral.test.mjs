import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const built = await esbuild.build({
		stdin: {
			contents: `
				export { default as MediaEncryptedModule } from './src/inject/dom/modules/MediaEncrypted.ts';
				export { default as WebAssemblyPolicyModule } from './src/inject/dom/modules/WebAssemblyPolicy.ts';
			`,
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
				name: 'stub-mod-deps',
				setup(build) {
					const stubs = new Map([
						[
							'../../Module',
							`export default class Module { constructor(client) { this.client = client; } }`,
						],
						['../../modules/Proxy', `export default class ProxyModule {}`],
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

test('MediaEncryptedModule hides initDataType and caches empty initData ArrayBuffer only for trusted tainted events', async () => {
	const { MediaEncryptedModule } = await loadModules();

	class FakeEvent {
		constructor(target, isTrusted) {
			this._target = target;
			this.isTrusted = isTrusted;
		}
		get target() {
			return this._target;
		}
	}
	class FakeMediaEncryptedEvent extends FakeEvent {
		constructor(target, isTrusted, type, data) {
			super(target, isTrusted);
			this._type = type;
			this._data = data;
		}
		get initDataType() {
			return this._type;
		}
		get initData() {
			return this._data;
		}
	}

	const calls = [];
	const proxyModule = {
		wrapFunction: (orig, handler) =>
			function (...args) {
				return handler(orig, this, args);
			},
	};
	const canvasTaint = {
		taints: (target, assumeHasData) => {
			calls.push([target, assumeHasData]);
			return Boolean(target?.tainted);
		},
	};
	const client = {
		getModule: (ctor) => {
			if (ctor.name === 'CanvasTaintModule') return canvasTaint;
			return proxyModule;
		},
		global: {
			Event: FakeEvent,
			MediaEncryptedEvent: FakeMediaEncryptedEvent,
			ArrayBuffer,
		},
	};

	new MediaEncryptedModule(client).apply();

	const origBuf = new Uint8Array([1, 2, 3]).buffer;
	// Untrusted event keeps original values without consulting CanvasTaint.
	const untrusted = new FakeMediaEncryptedEvent(
		{ tainted: true },
		false,
		'cenc',
		origBuf,
	);
	assert.equal(untrusted.initDataType, 'cenc');
	assert.equal(untrusted.initData, origBuf);
	assert.equal(calls.length, 0);

	// Trusted same-origin event keeps original values.
	const clean = new FakeMediaEncryptedEvent(
		{ tainted: false },
		true,
		'webm',
		origBuf,
	);
	assert.equal(clean.initDataType, 'webm');
	assert.equal(clean.initData, origBuf);
	assert.deepEqual(calls[0], [{ tainted: false }, true]);

	// Trusted tainted event returns '' and a cached empty ArrayBuffer.
	const tainted = new FakeMediaEncryptedEvent(
		{ tainted: true },
		true,
		'cenc',
		origBuf,
	);
	assert.equal(tainted.initDataType, '');
	const b1 = tainted.initData;
	const b2 = tainted.initData;
	assert.equal(b1.byteLength, 0);
	assert.equal(b1, b2);
});

test('WebAssemblyPolicyModule gates WebAssembly.compile and Module constructor via codeEval', async () => {
	const { WebAssemblyPolicyModule } = await loadModules();
	const calls = [];
	let blocked = false;
	const err = new Error('blocked wasm');
	class FakeModule {
		constructor(bytes) {
			this.bytes = bytes;
		}
	}
	const fakeWasm = {
		compile: async (bytes) => ({ compiled: bytes }),
		Module: FakeModule,
	};
	const client = {
		codeEval: (kind) => {
			calls.push(kind);
			return blocked ? { error: err } : null;
		},
		getModule: () => ({
			wrapFunction: (orig, handler, mode) =>
				mode === 'callable'
					? function (...args) {
							return handler(orig, this, args, new.target ?? orig);
						}
					: function (...args) {
							return handler(orig, this, args);
						},
		}),
		global: {
			WebAssembly: fakeWasm,
			Promise,
		},
	};

	new WebAssemblyPolicyModule(client).apply();

	const okRes = await fakeWasm.compile('bytes-1');
	assert.deepEqual(okRes, { compiled: 'bytes-1' });
	const okMod = new fakeWasm.Module('bytes-2');
	assert.equal(okMod.bytes, 'bytes-2');
	assert.deepEqual(calls, ['wasm-compile', 'wasm-module']);

	blocked = true;
	await assert.rejects(() => fakeWasm.compile('bytes-3'), /blocked wasm/);
	assert.throws(() => new fakeWasm.Module('bytes-4'), /blocked wasm/);
});
