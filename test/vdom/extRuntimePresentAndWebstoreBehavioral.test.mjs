import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { useNatives } from './src/extensions/runtime/natives.ts';
				export { shown, getterLike, setterLike, methodLike } from './src/extensions/runtime/present.ts';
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
	defineProperty: Object.defineProperty,
	getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
	setPrototypeOf: Object.setPrototypeOf,
	structuredClone: globalThis.structuredClone.bind(globalThis),
	setTimeout: globalThis.setTimeout.bind(globalThis),
	clearTimeout: globalThis.clearTimeout.bind(globalThis),
	callback: (fn) => fn,
	console: globalThis.console,
});

test('runtime present helpers create getter/setter/method descriptors and format shown values', () => {
	const id = 'abcdefghijklmnopabcdefghijklmnop';
	assert.equal(
		mod.shown(`https://${id}.invalid/popup.html`),
		`chrome-extension://${id}/popup.html`,
	);
	assert.equal(
		mod.shown(`blob:https://${id}.invalid/1234`),
		`blob:chrome-extension://${id}/1234`,
	);
	assert.equal(
		mod.shown('https://example.com/page'),
		'https://example.com/page',
	);

	const obj = {};
	let backing = 1;
	Object.defineProperty(obj, 'val', {
		get: mod.getterLike('val', () => backing),
		set: mod.setterLike('val', (v) => {
			backing = v;
		}),
		configurable: true,
	});
	assert.equal(obj.val, 1);
	obj.val = 42;
	assert.equal(obj.val, 42);

	function ping(x) {
		return x;
	}
	const fn = mod.methodLike(ping, (args) => `pong:${args[0]}`);
	assert.equal(fn('ok'), 'pong:ok');
	assert.equal(fn.name, 'ping');
	assert.equal(fn.length, 1);
});

test('runtime errors errorConsole collects listener errors and toggles collection', async () => {
	const emitted = [];
	const listeners = new Map();
	const ctx = {
		ext: { collect: true },
		on: (event, fn) => listeners.set(event, fn),
		worker: async (_ns, _method, payload) => {
			emitted.push(payload);
		},
	};
	const ec = mod.errorConsole(ctx, {
		contextUrl: () => 'https://example.com/bg.js',
	});
	ec.listener(new Error('boom'));
	assert.equal(emitted.length, 1);
	assert.ok(emitted[0].message.includes('boom'));
	assert.equal(emitted[0].severity, 'error');

	listeners.get('collect')({ on: false });
	ec.listener(new Error('ignored'));
	assert.equal(emitted.length, 1);
});
