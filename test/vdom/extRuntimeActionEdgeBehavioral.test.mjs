import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadActionApi() {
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

test('actionApi enforces UTF-8 badge limit, converts named/hex/array colors, and falls back to ext.name', async () => {
	const { actionApi, useNatives } = await loadActionApi();
	useNatives({ Promise, JSON });
	const state = { badgeColor: '#0f0', badgeTextColor: null, title: undefined };
	const hubCalls = [];
	const ctx = {
		ext: { id: 'a'.repeat(32), name: 'MyExt' },
		method: (fn) => fn,
		event: (name) => ({ api: { name } }),
		hub: async (name, tabId, patch) => {
			hubCalls.push([name, tabId, patch]);
			if (name === 'action.get') return state;
			if (patch) Object.assign(state, patch);
			return undefined;
		},
	};
	const action = actionApi(ctx, 'action');

	// 26 4-byte emoji = 104 bytes -> rejected.
	assert.throws(
		() => action.setBadgeText({ text: '\u{1F600}'.repeat(26) }),
		/104 bytes/,
	);
	await action.setBadgeText({ tabId: 2, text: 'ok' });
	assert.deepEqual(hubCalls[0], ['action.set', 2, { badgeText: 'ok' }]);

	await action.setBadgeBackgroundColor({ color: 'blue' });
	assert.equal(state.badgeColor, '#0000ff');
	assert.deepEqual(await action.getBadgeBackgroundColor({}), [0, 0, 255, 255]);

	await action.setBadgeBackgroundColor({ color: [10, 20, 30, 128] });
	assert.equal(state.badgeColor, 'rgba(10, 20, 30, 0.5019607843137255)');
	assert.throws(
		() => action.setBadgeBackgroundColor({ color: 'not-a-color' }),
		/could not be parsed/,
	);

	// 3-digit hex expansion and null fallback.
	state.badgeColor = '#0f0';
	assert.deepEqual(await action.getBadgeBackgroundColor({}), [0, 255, 0, 255]);
	assert.deepEqual(await action.getBadgeTextColor({}), [0, 0, 0, 0]);

	assert.equal(await action.getTitle({}), 'MyExt');
});
