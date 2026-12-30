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

function setupNatives(globalObj, fetchImpl) {
	const errors = [];
	const natives = {
		global: globalObj,
		defineProperty: Object.defineProperty,
		getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
		setPrototypeOf: Object.setPrototypeOf,
		ownKeys: Reflect.ownKeys,
		Reflect,
		Function,
		Object,
		JSON,
		Promise,
		TypeError,
		Error,
		setTimeout,
		fetch: fetchImpl,
		console: {
			error: (...args) => errors.push(args.join(' ')),
		},
		BroadcastChannel: class FakeChannel {
			addEventListener() {}
			removeEventListener() {}
			close() {}
		},
	};
	return { natives, errors };
}

test('storePage installs webstorePrivate, management, and runtime APIs with schema validation', async () => {
	const { storePage, useNatives } = await loadWebstore();
	const globalObj = {};
	const { natives } = setupNatives(globalObj, async () => ({
		text: async () => JSON.stringify({ value: [] }),
	}));
	useNatives(natives);

	storePage('/stomp/ch1/', 'changes-1', 'tok-1');
	const { chrome } = globalObj;
	assert.ok(chrome.webstorePrivate);
	assert.ok(chrome.management);
	assert.ok(chrome.runtime);

	// Sorted enums.
	assert.equal(
		chrome.webstorePrivate.WebGlStatus.WEBGL_ALLOWED,
		'webgl_allowed',
	);
	assert.equal(chrome.management.ExtensionInstallType.NORMAL, 'normal');
	assert.equal(chrome.runtime.PlatformOs.LINUX, 'linux');

	// Schema validation errors.
	assert.throws(
		() => chrome.webstorePrivate.beginInstallWithManifest3({ id: 'short' }),
		/Error at property 'id'/,
	);
	assert.throws(
		() => chrome.webstorePrivate.beginInstallWithManifest3({}),
		/Missing required property 'id'/,
	);
	assert.throws(() => chrome.management.get(123), /No matching signature/);
	assert.throws(
		() => chrome.runtime.sendMessage(123, {}),
		/must specify an Extension ID/,
	);
});

test('storePage handles management promises, callbacks with lastError, events, and runtime messaging', async () => {
	const { storePage, useNatives } = await loadWebstore();
	const globalObj = {};
	const calls = [];
	const { natives } = setupNatives(globalObj, async (url, init) => {
		const body = JSON.parse(init.body);
		calls.push({ url, body });
		if (body.call === 'getAll') {
			return {
				text: async () =>
					JSON.stringify({ value: [{ id: 'a'.repeat(32), enabled: true }] }),
			};
		}
		if (body.call === 'get') {
			return {
				text: async () => JSON.stringify({ error: 'no such extension' }),
			};
		}
		return { text: async () => JSON.stringify({}) };
	});
	useNatives(natives);

	storePage('/stomp/ch1/', 'changes-2', 'tok-2');
	const { chrome } = globalObj;

	// Promise mode.
	const list = await chrome.management.getAll();
	assert.equal(list.length, 1);
	assert.equal(calls[0].url, '/stomp/ch1/extapi');
	assert.equal(calls[0].body.token, 'tok-2');
	assert.equal(calls[0].body.store, true);

	// Callback mode with runtime.lastError set during callback and cleared after.
	const seenError = await new Promise((resolve) => {
		chrome.management.get('missing', () => {
			resolve(chrome.runtime.lastError?.message);
		});
	});
	assert.equal(seenError, 'no such extension');
	assert.equal(chrome.runtime.lastError, undefined);

	// Event listener lifecycle.
	const fired = [];
	const fn = (info) => fired.push(info);
	chrome.management.onEnabled.addListener(fn);
	assert.equal(chrome.management.onEnabled.hasListener(fn), true);
	assert.equal(chrome.management.onEnabled.hasListeners(), true);
	chrome.management.onEnabled.dispatch({ id: 'x' });
	assert.deepEqual(fired, [{ id: 'x' }]);
	chrome.management.onEnabled.removeListener(fn);
	assert.equal(chrome.management.onEnabled.hasListeners(), false);

	// Webpage runtime.sendMessage rejects with no-receiver error.
	await assert.rejects(
		() => chrome.runtime.sendMessage('a'.repeat(32), { hello: 1 }),
		/Receiving end does not exist|Could not establish connection/,
	);
});
