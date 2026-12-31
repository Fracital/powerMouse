import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadWebRequest() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { webRequestApi } from './src/extensions/runtime/api.ts';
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

test('webRequestApi validates filter.urls, exposes enums, and pushes debounced registrations', async () => {
	const { webRequestApi, useNatives } = await loadWebRequest();
	useNatives({ Promise, JSON, TypeError, setTimeout });
	const extId = 'a'.repeat(32);
	const events = new Map();
	const workerCalls = [];

	const ctx = {
		id: 'bg-1',
		ext: { id: extId },
		events,
		method: (fn) => fn,
		on: () => {},
		worker: async (ns, op, ...args) => {
			workerCalls.push([ns, op, ...args]);
			return undefined;
		},
		event: (name) => {
			const listeners = [];
			const ev = {
				listeners,
				api: {
					addListener: (fn, ...options) => listeners.push({ fn, options }),
					removeListener: (fn) => {
						const i = listeners.findIndex((l) => l.fn === fn);
						if (i >= 0) listeners.splice(i, 1);
					},
				},
			};
			events.set(name, ev);
			return ev;
		},
	};

	const wr = webRequestApi(ctx);
	assert.equal(wr.MAX_HANDLER_BEHAVIOR_CHANGED_CALLS_PER_10_MINUTES, 20);
	assert.equal(wr.OnBeforeRequestOptions.BLOCKING, 'blocking');
	assert.equal(wr.ResourceType.XMLHTTPREQUEST, 'xmlhttprequest');
	assert.equal(await wr.handlerBehaviorChanged(), undefined);

	assert.throws(
		() => wr.onBeforeRequest.addListener(() => {}),
		/filter\.urls is required/,
	);

	const listener = () => ({ cancel: true });
	wr.onBeforeRequest.addListener(
		listener,
		{ urls: ['https://ads.test/*'], types: ['script'], tabId: 3 },
		['blocking'],
	);
	await new Promise((r) => setTimeout(r, 15));
	assert.equal(workerCalls.length, 1);
	assert.equal(workerCalls[0][0], 'webRequest');
	assert.equal(workerCalls[0][1], 'register');
	assert.deepEqual(workerCalls[0][2], [
		{
			extensionId: extId,
			event: 'onBeforeRequest',
			urls: ['https://ads.test/*'],
			types: ['script'],
			tabId: 3,
			blocking: true,
			extra: ['blocking'],
		},
	]);

	wr.onBeforeRequest.removeListener(listener);
	await new Promise((r) => setTimeout(r, 15));
	assert.deepEqual(workerCalls[1][2], []);
});
