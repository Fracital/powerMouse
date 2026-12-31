import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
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
	defineProperty: Object.defineProperty,
	getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
	Reflect,
	JSON,
});

test('errorConsole wraps error and warn for pages, skips warn for serviceWorker, and forwards calls', () => {
	const reports = [];
	const origCalls = [];
	const pageConsole = {
		error: (...args) => origCalls.push(['error', ...args]),
		warn: (...args) => origCalls.push(['warn', ...args]),
	};
	const ctx = {
		ext: { collect: true },
		on: () => {},
		worker: async (_ns, _call, payload) => {
			reports.push(payload);
		},
	};

	const ec = mod.errorConsole(ctx, {
		win: null,
		console: pageConsole,
		contextUrl: () => 'chrome-extension://aaa/popup.html',
	});

	const cyclic = {};
	cyclic.self = cyclic;
	pageConsole.error('msg', new Error('boom'), { a: 1 }, cyclic);
	pageConsole.warn('careful');
	ec.listener(new TypeError('bad arg'));

	assert.equal(origCalls.length, 2);
	assert.equal(reports.length, 3);
	assert.equal(reports[0].severity, 'error');
	assert.ok(reports[0].message.includes('msg Error: boom {"a":1}'));
	assert.equal(reports[1].severity, 'warn');
	assert.equal(reports[1].message, 'careful');
	assert.equal(
		reports[2].message,
		'Error in event handler: TypeError: bad arg',
	);

	// Service worker skips wrapping console.warn.
	const swReports = [];
	const origWarn = () => {};
	const swConsole = { error: () => {}, warn: origWarn };
	mod.errorConsole(
		{
			ext: { collect: true },
			on: () => {},
			worker: async (_ns, _call, payload) => {
				swReports.push(payload);
			},
		},
		{
			win: null,
			console: swConsole,
			contextUrl: () => 'chrome-extension://aaa/sw.js',
			serviceWorker: true,
		},
	);
	assert.equal(swConsole.warn, origWarn);
	swConsole.error('sw err');
	assert.equal(swReports.length, 1);
	assert.equal(swReports[0].isServiceWorker, true);
});

test('errorConsole handles unhandledrejection with hidden preventDefault and promise prefix', () => {
	const winListeners = new Map();
	const reports = [];
	const win = {
		ErrorEvent: class FakeErrorEvent {},
		addEventListener: (type, fn) => winListeners.set(type, fn),
	};
	mod.errorConsole(
		{
			ext: { collect: true },
			on: () => {},
			worker: async (_ns, _call, payload) => {
				reports.push(payload);
			},
		},
		{
			win,
			console: null,
			contextUrl: () => 'chrome-extension://aaa/bg.html',
			hidden: () => true,
		},
	);

	let prevented = false;
	winListeners.get('unhandledrejection')({
		reason: new Error('rejected'),
		preventDefault: () => {
			prevented = true;
		},
	});
	assert.equal(prevented, true);
	assert.equal(reports.length, 1);
	assert.equal(reports[0].message, 'Uncaught (in promise) Error: rejected');
});
