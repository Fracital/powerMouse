import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { installWorkerPlatformApis, VirtualMessageChannel } from './src/vdom/WorkerPlatformApis.ts';
				export { VirtualWorker, VirtualMessagePort, createVirtualMessageChannel } from './src/realm/mdnIndexedDbAndWorkers.ts';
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
	URL.createObjectURL = () => `blob:https://stomp.test/mock-${++blobSeq}`;
	URL.revokeObjectURL = () => {};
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
		.then(fn)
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

test('NativeNestedWorkerWrapper bridges nested/cyclic VirtualMessagePorts bidirectionally', async () => {
	const mod = await loadBundle();
	const posted = [];
	let lastWorker = null;

	class MockNativeWorker {
		constructor(url, opts) {
			this.url = url;
			this.opts = opts;
			this.onmessage = null;
			this.onmessageerror = null;
			this.onerror = null;
			this.terminated = false;
			// eslint-disable-next-line @typescript-eslint/no-this-alias
			lastWorker = this;
		}
		postMessage(data, transfer) {
			posted.push({ data, transfer });
		}
		terminate() {
			this.terminated = true;
		}
	}

	await withMockedNestedWorkerGlobals(MockNativeWorker, async () => {
		const target = {};
		const blobUrl = 'blob:https://eaglercraft.com/worker-1';
		const blob = new Blob(['self.onmessage = () => {};'], {
			type: 'text/javascript',
		});
		const handle = mod.installWorkerPlatformApis(target, {
			url: 'https://eaglercraft.com/',
			origin: 'https://eaglercraft.com',
			resolveBlobUrl: (u) => (u === blobUrl ? blob : undefined),
		});

		const worker = new target.Worker(blobUrl);
		const ch = new target.MessageChannel();
		const payload = { cfg: { ports: [ch.port2] } };
		payload.self = payload;

		worker.postMessage(payload, [ch.port2]);

		assert.equal(posted.length, 1);
		assert.equal(posted[0].data.self, posted[0].data);
		const bridgedPort = posted[0].data.cfg.ports[0];
		assert.ok(bridgedPort instanceof MessagePort);
		assert.ok(posted[0].transfer.includes(bridgedPort));
		assert.equal(posted[0].transfer.length, 1);

		// Test forwarding from virtual port -> native port.
		const receivedOnNative = [];
		const waitNative = new Promise((resolve) => {
			bridgedPort.onmessage = (ev) => {
				receivedOnNative.push(ev.data);
				resolve();
			};
		});
		bridgedPort.start();
		// Wait for bridged port channel to receive via vPort.
		const workerSide = new mod.VirtualMessageChannel();
		assert.ok(workerSide.port1 instanceof mod.VirtualMessagePort);

		// Forward message from ch.port1 -> ch.port2 -> bridged ch.port1 -> bridgedPort.
		// Note: ch.port1 is connected to ch.port2, and in Node MessageChannel the transferred
		// port is the *other* end (ch.port2), so messages sent to bridgedPort arrive on our
		// internal ch.port1. Test that by calling lastWorker.onmessage with a native MessagePort!
		const nativeReplyCh = new MessageChannel();
		const receivedOnGuest = [];
		worker.onmessage = (ev) => {
			receivedOnGuest.push(ev.data);
		};
		lastWorker.onmessage({
			data: { nested: { port: nativeReplyCh.port2 } },
			origin: '',
			lastEventId: '',
			ports: [],
		});
		assert.equal(receivedOnGuest.length, 1);
		assert.ok(receivedOnGuest[0].nested.port instanceof mod.VirtualMessagePort);

		// Test forwarding from guest VirtualMessagePort -> native port.
		const gotFromGuest = new Promise((resolve) => {
			nativeReplyCh.port1.onmessage = (ev) => resolve(ev.data);
		});
		receivedOnGuest[0].nested.port.postMessage({ ping: 42 });
		assert.deepEqual(await gotFromGuest, { ping: 42 });

		// Also silence unused waitNative / receivedOnNative.
		bridgedPort.close();
		nativeReplyCh.port1.close();
		void waitNative;
		void receivedOnNative;

		worker.terminate();
		handle.dispose();
	});
});

