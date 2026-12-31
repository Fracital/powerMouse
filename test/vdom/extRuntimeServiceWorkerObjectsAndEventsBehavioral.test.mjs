import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadServiceWorker() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { workerContainer } from './src/extensions/runtime/serviceWorker.ts';
				export { useNatives } from './src/extensions/runtime/natives.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('workerContainer exposes registration preload/update/unregister/notify and worker metadata', async (t) => {
	const { workerContainer, useNatives } = await loadServiceWorker();
	const hubCalls = [];
	const onMap = new Map();
	const extId = 'd'.repeat(32);

	const navProto = Object.getPrototypeOf(globalThis.navigator);
	const prevSW = Object.getOwnPropertyDescriptor(navProto, 'serviceWorker');
	t.after(() => {
		if (prevSW) {
			Object.defineProperty(navProto, 'serviceWorker', prevSW);
		}
	});
	const fakeContainer = {};
	Object.defineProperty(navProto, 'serviceWorker', {
		configurable: true,
		enumerable: true,
		get() {
			return fakeContainer;
		},
	});

	useNatives({
		defineProperty: Object.defineProperty,
		getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
		setPrototypeOf: Object.setPrototypeOf,
		ownKeys: Reflect.ownKeys,
		Reflect,
		Function,
		Object,
		Promise,
		TypeError,
		Error,
		Event,
		EventTarget,
		MessageEvent,
		Request,
		DOMException,
		setTimeout,
		randomUUID: () => 'notif-1',
		structuredClone,
		callback: (fn) => fn,
		document: new EventTarget(),
		stopImmediatePropagation: Event.prototype.stopImmediatePropagation,
		addEventListener: EventTarget.prototype.addEventListener,
		removeEventListener: EventTarget.prototype.removeEventListener,
		dispatchEvent: EventTarget.prototype.dispatchEvent,
	});

	const ctx = {
		id: 'page-1',
		ext: { id: extId },
		peers: new Map(),
		on(type, fn) {
			onMap.set(type, fn);
		},
		post: () => true,
		hub: async (name, ...args) => {
			hubCalls.push([name, ...args]);
			return undefined;
		},
	};

	workerContainer(ctx, `https://${extId}.invalid/sw.js`, true);
	const container = globalThis.navigator.serviceWorker;
	const reg = await container.getRegistration();
	assert.equal(reg.scope, `chrome-extension://${extId}/`);
	assert.equal(reg.installing, null);
	assert.equal(reg.waiting, null);
	assert.equal(reg.updateViaCache, 'imports');

	const worker = reg.active;
	assert.equal(worker.scriptURL, `chrome-extension://${extId}/sw.js`);
	assert.equal(worker.state, 'activated');

	const state = await reg.navigationPreload.getState();
	assert.deepEqual(state, { enabled: false, headerValue: 'true' });
	assert.equal(await reg.navigationPreload.enable(), undefined);
	assert.equal(await reg.navigationPreload.disable(), undefined);
	assert.equal(await reg.navigationPreload.setHeaderValue('v'), undefined);

	assert.equal(await reg.update(), reg);
	assert.equal(await reg.unregister(), false);
	assert.deepEqual(await reg.getNotifications(), []);
	assert.equal(
		await reg.showNotification('Hello', { body: 'World' }),
		undefined,
	);
	assert.deepEqual(hubCalls, [
		['notify', 'notif-1', { title: 'Hello', body: 'World' }],
	]);
});
