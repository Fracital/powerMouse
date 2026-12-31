import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadApi() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { actionApi } from './src/extensions/runtime/api.ts';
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

test('actionApi validates badge UTF-8 byte limits, converts color formats, and falls back title to ext.name', async () => {
	const { actionApi, useNatives } = await loadApi();
	useNatives({ Promise, JSON, Error, Reflect });

	const state = new Map();
	const getState = (tabId) => {
		const key = tabId ?? 'global';
		let s = state.get(key);
		if (!s) state.set(key, (s = {}));
		return s;
	};
	const ctx = {
		ext: { id: 'a'.repeat(32), name: 'Default Ext', manifest: {} },
		method(run, opts = {}) {
			return (...args) =>
				Promise.resolve()
					.then(() => run(...args))
					.then((v) => (opts.voidResult ? undefined : v));
		},
		event: (name) => ({ api: { name } }),
		hub: async (name, tabId, patch) => {
			if (name === 'action.set') Object.assign(getState(tabId), patch);
			if (name === 'action.get') return getState(tabId);
			return undefined;
		},
	};

	const action = actionApi(ctx, 'action');

	// Badge text UTF-8 byte limit (26 4-byte emoji = 104 bytes > 100).
	assert.equal(await action.setBadgeText({ text: 'ok' }), undefined);
	assert.equal(await action.getBadgeText(), 'ok');
	await assert.rejects(
		() => action.setBadgeText({ text: '😀'.repeat(26) }),
		/104 bytes which exceeds the limit of 100 bytes/,
	);

	// Empty badgeColor returns [0,0,0,0].
	assert.deepEqual(await action.getBadgeBackgroundColor(), [0, 0, 0, 0]);

	// Named color -> hex -> RGBA array.
	await action.setBadgeBackgroundColor({ color: '  RED  ' });
	assert.deepEqual(await action.getBadgeBackgroundColor(), [255, 0, 0, 255]);

	// RGBA array -> css rgba() -> RGBA array.
	await action.setBadgeTextColor({ tabId: 2, color: [10, 20, 30, 128] });
	assert.deepEqual(
		await action.getBadgeTextColor({ tabId: 2 }),
		[10, 20, 30, 128],
	);

	// 4-digit shorthand hex with alpha.
	getState(3).badgeColor = '#0f08';
	assert.deepEqual(
		await action.getBadgeBackgroundColor({ tabId: 3 }),
		[0, 255, 0, 136],
	);

	// Invalid color rejected.
	await assert.rejects(
		() => action.setBadgeBackgroundColor({ color: 'not-a-color' }),
		/could not be parsed/,
	);

	// Title fallback to ext.name.
	assert.equal(await action.getTitle(), 'Default Ext');
	await action.setTitle({ title: 'Custom' });
	assert.equal(await action.getTitle(), 'Custom');
});
