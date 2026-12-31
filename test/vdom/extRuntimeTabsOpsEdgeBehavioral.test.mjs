import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { useNatives } from './src/extensions/runtime/natives.ts';
				export { tabsApi } from './src/extensions/runtime/api.ts';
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
	randomUUID: () => '00000000-0000-4000-8000-000000000001',
	callback: (fn) => fn,
	console: globalThis.console,
});

function makeCtx({
	activeTab = { id: 9, url: 'https://example.com/' },
	placeTab = null,
} = {}) {
	const calls = [];
	const events = new Map();
	return {
		calls,
		url: 'https://host.test/ext/popup.html',
		place: { tabId: placeTab?.id ?? -1, frameId: 0, tab: placeTab },
		ext: {
			id: 'a'.repeat(32),
			name: 'TabsExt',
			manifest: { manifest_version: 3 },
		},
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
		hub: async (name, ...args) => {
			calls.push({ name, args });
			if (name === 'tabs.active') return activeTab;
			if (name === 'tabs.get')
				return { id: args[0], url: `https://tab${args[0]}.example/` };
			if (name === 'tabs.create') return { id: 100, ...args[0] };
			if (name === 'windows.get') return { id: 1, focused: true };
			return { ok: true };
		},
	};
}

test('tabsApi resolves URLs, active tab fallback, and duplicate/highlight/move/discard/zoom helpers', async () => {
	const ctx = makeCtx({ placeTab: { id: 7, url: 'https://place.example/' } });
	const tabs = mod.tabsApi(ctx);
	const extId = 'a'.repeat(32);

	assert.equal(tabs.TAB_ID_NONE, -1);
	assert.equal(tabs.MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND, 2);
	assert.deepEqual(await tabs.getCurrent(), {
		id: 7,
		url: 'https://place.example/',
	});

	await tabs.create({ url: 'options.html' });
	await tabs.create({ url: `chrome-extension://${extId}/page.html` });
	await tabs.create();
	await tabs.update({ active: true, url: 'panel.html' });
	await tabs.reload();
	await tabs.goBack(3);
	await tabs.goForward();
	await tabs.remove([1, 2]);

	assert.deepEqual(ctx.calls.slice(0, 3), [
		{
			name: 'tabs.create',
			args: [{ url: 'https://host.test/ext/options.html' }],
		},
		{
			name: 'tabs.create',
			args: [{ url: `https://${extId}.invalid/page.html` }],
		},
		{ name: 'tabs.create', args: [{ url: 'about:blank' }] },
	]);
	assert.deepEqual(ctx.calls[4], {
		name: 'tabs.update',
		args: [9, { active: true, url: 'https://host.test/ext/panel.html' }],
	});
	assert.deepEqual(ctx.calls[6], { name: 'tabs.reload', args: [9] });
	assert.deepEqual(ctx.calls[7], { name: 'tabs.back', args: [3] });
	assert.deepEqual(ctx.calls[9], { name: 'tabs.forward', args: [9] });
	assert.deepEqual(ctx.calls[10], { name: 'tabs.remove', args: [[1, 2]] });

	assert.equal(await tabs.setZoom(9, 1.5), undefined);
	assert.equal(await tabs.getZoom(), 1);
	assert.deepEqual(await tabs.getZoomSettings(), {
		mode: 'automatic',
		scope: 'per-origin',
		defaultZoomFactor: 1,
	});
	assert.equal(await tabs.detectLanguage(), 'und');
	assert.equal(await tabs.discard(), undefined);
	assert.deepEqual(await tabs.discard(4), {
		id: 4,
		url: 'https://tab4.example/',
	});
	assert.deepEqual(await tabs.duplicate(4), {
		id: 100,
		url: 'https://tab4.example/',
	});
	assert.deepEqual(await tabs.highlight({ tabs: [5, 6] }), {
		id: 1,
		focused: true,
	});
	assert.deepEqual(await tabs.move([4, 5]), [
		{ id: 4, url: 'https://tab4.example/' },
		{ id: 5, url: 'https://tab5.example/' },
	]);
	assert.deepEqual(await tabs.move(6), { id: 6, url: 'https://tab6.example/' });
	await assert.rejects(
		() => tabs.captureVisibleTab(),
		/captureVisibleTab is not supported by STomp\./,
	);
});

test('tabsApi throws No active tab when active fallback has no tab', async () => {
	const ctx = makeCtx({ activeTab: null, placeTab: null });
	const tabs = mod.tabsApi(ctx);
	assert.equal(await tabs.getCurrent(), undefined);
	await assert.rejects(() => tabs.reload(), /No active tab\./);
	await assert.rejects(() => tabs.update({ active: true }), /No active tab\./);
});
