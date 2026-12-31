import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { useNatives } from './src/extensions/runtime/natives.ts';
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
mod.useNatives({
	JSON: globalThis.JSON,
	Reflect: globalThis.Reflect,
	Error: globalThis.Error,
	TypeError: globalThis.TypeError,
	Promise: globalThis.Promise,
	defineProperty: Object.defineProperty,
	getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
	setPrototypeOf: Object.setPrototypeOf,
	console: globalThis.console,
});

test('errorConsole toggles on collect bus event, strips own frames, and sets isServiceWorker', () => {
	const reported = [];
	const handlers = new Map();
	const ctx = {
		ext: { collect: false },
		on(type, fn) {
			handlers.set(type, fn);
		},
		async worker(area, op, payload) {
			reported.push({ area, op, payload });
		},
	};

	const ec = mod.errorConsole(ctx, {
		win: null,
		console: null,
		contextUrl: () => 'chrome-extension://ext/sw.js',
		serviceWorker: true,
	});

	// Disabled while collect=false
	ec.uncaught(new Error('ignored'));
	assert.equal(reported.length, 0);

	// Enable via bus event
	handlers.get('collect')({ on: true });

	const err = new TypeError('bad input');
	err.stack = [
		'TypeError: bad input',
		'    at run (/stomp/extensionsRuntime.js:10:2)',
		'    at helper (https://ext.invalid/app.js:42:7)',
		'    at https://ext.invalid/injectDocumentFull.js:1:1',
		'    at https://ext.invalid/bg.js:9:3',
	].join('\n');
	ec.uncaught(err);

	assert.equal(reported.length, 1);
	assert.equal(reported[0].payload.isServiceWorker, true);
	assert.equal(reported[0].payload.message, 'Uncaught TypeError: bad input');
	assert.deepEqual(reported[0].payload.stackTrace, [
		{
			url: 'https://ext.invalid/app.js',
			lineNumber: 42,
			columnNumber: 7,
			functionName: 'helper',
		},
		{
			url: 'https://ext.invalid/bg.js',
			lineNumber: 9,
			columnNumber: 3,
			functionName: '',
		},
	]);

	// Throwing getter object falls back cleanly
	const hostile = {
		get message() {
			throw new Error('no');
		},
		toString() {
			throw new Error('no');
		},
	};
	ec.listener(hostile);
	assert.equal(reported.length, 2);
	assert.match(reported[1].payload.message, /Error$/);
});

test('errorConsole hidden window calls preventDefault on ErrorEvent', () => {
	const listeners = new Map();
	const reported = [];
	class FakeErrorEvent {
		constructor(message, error) {
			this.message = message;
			this.error = error;
			this.filename = 'https://ext.invalid/bg.js';
			this.lineno = 12;
			this.colno = 4;
			this.prevented = false;
		}
		preventDefault() {
			this.prevented = true;
		}
	}
	const fakeWin = {
		ErrorEvent: FakeErrorEvent,
		addEventListener(type, fn) {
			listeners.set(type, fn);
		},
	};
	const ctx = {
		ext: { collect: true },
		on() {},
		async worker(_a, _o, payload) {
			reported.push(payload);
		},
	};
	mod.errorConsole(ctx, {
		win: fakeWin,
		console: null,
		contextUrl: () => 'chrome-extension://ext/bg.html',
		hidden: () => true,
	});

	const ev = new FakeErrorEvent('Script error', null);
	listeners.get('error')(ev);
	assert.equal(ev.prevented, true);
	assert.equal(reported.length, 1);
	assert.equal(reported[0].message, 'Script error');
	assert.equal(reported[0].stackTrace[0].lineNumber, 12);
});
