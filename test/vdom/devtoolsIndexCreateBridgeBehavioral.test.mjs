import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadDevtoolsIndex() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { createStompCDPBridge } from './src/devtools/index.ts';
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

test('createStompCDPBridge creates bare bridge with no adapters and disposes cleanly', async () => {
	const { createStompCDPBridge } = await loadDevtoolsIndex();
	const bundle = createStompCDPBridge();
	assert.ok(bundle.bridge);
	assert.equal(bundle.domCss, undefined);
	assert.equal(bundle.networkRuntime, undefined);
	assert.equal(bundle.serviceWorker, undefined);
	assert.equal(bundle.extensions, undefined);
	bundle.dispose();
});

test('createStompCDPBridge registers all provided adapters and routes CDP requests', async () => {
	const { createStompCDPBridge } = await loadDevtoolsIndex();
	let docUnsub = 0;
	let swUnsub = 0;
	let extUnsub = 0;

	const sent = [];
	const bundle = createStompCDPBridge(
		{
			document: {
				getRootNode: () => ({ nodeId: 1, nodeType: 9, nodeName: '#document' }),
				getNodeById: () => undefined,
				getChildren: () => [],
				getAttributes: () => [],
				getStyleSheets: () => [],
				subscribe: () => () => {
					docUnsub++;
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
			serviceWorkers: {
				listRegistrations: () => [],
				listVersions: () => [],
				subscribe: () => () => {
					swUnsub++;
				},
			},
			extensions: {
				listExtensions: () => [
					{
						id: 'a'.repeat(32),
						name: 'TestExt',
						version: '1.0.0',
						enabled: true,
					},
				],
				subscribe: () => () => {
					extUnsub++;
				},
			},
		},
		{ targetId: 't1', sessionId: 's1' },
	);

	assert.ok(bundle.domCss);
	assert.ok(bundle.networkRuntime);
	assert.ok(bundle.serviceWorker);
	assert.ok(bundle.extensions);

	let onMsg;
	bundle.bridge.attachTransport({
		send: (msg) => sent.push(JSON.parse(msg)),
		onMessage: (cb) => {
			onMsg = cb;
			return () => {
				onMsg = undefined;
			};
		},
	});
	assert.equal(typeof onMsg, 'function');

	const attachRes = await bundle.bridge.handleRawMessage(
		JSON.stringify({
			id: 0,
			method: 'Target.attachToTarget',
			params: { targetId: 't1' },
		}),
	);
	const sessionId = attachRes?.result?.sessionId;
	assert.ok(sessionId);

	const frameRes = await bundle.bridge.handleRawMessage(
		JSON.stringify({ id: 1, method: 'Page.getFrameTree', sessionId }),
	);
	assert.equal(
		frameRes?.result?.frameTree?.frame?.url,
		'https://example.test/',
	);

	bundle.dispose();
	assert.equal(docUnsub, 1);
	assert.equal(swUnsub, 1);
	assert.equal(extUnsub, 1);
});
