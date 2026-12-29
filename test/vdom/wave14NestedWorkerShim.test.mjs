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
	const createdBlobs = new Map();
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
		const url = `blob:https://stomp.test/mock-${++blobSeq}`;
		createdBlobs.set(url, blob);
		return url;
	};
	URL.revokeObjectURL = (url) => {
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
		.then(() => fn({ createdBlobs }))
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

function createFakeWorkerRealm(nativeFetch) {
	const emitter = new EventTarget();
	let onmessageHandler = null;
	const realm = {
		fetch: nativeFetch,
		addEventListener: emitter.addEventListener.bind(emitter),
		removeEventListener: emitter.removeEventListener.bind(emitter),
		dispatchEvent: emitter.dispatchEvent.bind(emitter),
		get onmessage() {
			return onmessageHandler;
		},
		set onmessage(fn) {
			if (onmessageHandler) {
				emitter.removeEventListener('message', onmessageHandler);
			}
			onmessageHandler = typeof fn === 'function' ? fn : null;
			if (onmessageHandler) {
				emitter.addEventListener('message', onmessageHandler);
			}
		},
	};
	return realm;
}

test('NativeNestedWorkerWrapper proxies relative, POST, Request, and 204 fetches while bypassing data:/blob:', async () => {
	const mod = await loadBundle();
	const fetchCalls = [];
	const nativeFetchCalls = [];
	let lastWorker = null;
	let lastBlob = null;
	let initTransfer = null;

	class MockNativeWorker {
		constructor(url, opts) {
			this.url = url;
			this.opts = opts;
			this.onmessage = null;
			this.onmessageerror = null;
			this.onerror = null;
			this.terminated = false;
			this.initMessages = [];
			// eslint-disable-next-line @typescript-eslint/no-this-alias
			lastWorker = this;
		}
		postMessage(data, transfer) {
			this.initMessages.push({ data, transfer });
			if (data && data.__stomp_vdom_fetch_port__ === true) {
				initTransfer = transfer;
			}
		}
		terminate() {
			this.terminated = true;
		}
	}

	const fetchFn = async (url, init) => {
		fetchCalls.push({ url: String(url), init });
		if (String(url).endsWith('/empty')) {
			return new Response(null, { status: 204, statusText: 'No Content' });
		}
		if (String(url).endsWith('/fail')) {
			throw new Error('upstream boom');
		}
		if (String(url).endsWith('/echo')) {
			const text =
				typeof init?.body === 'string'
					? init.body
					: init?.body instanceof ArrayBuffer
						? new TextDecoder().decode(init.body)
						: '';
			return new Response(JSON.stringify({ method: init?.method, text }), {
				status: 201,
				statusText: 'Created',
				headers: { 'content-type': 'application/json', 'x-echo': 'ok' },
			});
		}
		const bytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d]);
		return new Response(bytes, {
			status: 200,
			statusText: 'OK',
			headers: { 'content-type': 'application/wasm', 'x-custom': 'yes' },
		});
	};

	await withMockedNestedWorkerGlobals(
		MockNativeWorker,
		async ({ createdBlobs }) => {
			const target = {};
			const blobUrl = 'blob:https://eaglercraft.com/worker-fetch-1';
			const guestCode = '/* GUEST_MARKER */';
			const blob = new Blob([guestCode], { type: 'text/javascript' });
			const handle = mod.installWorkerPlatformApis(target, {
				url: 'https://eaglercraft.com/play/',
				origin: 'https://eaglercraft.com',
				fetchFn,
				resolveBlobUrl: (u) => (u === blobUrl ? blob : undefined),
			});

			const worker = new target.Worker(blobUrl);
			lastBlob = createdBlobs.get(lastWorker.url);
			const injectedSource = await lastBlob.text();
			assert.ok(injectedSource.includes('GUEST_MARKER'));
			assert.equal(lastWorker.initMessages.length, 1);
			assert.equal(
				lastWorker.initMessages[0].data.__stomp_vdom_fetch_port__,
				true,
			);
			assert.ok(initTransfer?.[0] instanceof MessagePort);

			// Execute the injected preamble inside a simulated worker realm.
			const guestMessages = [];
			const workerRealm = createFakeWorkerRealm(async (input, init) => {
				nativeFetchCalls.push({ input: String(input), init });
				return new Response('native-ok', { status: 200 });
			});
			const runInWorker = new Function(
				'self',
				'Request',
				'Response',
				'Headers',
				'URL',
				'URLSearchParams',
				'Blob',
				'DOMException',
				injectedSource,
			);
			runInWorker(
				workerRealm,
				Request,
				Response,
				Headers,
				URL,
				URLSearchParams,
				Blob,
				DOMException,
			);
			workerRealm.addEventListener('message', (ev) => {
				guestMessages.push(ev.data);
			});
			workerRealm.onmessage = (ev) => {
				guestMessages.push({ onmessage: ev.data });
			};

			// Calling fetch BEFORE init message arrives must queue and resolve once port arrives.
			const queuedFetchPromise = workerRealm.fetch('./assets/client.wasm');

			// Deliver the internal init message with the transferred MessagePort.
			const initEvent = new Event('message');
			Object.defineProperty(initEvent, 'data', {
				value: lastWorker.initMessages[0].data,
			});
			Object.defineProperty(initEvent, 'ports', {
				value: [initTransfer[0]],
			});
			workerRealm.dispatchEvent(initEvent);

			// Guest listeners must NOT have seen the internal init message.
			assert.equal(guestMessages.length, 0);

			const wasmRes = await queuedFetchPromise;
			assert.equal(wasmRes.status, 200);
			assert.equal(wasmRes.ok, true);
			assert.equal(
				wasmRes.url,
				'https://eaglercraft.com/play/assets/client.wasm',
			);
			assert.equal(wasmRes.headers.get('x-custom'), 'yes');
			assert.deepEqual(
				Array.from(new Uint8Array(await wasmRes.arrayBuffer())),
				[0x00, 0x61, 0x73, 0x6d],
			);

			// Guest messages after init must still be delivered normally.
			const guestEvent = new Event('message');
			Object.defineProperty(guestEvent, 'data', { value: { hello: 'world' } });
			workerRealm.dispatchEvent(guestEvent);
			assert.deepEqual(guestMessages, [
				{ hello: 'world' },
				{ onmessage: { hello: 'world' } },
			]);

			// POST via Request object.
			const req = new Request('https://eaglercraft.com/api/echo', {
				method: 'POST',
				headers: { 'x-req': '1' },
				body: 'ping-body',
			});
			const echoRes = await workerRealm.fetch(req);
			assert.equal(echoRes.status, 201);
			assert.equal(echoRes.headers.get('x-echo'), 'ok');
			assert.deepEqual(await echoRes.json(), {
				method: 'POST',
				text: 'ping-body',
			});

			// 204 No Content must not throw on null body.
			const emptyRes = await workerRealm.fetch('/empty');
			assert.equal(emptyRes.status, 204);

			// Upstream error must reject with TypeError.
			await assert.rejects(
				() => workerRealm.fetch('/fail'),
				(err) => err instanceof TypeError && /upstream boom/.test(err.message),
			);

			// data: and blob: URLs bypass proxy and hit native fetch directly.
			const dataRes = await workerRealm.fetch('data:text/plain,hello');
			assert.equal(await dataRes.text(), 'native-ok');
			const blobRes = await workerRealm.fetch('blob:https://stomp.test/abc');
			assert.equal(await blobRes.text(), 'native-ok');
			assert.equal(nativeFetchCalls.length, 2);
			assert.equal(fetchCalls.length, 4);
			assert.equal(
				fetchCalls[0].url,
				'https://eaglercraft.com/play/assets/client.wasm',
			);
			assert.equal(fetchCalls[1].url, 'https://eaglercraft.com/api/echo');
			assert.equal(fetchCalls[2].url, 'https://eaglercraft.com/empty');
			assert.equal(fetchCalls[3].url, 'https://eaglercraft.com/fail');

			// Cleanup closes proxy port cleanly.
			initTransfer[0].close();
			worker.terminate();
			handle.dispose();
		},
	);
});

