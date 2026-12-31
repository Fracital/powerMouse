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

test('storePage logs unchecked lastError, passes error result, catches fetch failures, and trims optional args', async () => {
	const { storePage, useNatives } = await loadWebstore();
	const globalObj = {};
	const consoleErrors = [];
	const scheduled = [];
	const bodies = [];
	let mode = 'error-result';

	useNatives({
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
		fetch: async (_url, init) => {
			bodies.push(JSON.parse(init.body));
			if (mode === 'fetch-throw') throw new Error('network down');
			if (mode === 'error-result') {
				return {
					text: async () =>
						JSON.stringify({ error: 'denied', result: 'USER_CANCELLED' }),
				};
			}
			return { text: async () => JSON.stringify({}) };
		},
		console: {
			error: (...args) => consoleErrors.push(args.join(' ')),
		},
		BroadcastChannel: class FakeChannel {
			addEventListener() {}
			removeEventListener() {}
			close() {}
		},
	});

	storePage('/stomp/ch1/', 'changes-cb', 'tok-cb');
	const { chrome } = globalObj;

	// Error with `result` property passes `[got.result]` and logs unchecked lastError when unread.
	const receivedArgs = await new Promise((resolve) => {
		chrome.management.get('a'.repeat(32), (...args) => {
			resolve(args);
		});
	});
	assert.deepEqual(receivedArgs, ['USER_CANCELLED']);
	assert.deepEqual(consoleErrors, ['Unchecked runtime.lastError: denied']);

	// `got.value === undefined` calls callback with zero arguments; thrown callback error is rethrown via setTimeout.
	mode = 'empty';
	const emptyArgs = await new Promise((resolve) => {
		chrome.management.get('a'.repeat(32), (...args) => {
			resolve(args);
			throw new Error('cb boom');
		});
	});
	assert.deepEqual(emptyArgs, []);
	assert.equal(scheduled.length, 1);
	assert.throws(() => scheduled.shift()(), /cb boom/);

	// Trailing null callback placeholder and undefined optional args are trimmed.
	await chrome.management.get('a'.repeat(32), null);
	assert.deepEqual(bodies[bodies.length - 1].args, ['a'.repeat(32)]);

	// Rejected fetch is caught by post() and surfaces as a Promise rejection.
	mode = 'fetch-throw';
	await assert.rejects(() => chrome.management.getAll(), /network down/);

	// Event constructor throws Illegal constructor when called.
	assert.throws(
		() => chrome.management.onEnabled.constructor(),
		/Illegal constructor/,
	);
});
