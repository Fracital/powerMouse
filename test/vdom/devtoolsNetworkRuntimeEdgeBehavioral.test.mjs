import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadNetworkRuntime() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { CDPBridge } from './src/devtools/CDPBridge.ts';
				export { registerNetworkRuntimeDomains } from './src/devtools/domains/networkRuntime.ts';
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

test('networkRuntime domains track buffered bodies with HolyWisp metadata, format Runtime exceptions, and dispose', async () => {
	const { CDPBridge, registerNetworkRuntimeDomains } =
		await loadNetworkRuntime();
	const bridge = new CDPBridge();
	const events = [];
	bridge.onEvent((ev) => events.push(ev));

	let unsubNet = 0;
	let unsubCon = 0;
	let unsubExc = 0;
	let emitNet;
	const reg = registerNetworkRuntimeDomains(bridge, {
		network: {
			subscribe: (fn) => {
				emitNet = fn;
				return () => {
					unsubNet++;
				};
			},
		},
		realm: {
			evaluate: (expr) => {
				if (expr === 'throw') throw new Error('eval boom');
				return { ans: 42 };
			},
			subscribeConsole: () => () => {
				unsubCon++;
			},
			subscribeException: () => () => {
				unsubExc++;
			},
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
		},
	});

	await bridge.handleRawMessage(
		JSON.stringify({ id: 1, method: 'Network.enable' }),
	);
	emitNet({
		type: 'requestWillBeSent',
		requestId: 'r1',
		url: 'https://example.test/api',
		method: 'GET',
		holyWisp: { transport: 'holywisp', streamId: 7 },
	});
	emitNet({
		type: 'responseReceived',
		requestId: 'r1',
		url: 'https://example.test/api',
		status: 200,
		body: '{"ok":true}',
		base64Encoded: false,
	});
	assert.ok(events.some((e) => e.method === 'Network.requestWillBeSent'));
	assert.ok(events.some((e) => e.method === 'Network.responseReceived'));

	const bodyRes = await bridge.handleRawMessage(
		JSON.stringify({
			id: 2,
			method: 'Network.getResponseBody',
			params: { requestId: 'r1' },
		}),
	);
	assert.deepEqual(bodyRes.result, {
		body: '{"ok":true}',
		base64Encoded: false,
	});

	const evalOk = await bridge.handleRawMessage(
		JSON.stringify({
			id: 3,
			method: 'Runtime.evaluate',
			params: { expression: 'ok', returnByValue: true },
		}),
	);
	assert.deepEqual(evalOk.result.result.value, { ans: 42 });

	const evalErr = await bridge.handleRawMessage(
		JSON.stringify({
			id: 4,
			method: 'Runtime.evaluate',
			params: { expression: 'throw' },
		}),
	);
	assert.ok(evalErr.result.exceptionDetails);
	assert.match(evalErr.result.exceptionDetails.text, /eval boom/);

	reg.dispose();
	assert.equal(unsubNet, 1);
	assert.equal(unsubCon, 1);
	assert.equal(unsubExc, 1);
	bridge.dispose();
});
