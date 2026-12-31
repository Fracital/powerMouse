import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadApi() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { tabsApi } from './src/extensions/runtime/api.ts';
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

test('tabsApi resolves URLs, falls back to active tab, and returns void on navigation calls', async () => {
	const { tabsApi, useNatives } = await loadApi();
	useNatives({ Promise, JSON, Error, Reflect });

	const extId = 'a'.repeat(32);
	const hubCalls = [];
	let activeTab = { id: 7 };
	const ctx = {
		url: `https://${extId}.invalid/pages/index.html`,
		place: { tab: { id: 3 } },
		method(run, opts = {}) {
			return (...args) =>
				Promise.resolve()
					.then(() => run(...args))
					.then((v) => (opts.voidResult ? undefined : v));
		},
		event: (name) => ({ api: { name } }),
		hub: async (...args) => {
			hubCalls.push(args);
			if (args[0] === 'tabs.active') return activeTab;
			return { ok: true };
		},
	};

	const tabs = tabsApi(ctx);
	assert.equal(tabs.TAB_ID_NONE, -1);
	assert.equal(tabs.TAB_INDEX_NONE, -1);
	assert.equal(tabs.MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND, 2);
	assert.deepEqual(await tabs.getCurrent(), { id: 3 });
	ctx.place.tab = null;
	assert.equal(await tabs.getCurrent(), undefined);

	// create URL resolution: chrome-extension://, relative, default about:blank.
	await tabs.create({ url: `chrome-extension://${extId}/popup.html` });
	await tabs.create({ url: 'sub.html' });
	await tabs.create(null);
	assert.deepEqual(hubCalls.slice(0, 3), [
		['tabs.create', { url: `https://${extId}.invalid/popup.html` }],
		['tabs.create', { url: `https://${extId}.invalid/pages/sub.html` }],
		['tabs.create', { url: 'about:blank' }],
	]);

	// update overloaded signatures + active tab fallback.
	await tabs.update({
		active: true,
		url: `chrome-extension://${extId}/a.html`,
	});
	await tabs.update(9, { pinned: true });
	assert.deepEqual(hubCalls.slice(-2), [
		[
			'tabs.update',
			7,
			{ active: true, url: `https://${extId}.invalid/a.html` },
		],
		['tabs.update', 9, { pinned: true }],
	]);

	// reload/goBack/goForward/remove return undefined.
	assert.equal(await tabs.reload(), undefined);
	assert.equal(await tabs.goBack(5), undefined);
	assert.equal(await tabs.goForward(), undefined);
	assert.equal(await tabs.remove([1, 2]), undefined);

	// No active tab rejects cleanly.
	activeTab = null;
	await assert.rejects(() => tabs.update({ active: true }), /No active tab/);
});
