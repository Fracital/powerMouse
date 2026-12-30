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

test('errorConsole toggles collection via bus, reports uncaught/listener errors, and strips own frames', async () => {
	const { errorConsole, useNatives } = await loadErrors();
	useNatives({
		JSON,
		Reflect,
		defineProperty: Object.defineProperty,
		getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
	});

	const reports = [];
	const handlers = new Map();
	const ctx = {
		ext: { collect: false },
		on(type, fn) {
			handlers.set(type, fn);
		},
		async worker(area, op, payload) {
			reports.push({ area, op, payload });
		},
	};

	const consoleCalls = [];
	const fakeConsole = {
		error: (...args) => consoleCalls.push(['error', ...args]),
		warn: (...args) => consoleCalls.push(['warn', ...args]),
	};

	const ec = errorConsole(ctx, {
		win: null,
		console: fakeConsole,
		contextUrl: () => 'chrome-extension://ext/popup.html',
	});

	// Ignored while collect is false.
	ec.uncaught(new Error('silent'));
	fakeConsole.error('still silent');
	assert.equal(reports.length, 0);
	assert.deepEqual(consoleCalls, [['error', 'still silent']]);

	// Enable collection.
	handlers.get('collect')({ on: true });

	const err = new Error('boom');
	err.stack = [
		'Error: boom',
		'    at inner (chrome-extension://ext/extensionsRuntime.js:10:2)',
		'    at outer (chrome-extension://ext/app.js:25:7)',
	].join('\n');
	ec.uncaught(err);
	ec.listener(new TypeError('bad handler'));
	fakeConsole.error('msg', { a: 1 });
	fakeConsole.warn('heads up');

	assert.equal(reports.length, 4);
	assert.equal(reports[0].payload.message, 'Uncaught Error: boom');
	assert.equal(reports[0].payload.severity, 'error');
	assert.deepEqual(reports[0].payload.stackTrace, [
		{
			url: 'chrome-extension://ext/app.js',
			lineNumber: 25,
			columnNumber: 7,
			functionName: 'outer',
		},
	]);
	assert.equal(
		reports[1].payload.message,
		'Error in event handler: TypeError: bad handler',
	);
	assert.equal(reports[2].payload.message, 'msg {"a":1}');
	assert.equal(reports[3].payload.severity, 'warn');
	assert.equal(reports[3].payload.message, 'heads up');
});

test('errorConsole omits console.warn wrapping and marks isServiceWorker in worker mode', async () => {
	const { errorConsole, useNatives } = await loadErrors();
	useNatives({
		JSON,
		Reflect,
		defineProperty: Object.defineProperty,
		getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
	});

	const reports = [];
	const origWarn = () => {};
	const fakeConsole = {
		error: () => {},
		warn: origWarn,
	};
	const ctx = {
		ext: { collect: true },
		on() {},
		async worker(_area, _op, payload) {
			reports.push(payload);
		},
	};

	const ec = errorConsole(ctx, {
		win: null,
		console: fakeConsole,
		contextUrl: () => 'chrome-extension://ext/sw.js',
		serviceWorker: true,
	});

	assert.equal(fakeConsole.warn, origWarn);
	ec.uncaught('plain string');
	assert.equal(reports.length, 1);
	assert.equal(reports[0].isServiceWorker, true);
	assert.equal(reports[0].message, 'Uncaught plain string');
});