test('NativeNestedWorkerWrapper injects fetch shim for module workers only when fetchFn is present', async () => {
	const mod = await loadBundle();
	const createdWorkers = [];

	class MockNativeWorker {
		constructor(url, opts) {
			this.url = url;
			this.opts = opts;
			this.onmessage = null;
			this.onmessageerror = null;
			this.onerror = null;
			this.posted = [];
			createdWorkers.push(this);
		}
		postMessage(data, transfer) {
			this.posted.push({ data, transfer });
		}
		terminate() {}
	}

	await withMockedNestedWorkerGlobals(
		MockNativeWorker,
		async ({ createdBlobs }) => {
			const target = {};
			const blobUrl = 'blob:https://eaglercraft.com/mod-worker';
			const blob = new Blob(['export const ok = true;'], {
				type: 'text/javascript',
			});

			// Without fetchFn: module blob gets only the MSE-in-worker disable shim (no fetch port).
			const h1 = mod.installWorkerPlatformApis(target, {
				url: 'https://eaglercraft.com/',
				origin: 'https://eaglercraft.com',
				resolveBlobUrl: (u) => (u === blobUrl ? blob : undefined),
			});
			const w1 = new target.Worker(blobUrl, { type: 'module' });
			const noFetchSource = await createdBlobs.get(createdWorkers[0].url).text();
			assert.ok(noFetchSource.includes('canConstructInDedicatedWorker'));
			assert.ok(noFetchSource.includes('MediaSourceHandle'));
			assert.equal(noFetchSource.includes('__stomp_vdom_fetch_port__'), false);
			assert.ok(noFetchSource.includes('export const ok = true;'));
			assert.equal(createdWorkers[0].posted.length, 0);
			w1.terminate();
			h1.dispose();

			// With fetchFn: module blob gets the shim and init port message.
			const target2 = {};
			const h2 = mod.installWorkerPlatformApis(target2, {
				url: 'https://eaglercraft.com/',
				origin: 'https://eaglercraft.com',
				fetchFn: async () => new Response('ok'),
				resolveBlobUrl: (u) => (u === blobUrl ? blob : undefined),
			});
			const w2 = new target2.Worker(blobUrl, { type: 'module' });
			const modSource = await createdBlobs.get(createdWorkers[1].url).text();
			assert.ok(modSource.includes('__stomp_vdom_fetch_port__'));
			assert.ok(modSource.includes('export const ok = true;'));
			assert.equal(createdWorkers[1].posted.length, 1);
			assert.equal(
				createdWorkers[1].posted[0].data.__stomp_vdom_fetch_port__,
				true,
			);
			createdWorkers[1].posted[0].transfer[0].close();
			w2.terminate();
			h2.dispose();
		},
	);
});