test('NativeNestedWorkerWrapper logs unhandled errors and suppresses handled errors', async () => {
	const mod = await loadBundle();
	const errors = [];
	const origConsoleError = console.error;
	console.error = (...args) => {
		errors.push(args);
	};

	let lastWorker = null;
	class MockNativeWorker {
		constructor() {
			this.onmessage = null;
			this.onmessageerror = null;
			this.onerror = null;
			// eslint-disable-next-line @typescript-eslint/no-this-alias
			lastWorker = this;
		}
		postMessage() {}
		terminate() {}
	}

	try {
		await withMockedNestedWorkerGlobals(MockNativeWorker, async () => {
			const target = {};
			const blobUrl = 'blob:https://eaglercraft.com/err-worker';
			const blob = new Blob(['throw new Error("boom");'], {
				type: 'text/javascript',
			});
			const handle = mod.installWorkerPlatformApis(target, {
				url: 'https://eaglercraft.com/',
				origin: 'https://eaglercraft.com',
				resolveBlobUrl: (u) => (u === blobUrl ? blob : undefined),
			});

			const worker = new target.Worker(blobUrl);
			lastWorker.onerror({
				message: 'Uncaught boom',
				filename: blobUrl,
				lineno: 1,
				colno: 1,
				error: new Error('boom'),
			});
			assert.equal(errors.length, 1);
			assert.match(String(errors[0][0]), /unhandled worker error/i);

			errors.length = 0;
			worker.addEventListener('error', () => {});
			lastWorker.onerror({
				message: 'Handled boom',
				filename: blobUrl,
				lineno: 1,
				colno: 1,
				error: new Error('handled'),
			});
			assert.equal(errors.length, 0);

			worker.terminate();
			handle.dispose();
		});
	} finally {
		console.error = origConsoleError;
	}
});

test('ScopedWorker logs fallback error when native nested Worker constructor throws', async () => {
	const mod = await loadBundle();
	const errors = [];
	const origConsoleError = console.error;
	console.error = (...args) => {
		errors.push(args);
	};

	class ThrowingNativeWorker {
		constructor() {
			throw new Error('blocked by CSP');
		}
	}

	try {
		await withMockedNestedWorkerGlobals(ThrowingNativeWorker, async () => {
			const target = {};
			const blobUrl = 'blob:https://eaglercraft.com/fallback-worker';
			const blob = new Blob(
				['self.onmessage = (e) => self.postMessage(e.data);'],
				{
					type: 'text/javascript',
				},
			);
			const handle = mod.installWorkerPlatformApis(target, {
				url: 'https://eaglercraft.com/',
				origin: 'https://eaglercraft.com',
				resolveBlobUrl: (u) => (u === blobUrl ? blob : undefined),
			});

			const worker = new target.Worker(blobUrl);
			assert.ok(worker instanceof mod.VirtualWorker);
			assert.equal(errors.length, 1);
			assert.match(String(errors[0][0]), /falling back to VirtualWorker/i);

			worker.terminate();
			handle.dispose();
		});
	} finally {
		console.error = origConsoleError;
	}
});

test('VirtualWorker (StompRealm) preserves WASM, Blob, SharedArrayBuffer, SAB view, and VirtualMessagePort', async () => {
	const mod = await loadBundle();
	const wasmBytes = new Uint8Array([
		0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
	]);
	const wasmModule = await WebAssembly.compile(wasmBytes);
	const blob = new Blob(['hello'], { type: 'text/plain' });
	const sab = new SharedArrayBuffer(16);
	const sabView = new Int32Array(sab);
	sabView[0] = 12345;
	const ch = mod.createVirtualMessageChannel();

	const worker = new mod.VirtualWorker('https://eaglercraft.com/echo.js', {
		origin: 'https://eaglercraft.com',
		scriptSource: `
			self.onmessage = function(ev) {
				self.postMessage(ev.data);
			};
		`,
	});

	const reply = await new Promise((resolve, reject) => {
		worker.onmessage = (ev) => resolve(ev.data);
		worker.onerror = (ev) => reject(ev.error || new Error(ev.message));
		worker.postMessage(
			{
				wasmModule,
				blob,
				sab,
				sabView,
				port: ch.port2,
			},
			[ch.port2],
		);
	});

	assert.equal(reply.wasmModule instanceof WebAssembly.Module, true);
	assert.equal(reply.blob instanceof Blob, true);
	assert.equal(reply.sab instanceof SharedArrayBuffer, true);
	assert.equal(reply.sab, sab);
	assert.equal(reply.sabView.buffer, sab);
	assert.equal(reply.sabView[0], 12345);
	assert.equal(reply.port, ch.port2);

	worker.terminate();
});

test('VirtualNavigation emits onUrlChange for push/replace and skips reload', async () => {
	const mod = await loadBundle();
	const calls = [];
	const target = {};
	const handle = mod.installWorkerPlatformApis(target, {
		url: 'https://www.youtube.com/',
		origin: 'https://www.youtube.com',
		onUrlChange: (url, opts) => {
			calls.push({ url, opts });
		},
	});

	await target.navigation.navigate('/shorts/abc').committed;
	await target.navigation.navigate('/shorts/def', { history: 'replace' })
		.committed;
	await target.navigation.reload().committed;

	assert.deepEqual(calls, [
		{ url: 'https://www.youtube.com/shorts/abc', opts: { replace: false } },
		{ url: 'https://www.youtube.com/shorts/def', opts: { replace: true } },
	]);

	handle.dispose();
});
