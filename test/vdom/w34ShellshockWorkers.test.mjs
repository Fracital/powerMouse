import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					installWorkerPlatformApis,
					discoverModuleWorkerDependencies,
					rewriteModuleWorkerSpecifiers,
				} from './src/vdom/WorkerPlatformApis.ts';
				export {
					VirtualWorker,
					VirtualMessagePort,
				} from './src/realm/mdnIndexedDbAndWorkers.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${b64}`);
}

function withMockedNestedWorkerGlobals(WorkerImpl, fn) {
	class MockWorkerGlobalScope {}
	const createdBlobs = new Map();
	const revokedUrls = [];
	const prev = {
		Worker: globalThis.Worker,
		WorkerGlobalScope: globalThis.WorkerGlobalScope,
		self: globalThis.self,
		createObjectURL: URL.createObjectURL,
		revokeObjectURL: URL.revokeObjectURL,
		ErrorEvent: globalThis.ErrorEvent,
		MessageEvent: globalThis.MessageEvent,
	};
	globalThis.Worker = WorkerImpl;
	globalThis.WorkerGlobalScope = MockWorkerGlobalScope;
	globalThis.self = new MockWorkerGlobalScope();
	let blobSeq = 0;
	URL.createObjectURL = (blob) => {
		const url = `blob:https://stomp.test/w34-${++blobSeq}`;
		createdBlobs.set(url, blob);
		return url;
	};
	URL.revokeObjectURL = (url) => {
		revokedUrls.push(url);
		createdBlobs.delete(url);
	};
	if (typeof globalThis.ErrorEvent !== 'function') {
		globalThis.ErrorEvent = class ErrorEvent extends Event {
			constructor(type, init = {}) {
				super(type);
				this.message = init.message ?? '';
				this.filename = init.filename ?? '';
				this.lineno = init.lineno ?? 0;
				this.colno = init.colno ?? 0;
				this.error = init.error ?? null;
			}
		};
	}
	return Promise.resolve()
		.then(() => fn({ createdBlobs, revokedUrls }))
		.finally(() => {
			globalThis.Worker = prev.Worker;
			globalThis.WorkerGlobalScope = prev.WorkerGlobalScope;
			globalThis.self = prev.self;
			URL.createObjectURL = prev.createObjectURL;
			URL.revokeObjectURL = prev.revokeObjectURL;
			globalThis.ErrorEvent = prev.ErrorEvent;
			globalThis.MessageEvent = prev.MessageEvent;
		});
}

function flushMicrotasks(turns = 10) {
	let p = Promise.resolve();
	for (let i = 0; i < turns; i++) {
		p = p.then(() => undefined);
	}
	return p;
}

test('VirtualWorker.postMessage preserves OffscreenCanvas instances instead of stripping them to {}', async () => {
	const mod = await loadBundle();
	const received = [];

	class FakeOffscreenCanvas {
		constructor(w, h) {
			this.width = w;
			this.height = h;
		}
		get [Symbol.toStringTag]() {
			return 'OffscreenCanvas';
		}
	}

	const offscreen = new FakeOffscreenCanvas(1280, 720);
	assert.equal(
		Object.prototype.toString.call(offscreen),
		'[object OffscreenCanvas]',
	);

	const worker = new mod.VirtualWorker(
		'https://shellshock.io/rust/worker.js?v=1',
		{
			origin: 'https://shellshock.io',
			executor(ctx) {
				ctx.onMessage((data) => {
					received.push(data);
				});
			},
		},
	);

	worker.postMessage(['init', { canvas: offscreen }, offscreen], [offscreen]);
	await flushMicrotasks();

	assert.equal(received.length, 1);
	assert.equal(received[0][0], 'init');
	assert.equal(received[0][1].canvas, offscreen);
	assert.equal(received[0][2], offscreen);
	assert.equal(received[0][2].width, 1280);
	assert.equal(received[0][2].height, 720);

	worker.terminate();
});

