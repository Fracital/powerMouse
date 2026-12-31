import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadApi() {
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

test('webRequestApi validates filter.urls, exposes enums, and coalesces listener registration updates', async () => {
	const { webRequestApi, useNatives } = await loadApi();
	const scheduled = [];
	useNatives({
		Promise,
		JSON,
		Error,
		TypeError,
		Reflect,
		setTimeout: (fn) => {
			scheduled.push(fn);
			return scheduled.length;
		},
	});

	const extId = 'a'.repeat(32);
	const events = new Map();
	const workerCalls = [];
	const onMap = new Map();

	const ctx = {
		id: 'ext-wr',
		ext: { id: extId, manifest: {} },
		events,
		method(run, opts = {}) {
			return (...args) =>
				Promise.resolve()
					.then(() => run(...args))
					.then((v) => (opts.voidResult ? undefined : v));
		},
		event(name) {
			let entry = events.get(name);
			if (!entry) {
				const listeners = [];
				entry = {
					listeners,
					api: {
						addListener: (fn, ...options) => {
							listeners.push({ fn, options });
						},
						removeListener: (fn) => {
							const at = listeners.findIndex((l) => l.fn === fn);
							if (at >= 0) listeners.splice(at, 1);
						},
					},
				};
				events.set(name, entry);
			}
			return entry;
		},
		on(type, fn) {
			onMap.set(type, fn);
		},
		worker: async (...args) => {
			workerCalls.push(args);
		},
		hub: async () => null,
	};

	const wr = webRequestApi(ctx);
	assert.equal(wr.MAX_HANDLER_BEHAVIOR_CHANGED_CALLS_PER_10_MINUTES, 20);
	assert.equal(wr.ResourceType.XMLHTTPREQUEST, 'xmlhttprequest');
	assert.equal(await wr.handlerBehaviorChanged(), undefined);

	// Missing filter / filter.urls throws TypeError.
	assert.throws(() => wr.onBeforeRequest.addListener(() => {}), /filter\.urls/);
	assert.throws(
		() => wr.onBeforeRequest.addListener(() => {}, {}),
		/filter\.urls/,
	);

	// Two adds in the same tick coalesce into one worker registration call.
	const fn1 = () => {};
	const fn2 = () => {};
	wr.onBeforeRequest.addListener(
		fn1,
		{ urls: ['<all_urls>'], types: ['script'], tabId: 3 },
		['blocking'],
	);
	wr.onHeadersReceived.addListener(fn2, { urls: ['https://a.test/*'] }, [
		'responseHeaders',
	]);
	assert.equal(scheduled.length, 1);
	scheduled.shift()();
	assert.deepEqual(workerCalls[0], [
		'webRequest',
		'register',
		[
			{
				extensionId: extId,
				event: 'onBeforeRequest',
				urls: ['<all_urls>'],
				types: ['script'],
				tabId: 3,
				blocking: true,
				extra: ['blocking'],
			},
			{
				extensionId: extId,
				event: 'onHeadersReceived',
				urls: ['https://a.test/*'],
				blocking: false,
				extra: ['responseHeaders'],
			},
		],
	]);

	// Removing a listener pushes the updated list.
	wr.onBeforeRequest.removeListener(fn1);
	assert.equal(scheduled.length, 1);
	scheduled.shift()();
	assert.equal(workerCalls[1][2].length, 1);
	assert.equal(workerCalls[1][2][0].event, 'onHeadersReceived');
});
