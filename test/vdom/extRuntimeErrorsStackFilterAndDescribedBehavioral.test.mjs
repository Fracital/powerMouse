import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { errorConsole } from './src/extensions/runtime/errors.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();

test('errorConsole filters internal runtime frames and handles custom and hostile error objects', () => {
	const reports = [];
	const ctx = {
		ext: { collect: true },
		on: () => {},
		worker: async (_ns, _call, payload) => {
			reports.push(payload);
		},
	};
	const ec = mod.errorConsole(ctx, {
		win: null,
		console: null,
		contextUrl: () => 'chrome-extension://aaa/popup.html',
	});

	ec.uncaught({
		name: 'CustomError',
		message: 'bad state',
		stack: [
			'CustomError: bad state',
			'    at helper (https://host/extensionsRuntime.js:10:5)',
			'    at run (https://host/injectDocumentFull.js:20:3)',
			'    at userFn (chrome-extension://aaa/app.js:42:9)',
			'    at chrome-extension://aaa/boot.js:1:2',
		].join('\n'),
	});
	assert.equal(reports.length, 1);
	assert.equal(reports[0].message, 'Uncaught CustomError: bad state');
	assert.deepEqual(reports[0].stackTrace, [
		{
			url: 'chrome-extension://aaa/app.js',
			lineNumber: 42,
			columnNumber: 9,
			functionName: 'userFn',
		},
		{
			url: 'chrome-extension://aaa/boot.js',
			lineNumber: 1,
			columnNumber: 2,
			functionName: '',
		},
	]);

	// Hostile object whose getters and toString both throw falls back to "Error".
	const hostile = {
		get message() {
			throw new Error('nope');
		},
		toString() {
			throw new Error('nope');
		},
	};
	ec.uncaught(hostile);
	assert.equal(reports.length, 2);
	assert.equal(reports[1].message, 'Uncaught Error');
});
