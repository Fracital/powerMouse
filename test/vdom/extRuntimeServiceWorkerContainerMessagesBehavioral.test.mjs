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

test('workerContainer queues swc messages until startMessages, filters by target id, and validates getRegistration URLs', async (t) => {
	const { workerContainer, useNatives } = await loadServiceWorker();
	const onMap = new Map();
	const posted = [];
	const scheduled = [];
	const extId = 'c'.repeat(32);

	const navProto = Object.getPrototypeOf(globalThis.navigator);
	const prevSW = Object.getOwnPropertyDescriptor(navProto, 'serviceWorker');
	t.after(() => {
		if (prevSW) Object.defineProperty(navProto, 'serviceWorker', prevSW);
	});
	Object.defineProperty(navProto, 'serviceWorker', {
		configurable: true,
		enumerable: true,
		get() {
			return {};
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
		setTimeout: (fn) => {
			scheduled.push(fn);
			return scheduled.length;
		},
		randomUUID: () => 'u-1',
		structuredClone,
		callback: (fn) => fn,
		document: new EventTarget(),
		stopImmediatePropagation: Event.prototype.stopImmediatePropagation,
		addEventListener: EventTarget.prototype.addEventListener,
		removeEventListener: EventTarget.prototype.removeEventListener,
		dispatchEvent: EventTarget.prototype.dispatchEvent,
	});

	const ctx = {
		id: 'page-2',
		ext: { id: extId },
		url: `chrome-extension://${extId}/popup.html`,
		peers: new Map([
			['sw-1', { ctx: 'sw-1', kind: 'background', url: '', frameId: -1 }],
		]),
		on(type, fn) {
			onMap.set(type, fn);
		},
		post(msg) {
			posted.push(msg);
			return true;
		},
		hub: async () => undefined,
	};

	workerContainer(ctx, `https://${extId}.invalid/sw.js`, true);
	const container = globalThis.navigator.serviceWorker;

	const received = [];
	container.addEventListener('message', (ev) => {
		received.push({
			data: ev.data,
			origin: ev.origin,
			source: ev.source,
		});
	});

	const onSwc = onMap.get('swc');
	// Wrong recipient ignored.
	onSwc({ to: 'other-page', data: 'skip' });
	// Correct recipient queued until startMessages().
	onSwc({ to: 'page-2', data: { step: 1 } });
	assert.equal(received.length, 0);

	container.startMessages();
	assert.equal(scheduled.length, 1);
	scheduled.shift()();
	assert.equal(received.length, 1);
	assert.deepEqual(received[0].data, { step: 1 });
	assert.equal(received[0].origin, `chrome-extension://${extId}`);
	assert.equal(received[0].source, container.controller);

	// Subsequent messages deliver immediately.
	onSwc({ to: 'page-2', data: { step: 2 } });
	assert.equal(received.length, 2);
	assert.deepEqual(received[1].data, { step: 2 });

	// getRegistration scope filtering & invalid URL rejection.
	const reg = await container.getRegistration('/popup.html');
	assert.equal(reg.scope, `chrome-extension://${extId}/`);
	assert.equal(
		await container.getRegistration('https://other.test/'),
		undefined,
	);
	await assert.rejects(() => container.getRegistration('http://[::1'));

	// controller.postMessage clones synchronously and sends swm to background peer.
	container.controller.postMessage({ ping: true });
	await Promise.resolve();
	await Promise.resolve();
	assert.equal(posted.length, 1);
	assert.deepEqual(posted[0], {
		t: 'swm',
		to: 'sw-1',
		from: 'page-2',
		url: `chrome-extension://${extId}/popup.html`,
		top: true,
		data: { ping: true },
	});
	assert.throws(() => container.controller.postMessage(() => {}));
});
