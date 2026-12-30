import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { CDPBridge, CDP_ERROR_CODES } from './src/devtools/CDPBridge.ts';
				export { registerNetworkRuntimeDomains } from './src/devtools/domains/networkRuntime.ts';
				export { registerServiceWorkerDomain } from './src/devtools/domains/serviceWorker.ts';
				export { registerExtensionsDomain } from './src/devtools/domains/extensions.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('networkRuntime domain handles malformed params, __proto__ payloads, and enable/disable lifecycle', async () => {
	const { CDPBridge, registerNetworkRuntimeDomains } = await loadModules();
	const bridge = new CDPBridge({ discoverTargets: false });
	const reg = registerNetworkRuntimeDomains(bridge, {
		network: {
			getResponseBody: () => null,
			subscribe: () => () => {},
		},
		realm: {
			evaluate: () => 'ok',
			callFunctionOn: async () => ({ type: 'undefined' }),
			getProperties: async () => [],
			subscribeConsole: () => () => {},
			subscribeExceptions: () => () => {},
		},
		page: {
			getFrameTree: () => ({
				frame: {
					id: 'f1',
					loaderId: 'l1',
					url: 'https://example.test/',
					securityOrigin: 'https://example.test',
					mimeType: 'text/html',
				},
			}),
			navigate: async () => ({ frameId: 'f1' }),
			reload: async () => {},
			captureScreenshot: async () => '',
		},
		storage: {
			getCookies: async () => [],
			setCookie: async () => true,
			deleteCookies: async () => {},
			clearCookies: async () => {},
			getStorageItems: async () => [],
			setStorageItem: async () => {},
			removeStorageItem: async () => {},
			clearStorage: async () => {},
		},
	});

	assert.ok(
		(await bridge.dispatch({ id: 1, method: 'Network.enable' })).result,
	);
	assert.ok(
		(await bridge.dispatch({ id: 2, method: 'Runtime.enable' })).result,
	);

	const badBody = await bridge.dispatch({
		id: 3,
		method: 'Network.getResponseBody',
		params: JSON.parse('{"__proto__":{"polluted":true}}'),
	});
	assert.equal(Object.prototype.polluted, undefined);
	assert.ok(badBody.error);

	const evalRes = await bridge.dispatch({
		id: 4,
		method: 'Runtime.evaluate',
		params: { expression: '"ok"' },
	});
	assert.equal(evalRes.result.result.value, 'ok');

	const nullParams = await bridge.dispatch({
		id: 5,
		method: 'Runtime.evaluate',
		params: null,
	});
	assert.ok(nullParams.error);

	reg.dispose();
	bridge.dispose();
});

test('serviceWorker and extensions domains handle malformed params and __proto__ safely', async () => {
	const { CDPBridge, registerServiceWorkerDomain, registerExtensionsDomain } =
		await loadModules();
	const bridge = new CDPBridge({ discoverTargets: false });

	const swReg = registerServiceWorkerDomain(bridge, {
		listRegistrations: () => [],
		listVersions: () => [],
		listFetchLog: () => [],
		startWorker: async () => {},
		stopWorker: async () => {},
		skipWaiting: async () => {},
		updateRegistration: async () => {},
		unregister: async () => {},
		subscribe: () => () => {},
	});

	const extReg = registerExtensionsDomain(bridge, {
		list: () => [],
		setEnabled: async () => {},
		getPermissions: async () => ({ permissions: [], hostPermissions: [] }),
		reload: async () => {},
		getLogs: () => [],
		subscribe: () => () => {},
	});

	assert.ok(
		(await bridge.dispatch({ id: 1, method: 'ServiceWorker.enable' })).result,
	);
	assert.ok(
		(
			await bridge.dispatch({
				id: 2,
				method: 'ServiceWorker.startWorker',
				params: JSON.parse('{"__proto__":{"polluted":true}}'),
			})
		).error,
	);
	assert.equal(Object.prototype.polluted, undefined);

	assert.ok(
		(await bridge.dispatch({ id: 3, method: 'Extensions.listExtensions' }))
			.result,
	);
	assert.ok(
		(
			await bridge.dispatch({
				id: 4,
				method: 'Extensions.setEnabled',
				params: { extensionId: 123, enabled: true },
			})
		).error,
	);

	swReg.dispose();
	extReg.dispose();
	bridge.dispose();
});
