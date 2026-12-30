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

test('workerContainer binds navigator.serviceWorker, queues messages until startMessages, and routes registrations', async () => {
	const { workerContainer, useNatives } = await loadServiceWorker();
	const docTarget = new EventTarget();
	const onMap = new Map();
	const posted = [];
	const navProto = Object.getPrototypeOf(navigator);
	const origDesc = Object.getOwnPropertyDescriptor(navProto, 'serviceWorker');
	Object.defineProperty(navProto, 'serviceWorker', {
		configurable: true,
		get: () => undefined,
	});

	try {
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
			setTimeout,
			clearTimeout,
			setInterval,
			clearInterval,
			structuredClone,
			document: docTarget,
			addEventListener(type, fn, opts) {
				return EventTarget.prototype.addEventListener.call(
					this,
					type,
					fn,
					opts,
				);
			},
			dispatchEvent(ev) {
				return EventTarget.prototype.dispatchEvent.call(this, ev);
			},
		});

		const extId = 'f'.repeat(32);
		const scope = `chrome-extension://${extId}/`;
		const ctx = {
			id: 'page-1',
			ext: { id: extId },
			url: `${scope}popup.html`,
			peers: new Map([
				['sw-1', { ctx: 'sw-1', kind: 'background', m: true, c: true }],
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

		workerContainer(ctx, `${scope}sw.js`, true);

		const sw = navigator.serviceWorker;
		assert.ok(sw);
		assert.equal(sw.controller.state, 'activated');
		assert.equal(sw.controller.scriptURL, `${scope}sw.js`);

		const reg = await sw.ready;
		assert.equal(reg.scope, scope);
		assert.equal(await sw.getRegistration(`${scope}sub/page.html`), reg);
		assert.equal(await sw.getRegistration('https://other.test/'), undefined);
		assert.deepEqual(await sw.getRegistrations(), [reg]);

		// Messages are queued until startMessages() is called.
		const received = [];
		sw.addEventListener('message', (ev) => {
			received.push({ data: ev.data, origin: ev.origin });
		});
		onMap.get('swc')({ to: 'page-1', data: { seq: 1 } });
		onMap.get('swc')({ to: 'other-page', data: { seq: 99 } });
		await new Promise((r) => setTimeout(r, 15));
		assert.equal(received.length, 0);

		sw.startMessages();
		await new Promise((r) => setTimeout(r, 15));
		assert.deepEqual(received, [
			{ data: { seq: 1 }, origin: `chrome-extension://${extId}` },
		]);

		// Post message to worker forwards as swm to background peer.
		sw.controller.postMessage({ hello: 'sw' });
		await new Promise((r) => setTimeout(r, 15));
		assert.equal(posted.length, 1);
		assert.equal(posted[0].t, 'swm');
		assert.equal(posted[0].to, 'sw-1');
		assert.deepEqual(posted[0].data, { hello: 'sw' });
	} finally {
		if (origDesc) Object.defineProperty(navProto, 'serviceWorker', origDesc);
		else delete navProto.serviceWorker;
	}
});
