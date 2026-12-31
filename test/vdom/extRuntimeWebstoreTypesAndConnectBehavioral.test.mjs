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
	const scheduled = [];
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
		setTimeout: (fn) => {
			scheduled.push(fn);
			return scheduled.length;
		},
		fetch: fetchImpl,
		console: { error: () => {} },
		BroadcastChannel: class FakeChannel {
			addEventListener() {}
			removeEventListener() {}
			close() {}
		},
	};
	return { natives, scheduled };
}

test('storePage schema validation reports exact V8 type names and max length errors', async () => {
	const { storePage, useNatives } = await loadWebstore();
	const globalObj = {};
	const { natives } = setupNatives(globalObj, async () => ({
		text: async () => JSON.stringify({}),
	}));
	useNatives(natives);
	storePage('/stomp/ch1/', 'changes-1', 'tok-1');
	const { beginInstallWithManifest3 } = globalObj.chrome.webstorePrivate;

	assert.throws(
		() => beginInstallWithManifest3({ id: [] }),
		/expected string, found array/,
	);
	assert.throws(
		() => beginInstallWithManifest3({ id: 7 }),
		/expected string, found integer/,
	);
	assert.throws(
		() => beginInstallWithManifest3({ id: -0 }),
		/expected string, found number/,
	);
	assert.throws(
		() => beginInstallWithManifest3({ id: new ArrayBuffer(2) }),
		/expected string, found binary/,
	);
	assert.throws(
		() => beginInstallWithManifest3({ id: 1n }),
		/expected string, found object/,
	);
	assert.throws(
		() => beginInstallWithManifest3({ id: Symbol('x') }),
		/expected string, found object/,
	);
	assert.throws(
		() => beginInstallWithManifest3({ id: 'a'.repeat(33) }),
		/at most 32 characters; found 33/,
	);
});

test('storePage handles Promise rejection, webpage runtime.connect disconnect, and listener error isolation', async () => {
	const { storePage, useNatives } = await loadWebstore();
	const globalObj = {};
	const { natives, scheduled } = setupNatives(globalObj, async () => ({
		text: async () => JSON.stringify({ error: 'boom from worker' }),
	}));
	useNatives(natives);
	storePage('/stomp/ch1/', 'changes-2', 'tok-2');
	const { chrome } = globalObj;

	await assert.rejects(
		() => chrome.management.get('a'.repeat(32)),
		/boom from worker/,
	);

	assert.throws(
		() => chrome.runtime.connect(42),
		/must specify an Extension ID/,
	);
	const port = chrome.runtime.connect('a'.repeat(32), { name: 'chan' });
	assert.equal(port.name, 'chan');
	assert.throws(() => port.postMessage({}), /disconnected port/);

	let seenError;
	let seenPort;
	const onDisc = (p) => {
		seenPort = p;
		seenError = chrome.runtime.lastError?.message;
	};
	port.onDisconnect.addListener(onDisc);
	assert.equal(port.onDisconnect.hasListener(onDisc), true);
	assert.equal(port.onDisconnect.hasListeners(), true);
	scheduled.shift()();
	assert.equal(seenPort, port);
	assert.match(seenError, /Could not establish connection|Receiving end/);
	assert.equal(chrome.runtime.lastError, undefined);

	// Throwing listener does not prevent subsequent listeners from running.
	const seen = [];
	chrome.management.onEnabled.addListener(() => {
		throw new Error('listener boom');
	});
	chrome.management.onEnabled.addListener((info) => seen.push(info));
	chrome.management.onEnabled.dispatch({ id: 'ok' });
	assert.deepEqual(seen, [{ id: 'ok' }]);
	assert.equal(scheduled.length, 1);
	assert.throws(() => scheduled.shift()(), /listener boom/);
});
