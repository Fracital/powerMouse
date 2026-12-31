import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { useNatives } from './src/extensions/runtime/natives.ts';
				export { windowsApi, buildChrome } from './src/extensions/runtime/api.ts';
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
	structuredClone: globalThis.structuredClone.bind(globalThis),
	setTimeout: globalThis.setTimeout.bind(globalThis),
	clearTimeout: globalThis.clearTimeout.bind(globalThis),
	userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
	randomUUID: () => '00000000-0000-4000-8000-000000000001',
	callback: (fn) => fn,
	console: globalThis.console,
});

function makeCtx(permissions = ['bookmarks', 'history']) {
	const calls = [];
	const events = new Map();
	return {
		calls,
		kind: 'page',
		ext: {
			id: 'a'.repeat(32),
			name: 'WinStubExt',
			uiLocale: 'en',
			permissions,
			manifest: {
				name: 'WinStubExt',
				version: '1.0',
				manifest_version: 3,
				permissions,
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
		hub: async (name, ...args) => {
			calls.push({ name, args });
			if (name === 'windows.get') return { id: 1, populate: args[0] };
			return { ok: true };
		},
		worker: async () => undefined,
	};
}

test('windowsApi forwards get/getCurrent/getLastFocused/getAll/create/update/remove', async () => {
	const ctx = makeCtx();
	const win = mod.windowsApi(ctx);

	assert.equal(win.WINDOW_ID_NONE, -1);
	assert.equal(win.WINDOW_ID_CURRENT, -2);
	assert.deepEqual(await win.get(1, { populate: true }), {
		id: 1,
		populate: true,
	});
	assert.deepEqual(await win.getCurrent(), { id: 1, populate: false });
	assert.deepEqual(await win.getLastFocused({ populate: true }), {
		id: 1,
		populate: true,
	});
	assert.deepEqual(await win.getAll({ populate: false }), [
		{ id: 1, populate: false },
	]);
	assert.deepEqual(
		await win.create({ url: ['https://a.test/', 'https://b.test/'] }),
		{
			id: 1,
			populate: true,
		},
	);
	assert.deepEqual(await win.create({ url: 'https://c.test/' }), {
		id: 1,
		populate: true,
	});
	assert.deepEqual(await win.create(null), { id: 1, populate: true });
	assert.deepEqual(await win.update(1, { focused: true }), {
		id: 1,
		populate: false,
	});
	assert.equal(await win.remove(1), undefined);
	assert.equal(win.onFocusChanged.name, 'windows.onFocusChanged');

	assert.deepEqual(
		ctx.calls.filter((c) => c.name === 'tabs.create').map((c) => c.args[0].url),
		['https://a.test/', 'https://b.test/', 'https://c.test/'],
	);
});

test('buildChrome stubNamespace returns event apis, ignores then/symbols, and answers list/setting calls', async () => {
	const ctx = makeCtx(['bookmarks', 'privacy']);
	const chrome = mod.buildChrome(ctx);
	const bookmarks = chrome.bookmarks;

	assert.equal(bookmarks.then, undefined);
	assert.equal(bookmarks[Symbol.toStringTag], undefined);
	assert.equal(bookmarks.onCreated.name, 'bookmarks.onCreated');
	assert.deepEqual(await bookmarks.getAll(), []);
	assert.equal(await bookmarks.getTree(), undefined);

	const cbResult = await new Promise((resolve) => {
		const ret = bookmarks.query({ text: 'x' }, resolve);
		assert.equal(ret, undefined);
	});
	assert.deepEqual(cbResult, []);

	const setting = chrome.privacy.websites.thirdPartyCookiesAllowed;
	assert.equal(
		(await setting.get({})).levelOfControl,
		'controllable_by_this_extension',
	);
	await setting.set({ value: false });
	assert.deepEqual(await setting.get({}), {
		value: false,
		levelOfControl: 'controlled_by_this_extension',
	});
	await setting.clear({});
	assert.equal(
		(await setting.get({})).levelOfControl,
		'controllable_by_this_extension',
	);
});
