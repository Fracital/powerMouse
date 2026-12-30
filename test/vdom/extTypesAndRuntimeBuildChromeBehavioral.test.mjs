import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { useNatives } from './src/extensions/runtime/natives.ts';
				export { ExtensionError, serviceWorkerPage, EXTENSION_HOST_SUFFIX } from './src/extensions/types.ts';
				export { buildChrome } from './src/extensions/runtime/api.ts';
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
	setPrototypeOf: Object.setPrototypeOf,
	JSON: globalThis.JSON,
	Reflect: globalThis.Reflect,
	TypeError: globalThis.TypeError,
	structuredClone: globalThis.structuredClone.bind(globalThis),
	setTimeout: globalThis.setTimeout.bind(globalThis),
	clearTimeout: globalThis.clearTimeout.bind(globalThis),
	language: 'en-US',
	languages: ['en-US', 'en'],
	callback: (fn) => fn,
	console: globalThis.console,
});

function makeCtx(manifestVersion) {
	const events = new Map();
	return {
		tabs: new Map(),
		peers: new Map(),
		ext: {
			id: 'abcdefabcdefabcdefabcdefabcdefab',
			uiLocale: 'en',
			base: 'chrome-extension://abcdefabcdefabcdefabcdefabcdefab/',
			permissions: ['storage', 'tabs', 'scripting'],
			manifest: {
				name: 'Test Ext',
				version: '1.0',
				manifest_version: manifestVersion,
			},
			messages: {},
		},
		sync: (fn) => fn,
		method:
			(fn) =>
			async (...args) =>
				fn(...args),
		event: (name) => {
			if (!events.has(name)) {
				events.set(name, { api: {}, dispatch() {} });
			}
			return events.get(name);
		},
		worker: async () => null,
		frame: async () => null,
		hub: async () => null,
		on() {},
		off() {},
	};
}

test('extensions types ExtensionError and serviceWorkerPage escape script URL safely', () => {
	assert.equal(mod.EXTENSION_HOST_SUFFIX, '.invalid');
	const err = new mod.ExtensionError('bad_package', 'corrupt crx');
	assert.ok(err instanceof Error);
	assert.equal(err.code, 'bad_package');
	assert.equal(err.message, 'corrupt crx');

	const page = mod.serviceWorkerPage('dir/sub/../bg.js?a=1');
	assert.equal(page, 'dir/_generated_service_worker.html');
});

test('runtime buildChrome exposes action for MV3 and browserAction for MV2', () => {
	const mv3 = mod.buildChrome(makeCtx(3));
	assert.ok(mv3.runtime && mv3.storage && mv3.i18n);
	assert.ok(mv3.action && mv3.scripting && mv3.offscreen);
	assert.equal(mv3.browserAction, undefined);

	const mv2 = mod.buildChrome(makeCtx(2));
	assert.ok(mv2.browserAction);
	assert.equal(mv2.action, undefined);
});
