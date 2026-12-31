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

test('errorConsole wraps console.error/warn, formats mixed args, and skips warn in serviceWorker', () => {
	const reported = [];
	const forwarded = [];
	const fakeConsole = {
		error: (...args) => forwarded.push(['error', args]),
		warn: (...args) => forwarded.push(['warn', args]),
	};
	const ctx = {
		ext: { collect: true },
		on() {},
		async worker(_a, _o, payload) {
			reported.push(payload);
		},
	};
	mod.errorConsole(ctx, {
		win: null,
		console: fakeConsole,
		contextUrl: () => 'chrome-extension://ext/page.html',
		serviceWorker: false,
	});

	const circular = {};
	circular.self = circular;
	fakeConsole.error('msg', new Error('boom'), { a: 1 }, circular, 42);
	fakeConsole.warn('heads up');

	assert.equal(forwarded.length, 2);
	assert.equal(reported.length, 2);
	assert.equal(reported[0].severity, 'error');
	assert.equal(
		reported[0].message,
		'msg Error: boom {"a":1} [object Object] 42',
	);
	assert.equal(reported[1].severity, 'warn');
	assert.equal(reported[1].message, 'heads up');

	// serviceWorker: true wraps error only, leaves warn untouched
	const swConsole = {
		error: () => {},
		warn: () => {},
	};
	const origWarn = swConsole.warn;
	mod.errorConsole(ctx, {
		win: null,
		console: swConsole,
		contextUrl: () => 'chrome-extension://ext/sw.js',
		serviceWorker: true,
	});
	assert.notEqual(swConsole.error, origWarn);
	assert.equal(swConsole.warn, origWarn);
});

test('errorConsole unhandledrejection reports promise prefix and prevents default when hidden', () => {
	const listeners = new Map();
	const reported = [];
	const fakeWin = {
		ErrorEvent: class FakeErrorEvent {},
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

	let prevented = false;
	listeners.get('unhandledrejection')({
		reason: new RangeError('out of range'),
		preventDefault() {
			prevented = true;
		},
	});
	assert.equal(prevented, true);
	assert.equal(reported.length, 1);
	assert.equal(
		reported[0].message,
		'Uncaught (in promise) RangeError: out of range',
	);
});
