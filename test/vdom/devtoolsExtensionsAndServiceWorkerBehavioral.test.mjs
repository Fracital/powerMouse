import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTsModule(path) {
	const result = await esbuild.build({
		entryPoints: [path],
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

const bridgeMod = await loadTsModule('src/devtools/CDPBridge.ts');
const extMod = await loadTsModule('src/devtools/domains/extensions.ts');
const swMod = await loadTsModule('src/devtools/domains/serviceWorker.ts');

test('registerExtensionsDomain ignores non-integer openPopup tabId and lists extensions', async () => {
	const bridge = new bridgeMod.CDPBridge();
	let receivedTabId = 'unset';
	const adapter = {
		getExtensions: async () => [],
		getBackgroundLogs: async () => [],
		subscribe: () => () => {},
		openPopup: async (_id, tabId) => {
			receivedTabId = tabId;
			return { tabId, url: 'chrome-extension://a/p.html' };
		},
	};
	extMod.registerExtensionsDomain(bridge, adapter, {
		maxLogsPerExtension: Number.NaN,
	});

	const enable = await bridge.dispatch({ id: 1, method: 'Extensions.enable' });
	assert.equal(enable.error, undefined);

	const badTab = await bridge.dispatch({
		id: 2,
		method: 'Extensions.openPopup',
		params: { extensionId: 'a', tabId: 1.5 },
	});
	assert.equal(badTab.error, undefined);
	assert.notEqual(receivedTabId, 1.5);

	const logs = await bridge.dispatch({
		id: 3,
		method: 'Extensions.getBackgroundLogs',
		params: { extensionId: 'a', limit: Number.POSITIVE_INFINITY },
	});
	assert.equal(logs.error, undefined);
	assert.deepEqual(logs.result?.logs, []);
});

test('registerServiceWorkerDomain handles enable/disable and non-finite maxFetchLogEntries', async () => {
	const bridge = new bridgeMod.CDPBridge();
	const adapter = {
		listRegistrations: () => [],
		getFetchLog: () => [],
		subscribe: () => () => {},
	};
	swMod.registerServiceWorkerDomain(bridge, adapter, {
		maxFetchLogEntries: Number.POSITIVE_INFINITY,
	});

	const enable = await bridge.dispatch({
		id: 1,
		method: 'ServiceWorker.enable',
	});
	assert.equal(enable.error, undefined);

	const disable = await bridge.dispatch({
		id: 2,
		method: 'ServiceWorker.disable',
	});
	assert.equal(disable.error, undefined);
});
