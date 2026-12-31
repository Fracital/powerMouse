import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import esbuild from 'esbuild';

async function loadServiceWorkerInVm() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				import { workerContainer, workerGlobal } from './src/extensions/runtime/serviceWorker.ts';
				import { useNatives } from './src/extensions/runtime/natives.ts';
				globalThis.__sw = { workerContainer, workerGlobal, useNatives };
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'iife',
		platform: 'browser',
		write: false,
	});
	const navProto = {};
	Object.defineProperty(navProto, 'serviceWorker', {
		get: () => null,
		configurable: true,
	});
	const nav = Object.create(navProto);
	class FakeEventTarget {
		addEventListener() {}
		removeEventListener() {}
		dispatchEvent() {
			return true;
		}
	}
	const ctxObj = {
		URL,
		Request,
		Response,
		Headers,
		DOMException,
		Event,
		MessageEvent,
		EventTarget: FakeEventTarget,
		navigator: nav,
		setTimeout,
		clearTimeout,
		structuredClone,
		addEventListener() {},
		removeEventListener() {},
		dispatchEvent() {
			return true;
		},
	};
	const realm = vm.createContext(ctxObj);
	vm.runInContext(result.outputFiles[0].text, realm);
	const { useNatives, workerContainer, workerGlobal } = realm.__sw;
	useNatives({
		global: realm,
		EventTarget: FakeEventTarget,
		Event,
		MessageEvent,
		DOMException,
		Promise,
		Reflect,
		Error,
		TypeError,
		defineProperty: Object.defineProperty,
		getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
		setPrototypeOf: Object.setPrototypeOf,
		ownKeys: Reflect.ownKeys,
		addEventListener: FakeEventTarget.prototype.addEventListener,
		removeEventListener: FakeEventTarget.prototype.removeEventListener,
		dispatchEvent: FakeEventTarget.prototype.dispatchEvent,
		stopImmediatePropagation: () => {},
		document: new FakeEventTarget(),
		randomUUID: () => 'notif-uuid-1',
		structuredClone,
		callback: (fn) => fn,
		setTimeout,
		clearTimeout,
	});
	return { realm, nav, workerContainer, workerGlobal };
}

function makeFakeContext(id = 'a'.repeat(32)) {
	const handlers = new Map();
	const hubCalls = [];
	const posted = [];
	const peers = new Map();
	return {
		id: 'ctx-1',
		ext: { id },
		peers,
		hubCalls,
		posted,
		on(type, fn) {
			let list = handlers.get(type);
			if (!list) handlers.set(type, (list = []));
			list.push(fn);
		},
		emit(type, msg) {
			for (const fn of handlers.get(type) ?? []) fn(msg);
		},
		post(msg) {
			posted.push(msg);
			return true;
		},
		async hub(call, ...args) {
			hubCalls.push([call, args]);
			return true;
		},
	};
}

test('workerContainer registration exposes update, unregister, showNotification, getNotifications, and navigationPreload', async () => {
	const { nav, workerContainer } = await loadServiceWorkerInVm();
	const id = 'a'.repeat(32);
	const ctx = makeFakeContext(id);
	workerContainer(ctx, `https://${id}.invalid/sw.js`);

	const sw = nav.serviceWorker;
	assert.ok(sw);
	const reg = await sw.getRegistration();
	assert.ok(reg);
	assert.equal(reg.scope, `chrome-extension://${id}/`);
	assert.equal(reg.updateViaCache, 'imports');
	assert.equal(reg.installing, null);
	assert.equal(reg.waiting, null);
	assert.equal(await reg.update(), reg);
	assert.equal(await reg.unregister(), false);
	assert.deepEqual([...(await reg.getNotifications())], []);
	const preloadState = await reg.navigationPreload.getState();
	assert.equal(preloadState.enabled, false);
	assert.equal(preloadState.headerValue, 'true');
	assert.equal(await reg.navigationPreload.enable(), undefined);
	assert.equal(await reg.navigationPreload.disable(), undefined);
	assert.equal(await reg.navigationPreload.setHeaderValue('v'), undefined);

	assert.equal(await reg.showNotification('Hi', { body: 'World' }), undefined);
	assert.equal(ctx.hubCalls.length, 1);
	assert.equal(ctx.hubCalls[0][0], 'notify');
	assert.equal(ctx.hubCalls[0][1][0], 'notif-uuid-1');
	assert.equal(ctx.hubCalls[0][1][1].title, 'Hi');
	assert.equal(ctx.hubCalls[0][1][1].body, 'World');
});

test('workerGlobal FetchEvent.respondWith enforces illegal receiver and duplicate response', async () => {
	const { realm, workerGlobal } = await loadServiceWorkerInVm();
	const id = 'b'.repeat(32);
	const ctx = makeFakeContext(id);
	workerGlobal(ctx, `https://${id}.invalid/sw.js`);

	const FetchEventCtor = realm.FetchEvent;
	assert.equal(typeof FetchEventCtor, 'function');

	const ev = new FetchEventCtor('fetch', {
		request: new Request('https://example.test/data'),
		clientId: 'c1',
		resultingClientId: 'c2',
	});
	assert.equal(ev.clientId, 'c1');
	assert.equal(ev.resultingClientId, 'c2');
	assert.equal(ev.replacesClientId, '');
	assert.equal(await ev.preloadResponse, undefined);

	// Illegal receiver throws TypeError: Illegal constructor.
	assert.throws(
		() => FetchEventCtor.prototype.respondWith.call({}, new Response('x')),
		/Illegal constructor/,
	);

	// First respondWith succeeds; second throws DOMException.
	ev.respondWith(new Response('ok'));
	assert.throws(
		() => ev.respondWith(new Response('again')),
		/already been responded to/,
	);
});
