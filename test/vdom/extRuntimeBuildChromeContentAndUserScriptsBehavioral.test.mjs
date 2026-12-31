import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { useNatives } from './src/extensions/runtime/natives.ts';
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
	JSON: globalThis.JSON,
	Reflect: globalThis.Reflect,
	Error: globalThis.Error,
	TypeError: globalThis.TypeError,
	Promise: globalThis.Promise,
	ownKeys: globalThis.Reflect.ownKeys,
	defineProperty: Object.defineProperty,
	getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
	setPrototypeOf: Object.setPrototypeOf,
	structuredClone: globalThis.structuredClone.bind(globalThis),
	setTimeout: globalThis.setTimeout.bind(globalThis),
	clearTimeout: globalThis.clearTimeout.bind(globalThis),
	userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
	randomUUID: () => '00000000-0000-4000-8000-000000000001',
	callback: (fn) => fn,
	console: globalThis.console,
});

function makeCtx({
	kind = 'page',
	permissions = [],
	manifestVersion = 3,
	manifestExtra = {},
} = {}) {
	const calls = [];
	const events = new Map();
	return {
		calls,
		kind,
		invalidated: false,
		lastError: undefined,
		lastErrorChecked: false,
		ext: {
			id: 'a'.repeat(32),
			name: 'ChromeExt',
			uiLocale: 'en',
			permissions,
			manifest: {
				name: 'ChromeExt',
				version: '1.0',
				manifest_version: manifestVersion,
				...manifestExtra,
			},
			messages: [],
		},
		sync: (fn) => fn,
		method:
			(fn, { voidResult = false } = {}) =>
			async (...args) => {
				const value = await fn(...args);
				return voidResult ? undefined : value;
			},
		event: (name) => {
			if (!events.has(name)) events.set(name, { api: { name }, dispatch() {} });
			return events.get(name);
		},
		on() {},
		worker: async (area, name, ...args) => {
			calls.push({ area, name, args });
			return 'ignored-for-void';
		},
		hub: async () => undefined,
	};
}

test('buildChrome content context hides unread namespaces after invalidation and exposes dom.openOrClosedShadowRoot', () => {
	const ctx = makeCtx({ kind: 'content' });
	const chrome = mod.buildChrome(ctx);

	const sr = { mode: 'open' };
	assert.equal(chrome.dom.openOrClosedShadowRoot({ shadowRoot: sr }), sr);
	assert.equal(chrome.dom.openOrClosedShadowRoot({}), null);

	// Read runtime before invalidation; leave storage and i18n unread
	const rt = chrome.runtime;
	assert.ok(rt);

	ctx.invalidated = true;
	assert.equal(chrome.runtime, rt);
	assert.equal(chrome.storage, undefined);
	assert.equal(chrome.i18n, undefined);
});

test('buildChrome mounts userScripts with validation errors, voidResult, and menus alias', async () => {
	const ctx = makeCtx({
		kind: 'page',
		permissions: ['userScripts', 'contextMenus', 'activeTab'],
	});
	const chrome = mod.buildChrome(ctx);

	assert.equal(chrome.menus, chrome.contextMenus);
	assert.equal('activeTab' in chrome, false);
	assert.ok(chrome.userScripts);

	await assert.rejects(
		() => chrome.userScripts.execute({ target: { tabId: 1 }, js: [] }),
		/At least one js source is required\./,
	);
	await assert.rejects(
		() =>
			chrome.userScripts.execute({
				target: { tabId: 1 },
				js: [{ code: '1' }, { file: 'a.js' }],
			}),
		/all code or all files\./,
	);

	assert.equal(await chrome.userScripts.register([{ id: 'u1' }]), undefined);
	assert.deepEqual(ctx.calls, [
		{ area: 'userScripts', name: 'register', args: [[{ id: 'u1' }]] },
	]);
});
