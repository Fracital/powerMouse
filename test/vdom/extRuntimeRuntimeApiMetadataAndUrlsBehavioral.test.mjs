import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadApi() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { runtimeApi } from './src/extensions/runtime/api.ts';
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

test('runtimeApi exposes metadata, filters getContexts, tracks lastError, and handles invalidated content scripts', async () => {
	const { runtimeApi, useNatives } = await loadApi();
	useNatives({
		Promise,
		JSON,
		Error,
		Reflect,
		defineProperty: Object.defineProperty,
	});

	const extId = 'a'.repeat(32);
	const otherId = 'b'.repeat(32);
	const manifest = { name: 'My Ext', permissions: ['tabs'] };
	const hubCalls = [];
	const extCtx = {
		kind: 'background',
		ext: { id: extId, manifest },
		lastError: { message: 'oops' },
		lastErrorChecked: false,
		peers: new Map([
			[
				'popup-1',
				{
					ctx: 'popup-1',
					kind: 'popup',
					tabId: 2,
					frameId: 0,
					url: `https://${extId}.invalid/popup.html`,
				},
			],
			[
				'cs-1',
				{
					ctx: 'cs-1',
					kind: 'content',
					tabId: 2,
					frameId: 0,
					url: 'https://site.test/',
				},
			],
		]),
		presence: () => ({
			ctx: 'bg-1',
			kind: 'background',
			tabId: -1,
			frameId: -1,
			url: `https://${extId}.invalid/sw.js`,
		}),
		sync: (fn) => fn,
		method(run, opts = {}) {
			return (...args) =>
				Promise.resolve()
					.then(() => run(...args))
					.then((v) => (opts.voidResult ? undefined : v));
		},
		event: (name) => ({ api: { name } }),
		hub: async (...args) => {
			hubCalls.push(args);
		},
	};

	const rt = runtimeApi(extCtx);
	assert.equal(rt.id, extId);
	assert.equal(rt.dynamicId, extId);
	assert.equal(rt.getURL('a.html'), `chrome-extension://${extId}/a.html`);
	assert.equal(rt.ContextType.OFFSCREEN_DOCUMENT, 'OFFSCREEN_DOCUMENT');
	assert.equal(rt.OnInstalledReason.INSTALL, 'install');
	assert.equal(rt.PlatformOs.LINUX, 'linux');

	// Defensive copy on getManifest.
	const gotManifest = rt.getManifest();
	gotManifest.permissions.push('cookies');
	assert.deepEqual(manifest.permissions, ['tabs']);

	// lastError sets lastErrorChecked.
	assert.equal(extCtx.lastErrorChecked, false);
	assert.deepEqual(rt.lastError, { message: 'oops' });
	assert.equal(extCtx.lastErrorChecked, true);

	assert.equal(await rt.openOptionsPage(), undefined);
	assert.equal(await rt.setUninstallURL('https://a.test'), undefined);
	assert.deepEqual(await rt.requestUpdateCheck(), { status: 'no_update' });
	assert.deepEqual(hubCalls, [['openOptions']]);

	// getContexts excludes content scripts and filters by contextTypes.
	const allCtxs = await rt.getContexts();
	assert.equal(allCtxs.length, 2);
	const popups = await rt.getContexts({ contextTypes: ['POPUP'] });
	assert.equal(popups.length, 1);
	assert.equal(popups[0].documentUrl, `chrome-extension://${extId}/popup.html`);
	assert.equal(popups[0].windowId, 1);

	// Cross-extension sendMessage rejected.
	await assert.rejects(
		() => rt.sendMessage(otherId, { hi: 1 }),
		/Messaging another extension is not supported/,
	);

	// Content script hides privileged APIs and clears id when invalidated.
	const csCtx = {
		...extCtx,
		kind: 'content',
		invalidated: false,
	};
	const csRt = runtimeApi(csCtx);
	assert.equal('getContexts' in csRt, false);
	assert.equal('openOptionsPage' in csRt, false);
	assert.equal('onInstalled' in csRt, false);
	assert.equal(csRt.id, extId);
	csCtx.invalidated = true;
	assert.equal(csRt.id, undefined);
});
