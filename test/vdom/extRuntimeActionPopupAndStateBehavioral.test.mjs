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

test('actionApi manages popup paths, enable/disable/show/hide, settings, and setIcon validation', async () => {
	const { actionApi, useNatives } = await loadActionApi();
	useNatives({ Promise, JSON });
	const extId = 'a'.repeat(32);
	const state = { popup: null, enabled: true };
	const hubCalls = [];
	const ctx = {
		ext: { id: extId, name: 'ActExt' },
		method: (fn) => fn,
		event: (name) => ({ api: { name } }),
		hub: async (name, tabId, patch) => {
			hubCalls.push([name, tabId, patch]);
			if (name === 'action.get') return state;
			if (name === 'action.settings') return { isOnToolbar: true };
			if (patch) Object.assign(state, patch);
			return undefined;
		},
	};
	const action = actionApi(ctx, 'action');

	await assert.rejects(
		() => action.setIcon({}),
		/Either path or imageData must be specified/,
	);

	await action.setPopup({
		popup: `chrome-extension://${extId}/ui/../pop.html`,
	});
	assert.equal(state.popup, 'pop.html');
	assert.equal(
		await action.getPopup({}),
		`chrome-extension://${extId}/pop.html`,
	);

	await action.setPopup({ popup: `https://${extId}.invalid/alt.html` });
	assert.equal(state.popup, 'alt.html');
	await action.setPopup({ popup: '' });
	assert.equal(await action.getPopup({}), '');

	await action.disable(3);
	assert.equal(state.enabled, false);
	assert.equal(await action.isEnabled(3), false);
	await action.enable(3);
	assert.equal(state.enabled, true);
	await action.hide(4);
	assert.equal(state.enabled, false);
	await action.show(4);
	assert.equal(state.enabled, true);

	assert.deepEqual(await action.getUserSettings(), { isOnToolbar: true });
	await action.openPopup({ windowId: 2 });
	assert.deepEqual(hubCalls[hubCalls.length - 1], [
		'openPopup',
		{ windowId: 2 },
		undefined,
	]);
});
