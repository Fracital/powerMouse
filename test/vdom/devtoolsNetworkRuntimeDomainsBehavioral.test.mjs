import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-devtools-nr-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outBridge = join(outDir, 'CDPBridge.mjs');
	const outNr = join(outDir, 'networkRuntime.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/devtools/CDPBridge.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outBridge,
		}),
		esbuild.build({
			entryPoints: ['src/devtools/domains/networkRuntime.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outNr,
		}),
	]);
	const [bridgeMod, nrMod] = await Promise.all([
		import(pathToFileURL(outBridge).href),
		import(pathToFileURL(outNr).href),
	]);
	return {
		CDPBridge: bridgeMod.CDPBridge,
		registerNetworkRuntimeDomains: nrMod.registerNetworkRuntimeDomains,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('devtools Network/Runtime/Page/Storage domains behavioral over CDPBridge', async () => {
	const { CDPBridge, registerNetworkRuntimeDomains, cleanup } =
		await loadModules();
	try {
		const bridge = new CDPBridge();
		const events = [];
		bridge.onEvent((ev) => events.push(ev));

		const cookies = [{ name: 'sid', value: 'abc', domain: 'app.test' }];
		let reloaded = false;
		let clearedOrigin = '';
		const reg = registerNetworkRuntimeDomains(bridge, {
			network: {
				getResponseBody: (reqId) =>
					reqId === 'r1' ? { body: '{"ok":true}', base64Encoded: false } : null,
			},
			realm: {
				evaluate: (expr) => (expr === '2+2' ? 4 : { expr }),
			},
			page: {
				navigate: (url) => ({ frameId: 'f1', loaderId: `load:${url}` }),
				reload: () => {
					reloaded = true;
				},
				getFrameTree: () => ({
					frame: {
						id: 'f1',
						url: 'https://app.test/',
						securityOrigin: 'https://app.test',
						mimeType: 'text/html',
					},
				}),
			},
			storage: {
				getCookies: () => cookies,
				setCookie: (cookie) => {
					cookies.push(cookie);
					return true;
				},
				clearDataForOrigin: (origin) => {
					clearedOrigin = origin;
				},
			},
		});

		const send = (id, method, params) =>
			bridge.handleRawMessage(JSON.stringify({ id, method, params }));

		await send(1, 'Network.enable');
		reg.emitNetworkEvent({
			type: 'requestWillBeSent',
			requestId: 'r1',
			url: 'https://app.test/api',
			method: 'GET',
		});
		reg.emitNetworkEvent({
			type: 'responseReceived',
			requestId: 'r1',
			url: 'https://app.test/api',
			status: 200,
			mimeType: 'application/json',
		});
		assert.ok(events.some((e) => e.method === 'Network.requestWillBeSent'));
		assert.ok(events.some((e) => e.method === 'Network.responseReceived'));

		const bodyRes = await send(2, 'Network.getResponseBody', {
			requestId: 'r1',
		});
		assert.equal(bodyRes.result.body, '{"ok":true}');
		assert.equal(bodyRes.result.base64Encoded, false);

		const missBody = await send(3, 'Network.getResponseBody', {
			requestId: 'missing',
		});
		assert.ok(missBody.error);

		const evalRes = await send(4, 'Runtime.evaluate', {
			expression: '2+2',
			returnByValue: true,
		});
		assert.equal(evalRes.result.result.value, 4);

		const navRes = await send(5, 'Page.navigate', {
			url: 'https://app.test/next',
		});
		assert.equal(navRes.result.frameId, 'f1');

		await send(6, 'Page.reload');
		assert.equal(reloaded, true);

		const treeRes = await send(7, 'Page.getFrameTree');
		assert.equal(treeRes.result.frameTree.frame.url, 'https://app.test/');

		const cksBefore = await send(8, 'Storage.getCookies');
		assert.equal(cksBefore.result.cookies.length, 1);
		await send(9, 'Storage.setCookies', {
			cookies: [{ name: 'k', value: 'v', domain: 'app.test' }],
		});
		assert.equal(cookies.length, 2);

		await send(10, 'Storage.clearDataForOrigin', {
			origin: 'https://app.test',
			storageTypes: 'all',
		});
		assert.equal(clearedOrigin, 'https://app.test');

		reg.dispose();
	} finally {
		cleanup();
	}
});
