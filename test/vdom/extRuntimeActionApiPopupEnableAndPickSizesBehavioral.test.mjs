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

test('actionApi manages popup paths, enable/show toggles, user settings, and empty setIcon rejection', async () => {
	const { actionApi, useNatives } = await loadApi();
	useNatives({ Promise, JSON, Error, Reflect });

	const extId = 'a'.repeat(32);
	const state = new Map();
	const hubCalls = [];
	const getState = (tabId) => {
		const key = tabId ?? 'global';
		let s = state.get(key);
		if (!s) state.set(key, (s = {}));
		return s;
	};
	const ctx = {
		ext: { id: extId, name: 'Test Ext', manifest: {} },
		method(run, opts = {}) {
			return (...args) =>
				Promise.resolve()
					.then(() => run(...args))
					.then((v) => (opts.voidResult ? undefined : v));
		},
		event: (name) => ({ api: { name } }),
		hub: async (name, a, b) => {
			hubCalls.push([name, a, b]);
			if (name === 'action.set') Object.assign(getState(a), b);
			if (name === 'action.get') return getState(a);
			if (name === 'action.settings') return { isOnToolbar: true };
			return undefined;
		},
	};

	const action = actionApi(ctx, 'action');

	// Popup path stripping & normalization.
	assert.equal(
		await action.setPopup({
			popup: `chrome-extension://${extId}/ui/./popup.html`,
		}),
		undefined,
	);
	assert.equal(
		await action.getPopup(),
		`chrome-extension://${extId}/ui/popup.html`,
	);

	await action.setPopup({
		tabId: 4,
		popup: `https://${extId}.invalid/alt.html`,
	});
	assert.equal(
		await action.getPopup({ tabId: 4 }),
		`chrome-extension://${extId}/alt.html`,
	);

	await action.setPopup({ tabId: 4, popup: '' });
	assert.equal(await action.getPopup({ tabId: 4 }), '');

	// enable/disable/isEnabled/show/hide.
	assert.equal(await action.enable(), undefined);
	assert.equal(await action.isEnabled(), true);
	assert.equal(await action.disable(2), undefined);
	assert.equal(await action.isEnabled(2), false);
	assert.equal(await action.show(2), undefined);
	assert.equal(await action.isEnabled(2), true);
	assert.equal(await action.hide(2), undefined);
	assert.equal(await action.isEnabled(2), false);

	// openPopup & getUserSettings & events.
	assert.equal(await action.openPopup(), undefined);
	assert.deepEqual(hubCalls[hubCalls.length - 1], ['openPopup', {}, undefined]);
	assert.deepEqual(await action.getUserSettings(), { isOnToolbar: true });
	assert.equal(action.onClicked.name, 'action.onClicked');
	assert.equal(
		action.onUserSettingsChanged.name,
		'action.onUserSettingsChanged',
	);

	// Empty setIcon rejected.
	await assert.rejects(
		() => action.setIcon({}),
		/Either path or imageData must be specified/,
	);
});
