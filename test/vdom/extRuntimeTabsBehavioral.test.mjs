import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadTabsApi() {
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

test('tabsApi resolves relative and chrome-extension URLs, falls back to active tab, and forwards ops', async () => {
	const { tabsApi, useNatives } = await loadTabsApi();
	useNatives({ Promise, JSON });
	const extId = 'a'.repeat(32);
	const hubCalls = [];
	let activeTab = { id: 7 };

	const ctx = {
		ext: { id: extId },
		url: `https://${extId}.invalid/popup.html`,
		place: { tab: { id: 4, url: 'https://example.test/' } },
		method: (fn) => fn,
		event: (name) => ({ api: { name } }),
		hub: async (name, ...args) => {
			hubCalls.push([name, ...args]);
			if (name === 'tabs.active') return activeTab;
			return { ok: true, name };
		},
	};

	const tabs = tabsApi(ctx);
	assert.equal(tabs.TAB_ID_NONE, -1);
	assert.equal(tabs.TAB_INDEX_NONE, -1);
	assert.equal(tabs.getCurrent().id, 4);
	assert.equal(await tabs.getZoom(), 1);

	await tabs.create({ url: 'options.html' });
	await tabs.create({ url: `chrome-extension://${extId}/page.html` });
	await tabs.update({ url: 'https://new.test/' });
	await tabs.update(9, { active: true });
	await tabs.reload();
	await tabs.goBack(5);
	await tabs.goForward();
	await tabs.remove([5, 6]);

	assert.deepEqual(hubCalls[0], [
		'tabs.create',
		{ url: `https://${extId}.invalid/options.html` },
	]);
	assert.deepEqual(hubCalls[1], [
		'tabs.create',
		{ url: `https://${extId}.invalid/page.html` },
	]);
	assert.deepEqual(hubCalls[2], ['tabs.active']);
	assert.deepEqual(hubCalls[3], [
		'tabs.update',
		7,
		{ url: 'https://new.test/' },
	]);
	assert.deepEqual(hubCalls[4], ['tabs.update', 9, { active: true }]);
	assert.deepEqual(hubCalls[5], ['tabs.active']);
	assert.deepEqual(hubCalls[6], ['tabs.reload', 7]);
	assert.deepEqual(hubCalls[7], ['tabs.back', 5]);
	assert.deepEqual(hubCalls[8], ['tabs.active']);
	assert.deepEqual(hubCalls[9], ['tabs.forward', 7]);
	assert.deepEqual(hubCalls[10], ['tabs.remove', [5, 6]]);

	activeTab = null;
	await assert.rejects(() => tabs.reload(), /No active tab/);
});
