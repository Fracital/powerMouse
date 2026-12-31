import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadWebstore() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { storePage } from './src/extensions/runtime/webstore.ts';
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

test('storePage forwards BroadcastChannel extension lifecycle changes and handles sendMessage callback mode', async () => {
	const { storePage, useNatives } = await loadWebstore();
	const globalObj = {};
	const scheduled = [];
	let busListener;
	let currentInfo = { id: 'a'.repeat(32), enabled: true, version: '1.0' };

	class FakeChannel {
		addEventListener(type, fn) {
			if (type === 'message') busListener = fn;
		}
		removeEventListener() {}
		close() {}
	}

	useNatives({
		global: globalObj,
		defineProperty: Object.defineProperty,
		getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
		setPrototypeOf: Object.setPrototypeOf,
		ownKeys: Reflect.ownKeys,
		Reflect,
		callback: (fn) => fn,
		addEventListener: function (type, fn) {
			return this.addEventListener(type, fn);
		},
		Function,
		Object,
		JSON,
		Promise,
		TypeError,
		Error,
		setTimeout: (fn) => {
			scheduled.push(fn);
			return scheduled.length;
		},
		fetch: async (_url, init) => {
			const body = JSON.parse(init.body);
			if (body.call === 'get') {
				return {
					text: async () => JSON.stringify({ value: currentInfo }),
				};
			}
			return { text: async () => JSON.stringify({}) };
		},
		console: { error: () => {} },
		BroadcastChannel: FakeChannel,
	});

	storePage('/stomp/ch1/', 'changes-bus', 'tok-bus');
	const { chrome } = globalObj;

	const events = [];
	for (const name of [
		'onInstalled',
		'onEnabled',
		'onDisabled',
		'onUninstalled',
	]) {
		chrome.management[name].addListener((payload) => {
			events.push([name, payload]);
		});
	}

	const id = 'a'.repeat(32);
	// Invalid/empty ID ignored.
	await busListener({ data: { type: 'installed', id: '' } });
	assert.equal(events.length, 0);

	// installed -> onEnabled + onInstalled.
	await busListener({ data: { type: 'installed', id } });
	assert.deepEqual(events, [
		['onEnabled', { id, enabled: true, version: '1.0' }],
		['onInstalled', { id, enabled: true, version: '1.0' }],
	]);

	// updated -> onDisabled(old) + onEnabled(new) + onInstalled(new).
	events.length = 0;
	currentInfo = { id, enabled: true, version: '2.0' };
	await busListener({ data: { type: 'updated', id } });
	assert.deepEqual(events, [
		['onDisabled', { id, enabled: true, version: '1.0' }],
		['onEnabled', { id, enabled: true, version: '2.0' }],
		['onInstalled', { id, enabled: true, version: '2.0' }],
	]);

	// disabled / enabled.
	events.length = 0;
	currentInfo = { id, enabled: false, version: '2.0' };
	await busListener({ data: { type: 'disabled', id } });
	currentInfo = { id, enabled: true, version: '2.0' };
	await busListener({ data: { type: 'enabled', id } });
	assert.deepEqual(events, [
		['onDisabled', { id, enabled: false, version: '2.0' }],
		['onEnabled', { id, enabled: true, version: '2.0' }],
	]);

	// removed -> onDisabled(enabled: false) + onUninstalled(id).
	events.length = 0;
	await busListener({ data: { type: 'removed', id } });
	assert.deepEqual(events, [
		['onDisabled', { id, enabled: false, version: '2.0' }],
		['onUninstalled', id],
	]);

	// runtime.sendMessage callback mode sets lastError during callback and clears after.
	let seenErr;
	chrome.runtime.sendMessage(id, { hi: 1 }, () => {
		seenErr = chrome.runtime.lastError?.message;
	});
	scheduled.shift()();
	assert.match(seenErr, /Could not establish connection|Receiving end/);
	assert.equal(chrome.runtime.lastError, undefined);
});