test('ScopedWorker routes same-origin HTTP(S) type:module workers to NativeNestedWorkerWrapper with OffscreenCanvas transfer, dependency blob rewriting, and queued postMessage', async () => {
	const mod = await loadBundle();
	const spawned = [];
	const fetchedUrls = [];

	class MockNativeWorker {
		constructor(url, opts) {
			this.url = url;
			this.opts = opts;
			this.onmessage = null;
			this.onmessageerror = null;
			this.onerror = null;
			this.posted = [];
			this.terminated = false;
			spawned.push(this);
		}
		postMessage(data, transfer) {
			this.posted.push({ data, transfer });
		}
		terminate() {
			this.terminated = true;
		}
	}

	const moduleSources = new Map([
		[
			'https://shellshock.io/rust/worker.js?v=42',
			`import init, { start } from './pkg/shellshock.js';
export * from './helpers.js';
const wasmUrl = new URL('./pkg/shellshock_bg.wasm', import.meta.url);
self.onmessage = (ev) => start(ev.data, wasmUrl);`,
		],
		[
			'https://shellshock.io/rust/pkg/shellshock.js',
			`const meta = import.meta.url;
export default async function init() { return meta; }
export function start() {}`,
		],
		[
			'https://shellshock.io/rust/helpers.js',
			`export const helperReady = true;`,
		],
	]);

	await withMockedNestedWorkerGlobals(
		MockNativeWorker,
		async ({ createdBlobs, revokedUrls }) => {
			const target = {};
			const handle = mod.installWorkerPlatformApis(target, {
				url: 'https://shellshock.io/',
				origin: 'https://shellshock.io',
				fetchFn: async (u) => {
					const href = String(u);
					fetchedUrls.push(href);
					const src = moduleSources.get(href);
					if (!src) return new Response('not found', { status: 404 });
					return new Response(src, {
						status: 200,
						headers: { 'content-type': 'application/javascript' },
					});
				},
			});

			const worker = new target.Worker(
				'https://shellshock.io/rust/worker.js?v=42',
				{ type: 'module', name: 'rust-renderer' },
			);

			// Immediately postMessage (before async script load completes) with a
			// WorkerOffscreenCanvas-like wrapper, matching shellshock.io's pattern.
			const nativeOffscreen = {
				__nativeOffscreen: true,
				width: 1920,
				height: 1080,
			};
			const offscreenWrapper = {
				width: 1920,
				height: 1080,
				getNativeOffscreen: () => nativeOffscreen,
			};
			worker.postMessage(['boot', offscreenWrapper], [offscreenWrapper]);

			await flushMicrotasks(20);

			assert.equal(spawned.length, 1);
			assert.deepEqual(spawned[0].opts, {
				type: 'module',
				name: 'rust-renderer',
			});
			assert.deepEqual(fetchedUrls.sort(), [
				'https://shellshock.io/rust/helpers.js',
				'https://shellshock.io/rust/pkg/shellshock.js',
				'https://shellshock.io/rust/worker.js?v=42',
			]);

			// Entry blob must include fetch shim, rewritten blob: dependency imports,
			// and literal import.meta.url pointing to the real HTTP(S) module URL.
			const entryBlob = createdBlobs.get(spawned[0].url);
			assert.ok(entryBlob instanceof Blob);
			const entryText = await entryBlob.text();
			assert.ok(entryText.includes('__stomp_vdom_fetch_port__'));
			assert.ok(
				entryText.includes('"https://shellshock.io/rust/worker.js?v=42"'),
			);
			assert.ok(!entryText.includes("'./pkg/shellshock.js'"));
			assert.ok(!entryText.includes("'./helpers.js'"));
			assert.ok(entryText.includes('blob:https://stomp.test/w34-'));

			// First posted message is the fetch proxy init port; second is the queued
			// shellshock.io message with the unwrapped native OffscreenCanvas in both
			// payload and transfer list.
			assert.equal(spawned[0].posted.length, 2);
			assert.equal(spawned[0].posted[0].data.__stomp_vdom_fetch_port__, true);
			assert.equal(spawned[0].posted[1].data[0], 'boot');
			assert.equal(spawned[0].posted[1].data[1], nativeOffscreen);
			assert.deepEqual(spawned[0].posted[1].transfer, [nativeOffscreen]);

			// Closing proxy port and terminating must revoke all created blob URLs
			// (entry + dependencies).
			spawned[0].posted[0].transfer[0].close();
			worker.terminate();
			assert.equal(spawned[0].terminated, true);
			assert.equal(revokedUrls.length, 3);
			handle.dispose();
		},
	);
});

