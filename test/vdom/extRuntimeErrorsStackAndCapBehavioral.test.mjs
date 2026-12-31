import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadErrors() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { errorConsole } from './src/extensions/runtime/errors.ts';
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

test('errorConsole filters runtime frames, formats mixed console args, and handles hostile errors', async () => {
	const { errorConsole, useNatives } = await loadErrors();
	useNatives({
		JSON,
		Object,
		Reflect,
		defineProperty: Object.defineProperty,
		getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
		Error,
		Promise,
	});

	const workerCalls = [];
	const onMap = new Map();
	const extId = 'a'.repeat(32);
	const ctx = {
		ext: { id: extId, collect: true },
		kind: 'popup',
		on: (type, fn) => onMap.set(type, fn),
		worker: async (...args) => workerCalls.push(args),
	};

	const fakeConsole = {
		error: () => {},
		warn: () => {},
	};
	const ec = errorConsole(ctx, {
		win: null,
		console: fakeConsole,
		contextUrl: () => `https://${extId}.invalid/popup.html`,
	});

	// listener() strips internal runtime/inject frames and keeps extension frames.
	const err = new Error('boom');
	err.name = '';
	err.stack = [
		'Error: boom',
		'    at internal (https://host/extensionsRuntime.js:1:2)',
		'    at doc (https://host/injectDocumentFull.js:3:4)',
		'    at worker (https://host/injectWorker.js:5:6)',
		`    at userFn (chrome-extension://${extId}/popup.js:10:20)`,
	].join('\n');
	ec.listener(err);
	assert.equal(workerCalls.length, 1);
	const reported = workerCalls[0][2];
	assert.equal(reported.message, 'Error in event handler: Error: boom');
	assert.deepEqual(reported.stackTrace, [
		{
			url: `chrome-extension://${extId}/popup.js`,
			lineNumber: 10,
			columnNumber: 20,
			functionName: 'userFn',
		},
	]);

	// Hostile error whose getters throw and Symbol value do not crash.
	const hostile = {
		get message() {
			throw new Error('denied');
		},
		toString() {
			throw new Error('also denied');
		},
	};
	ec.uncaught(hostile);
	assert.equal(workerCalls[1][2].message, 'Uncaught Error');

	// console.warn formats mixed args including Error, JSON object, and circular object.
	const circular = {};
	circular.self = circular;
	fakeConsole.warn('prefix', new TypeError('bad'), { a: 1 }, circular, 42);
	assert.equal(
		workerCalls[2][2].message,
		'prefix TypeError: bad {"a":1} [object Object] 42',
	);
	assert.equal(workerCalls[2][2].severity, 'warn');
});
