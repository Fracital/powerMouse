import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { installWorkerPlatformApis } from './src/vdom/WorkerPlatformApis.ts';
				export { VirtualMessagePort } from './src/realm/mdnIndexedDbAndWorkers.ts';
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

test('NativeNestedWorkerWrapper unwraps WorkerOffscreenCanvas in payload and transfer list', async () => {
	const mod = await loadBundle();
	const posted = [];

	class MockNativeWorker {
		constructor() {
			this.onmessage = null;
			this.onmessageerror = null;
			this.onerror = null;
		}
		postMessage(data, transfer) {
			posted.push({ data, transfer });
		}
		terminate() {}
	}

	await withMockedNestedWorkerGlobals(MockNativeWorker, async () => {
		const target = {};
		const blobUrl = 'blob:https://eaglercraft.com/offscreen-worker';
		const blob = new Blob(['self.onmessage = () => {};'], {
			type: 'text/javascript',
		});
		const handle = mod.installWorkerPlatformApis(target, {
			url: 'https://eaglercraft.com/',
			origin: 'https://eaglercraft.com',
			resolveBlobUrl: (u) => (u === blobUrl ? blob : undefined),
		});

		const worker = new target.Worker(blobUrl);
		const nativeCanvas = { __nativeOffscreen: true, width: 800, height: 600 };
		const offscreenWrapper = {
			width: 800,
			height: 600,
			getNativeOffscreen: () => nativeCanvas,
		};
		const nullOffscreenWrapper = {
			width: 100,
			height: 100,
			getNativeOffscreen: () => null,
		};
		const htmlCanvasWrapper = {
			tagName: 'CANVAS',
			getNativeOffscreen: () => ({ __shouldNotUnwrap: true }),
		};

		worker.postMessage(
			{
				canvas: offscreenWrapper,
				nested: [offscreenWrapper],
				fallback: nullOffscreenWrapper,
				html: htmlCanvasWrapper,
			},
			[offscreenWrapper, nullOffscreenWrapper],
		);

		assert.equal(posted.length, 1);
		assert.equal(posted[0].data.canvas, nativeCanvas);
		assert.equal(posted[0].data.nested[0], nativeCanvas);
		assert.equal(posted[0].data.fallback, nullOffscreenWrapper);
		assert.equal(posted[0].data.html, htmlCanvasWrapper);
		assert.deepEqual(posted[0].transfer, [nativeCanvas]);

		worker.terminate();
		handle.dispose();
	});
});

test('NativeNestedWorkerWrapper.onmessage bridges ev.ports to VirtualMessagePorts', async () => {
	const mod = await loadBundle();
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

	await withMockedNestedWorkerGlobals(MockNativeWorker, async () => {
		const target = {};
		const blobUrl = 'blob:https://eaglercraft.com/ports-worker';
		const blob = new Blob(['self.onmessage = () => {};'], {
			type: 'text/javascript',
		});
		const handle = mod.installWorkerPlatformApis(target, {
			url: 'https://eaglercraft.com/',
			origin: 'https://eaglercraft.com',
			resolveBlobUrl: (u) => (u === blobUrl ? blob : undefined),
		});

		const worker = new target.Worker(blobUrl);
		const events = [];
		worker.onmessage = (ev) => {
			events.push(ev);
		};

		const nativeCh = new MessageChannel();
		const sharedCh = new MessageChannel();
		lastWorker.onmessage({
			data: { port: sharedCh.port2 },
			origin: '',
			lastEventId: 'evt-1',
			ports: [nativeCh.port2, sharedCh.port2],
		});

		assert.equal(events.length, 1);
		assert.equal(events[0].ports.length, 2);
		assert.ok(events[0].ports[0] instanceof mod.VirtualMessagePort);
		assert.ok(events[0].ports[1] instanceof mod.VirtualMessagePort);
		assert.equal(events[0].ports[1], events[0].data.port);

		const got = new Promise((resolve) => {
			nativeCh.port1.onmessage = (ev) => resolve(ev.data);
		});
		events[0].ports[0].postMessage({ hello: 'from-virtual-ev-port' });
		assert.deepEqual(await got, { hello: 'from-virtual-ev-port' });

		nativeCh.port1.close();
		sharedCh.port1.close();
		worker.terminate();
		handle.dispose();
	});
});

test('bridgeVirtualPortToNative does not re-transfer an already transferred native port', async () => {
	const mod = await loadBundle();
	const posted = [];

	class MockNativeWorker {
		constructor() {
			this.onmessage = null;
			this.onmessageerror = null;
			this.onerror = null;
		}
		postMessage(data, transfer) {
			posted.push({ data, transfer });
		}
		terminate() {}
	}

	await withMockedNestedWorkerGlobals(MockNativeWorker, async () => {
		const target = {};
		const blobUrl = 'blob:https://eaglercraft.com/neutered-port-worker';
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

		worker.postMessage({ first: true, port: ch.port2 }, [ch.port2]);
		assert.equal(posted.length, 1);
		assert.equal(posted[0].transfer.length, 1);
		const firstBridgedPort = posted[0].transfer[0];
		assert.ok(firstBridgedPort instanceof MessagePort);

		// Re-sending the same VirtualMessagePort in data or transfer must not push
		// the already-transferred (neutered) native MessagePort again.
		worker.postMessage({ second: true, port: ch.port2 }, [ch.port2]);
		assert.equal(posted.length, 2);
		assert.equal(posted[1].data.port, firstBridgedPort);
		assert.equal(posted[1].transfer, undefined);

		firstBridgedPort.close();
		worker.terminate();
		handle.dispose();
	});
});