test('ScopedWorker enforces same-origin SecurityError for cross-origin HTTP(S) module workers', async () => {
	const mod = await loadBundle();
	const spawned = [];

	class MockNativeWorker {
		constructor() {
			spawned.push(this);
		}
		postMessage() {}
		terminate() {}
	}

	await withMockedNestedWorkerGlobals(MockNativeWorker, async () => {
		const target = {};
		const handle = mod.installWorkerPlatformApis(target, {
			url: 'https://shellshock.io/',
			origin: 'https://shellshock.io',
			fetchFn: async () => new Response('export const x = 1;', { status: 200 }),
		});

		assert.throws(
			() =>
				new target.Worker('https://evil.example/worker.js', {
					type: 'module',
				}),
			(err) => err && err.name === 'SecurityError',
		);
		assert.equal(spawned.length, 0);
		handle.dispose();
	});
});

test('ScopedWorker emits error event cleanly when HTTP(S) module worker fetch fails and does not crash', async () => {
	const mod = await loadBundle();
	const spawned = [];

	class MockNativeWorker {
		constructor() {
			spawned.push(this);
		}
		postMessage() {}
		terminate() {}
	}

	await withMockedNestedWorkerGlobals(MockNativeWorker, async () => {
		const target = {};
		const handle = mod.installWorkerPlatformApis(target, {
			url: 'https://shellshock.io/',
			origin: 'https://shellshock.io',
			fetchFn: async () => new Response('missing', { status: 404 }),
		});

		const worker = new target.Worker('https://shellshock.io/rust/missing.js', {
			type: 'module',
		});
		const errors = [];
		worker.onerror = (ev) => {
			errors.push(ev);
		};

		await flushMicrotasks(20);
		assert.equal(spawned.length, 0);
		assert.equal(errors.length, 1);
		assert.match(errors[0].message, /404/);

		worker.terminate();
		handle.dispose();
	});
});

test('ScopedWorker falls back to VirtualWorker for HTTP(S) module workers when native nested Worker is unavailable', async () => {
	const mod = await loadBundle();
	const target = {};
	const handle = mod.installWorkerPlatformApis(target, {
		url: 'https://shellshock.io/',
		origin: 'https://shellshock.io',
		scriptLoader: async () => 'self.onmessage = () => {};',
	});

	const worker = new target.Worker('https://shellshock.io/rust/worker.js', {
		type: 'module',
	});
	assert.ok(worker instanceof mod.VirtualWorker);
	worker.terminate();
	handle.dispose();
});

test('discoverModuleWorkerDependencies & rewriteModuleWorkerSpecifiers handle static, side-effect, dynamic imports and import.meta.url', async () => {
	const mod = await loadBundle();
	const src = `
		import a from './a.js';
		import './side.js';
		export { b } from "../shared/b.js";
		const dyn = import('./dyn.js');
		const u = new URL('./data.wasm', import.meta.url);
	`;
	const base = 'https://shellshock.io/rust/worker.js';
	const deps = mod.discoverModuleWorkerDependencies(src, base);
	assert.deepEqual(deps, [
		'https://shellshock.io/rust/a.js',
		'https://shellshock.io/shared/b.js',
		'https://shellshock.io/rust/side.js',
		'https://shellshock.io/rust/dyn.js',
	]);

	const rewritten = mod.rewriteModuleWorkerSpecifiers(src, base, (spec) => {
		if (spec === './a.js') return 'blob:https://stomp.test/a';
		return null;
	});
	assert.ok(rewritten.includes("import a from 'blob:https://stomp.test/a';"));
	assert.ok(rewritten.includes('"https://shellshock.io/rust/worker.js"'));
});
