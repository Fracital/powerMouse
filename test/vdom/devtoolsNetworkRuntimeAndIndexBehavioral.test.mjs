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
const nrMod = await loadTsModule('src/devtools/domains/networkRuntime.ts');

test('registerNetworkRuntimeDomains clamps maxCachedBodies and handles enable/disable', async () => {
	const bridge = new bridgeMod.CDPBridge();
	const received = [];
	const doc = {
		nodeId: 1,
		nodeType: 9,
		nodeName: '#document',
		childNodes: [],
		styleSheets: [],
		getRoot: () => doc,
		querySelector: () => null,
		querySelectorAll: () => [],
		getComputedStyle: () => ({}),
		subscribe: () => () => {},
	};
	const adapters = {
		network: {
			subscribe: () => () => {},
			getResponseBody: async () => null,
		},
		realm: {
			evaluate: async (expr) => ({ result: { type: 'string', value: expr } }),
			subscribeConsole: () => () => {},
			subscribeException: () => () => {},
		},
		page: {
			getFrameTree: () => ({
				frame: {
					id: 'f1',
					url: 'https://example.com/',
					securityOrigin: 'https://example.com',
					mimeType: 'text/html',
				},
			}),
			navigate: async () => ({ frameId: 'f1' }),
			reload: async () => {},
		},
		storage: {
			getCookies: async () => [],
			setCookie: async (cookie) => {
				received.push(cookie);
				return true;
			},
			deleteCookie: async () => true,
			clearDataForOrigin: async () => {},
		},
		document: doc,
	};
	nrMod.registerNetworkRuntimeDomains(bridge, adapters, {
		maxCachedBodies: Number.NaN,
	});

	assert.equal(
		(await bridge.dispatch({ id: 1, method: 'Network.enable' })).error,
		undefined,
	);
	assert.equal(
		(await bridge.dispatch({ id: 2, method: 'Runtime.enable' })).error,
		undefined,
	);
	const setRes = await bridge.dispatch({
		id: 3,
		method: 'Storage.setCookies',
		params: {
			cookies: [
				{
					name: 'sid',
					value: 'abc',
					domain: 'example.com',
					path: '/',
					expires: Number.POSITIVE_INFINITY,
				},
			],
		},
	});
	assert.equal(setRes.error, undefined);
	assert.equal(received.length, 1);
	assert.equal(received[0].expires, undefined);
});
