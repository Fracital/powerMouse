import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadBridge() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { CDPBridge, CDP_ERROR_CODES } from './src/devtools/CDPBridge.ts';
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

test('CDPBridge validates method names, replaces domains cleanly, and handles binary/invalid raw messages', async () => {
	const { CDPBridge, CDP_ERROR_CODES } = await loadBridge();
	const bridge = new CDPBridge({ includeJsonRpcField: false });

	assert.throws(
		() => bridge.registerMethod('NoDot', () => ({})),
		/Domain\.command/,
	);
	assert.throws(
		() => bridge.registerMethod('.Leading', () => ({})),
		/Domain\.command/,
	);
	assert.throws(
		() => bridge.registerMethod('Trailing.', () => ({})),
		/Domain\.command/,
	);

	let disposedCount = 0;
	const unregOld = bridge.registerDomain('Custom', {
		methods: { ping: () => ({ v: 1 }) },
		dispose: () => {
			disposedCount++;
			throw new Error('ignore teardown error');
		},
	});
	bridge.registerDomain('Custom', {
		methods: { ping: () => ({ v: 2 }) },
	});
	assert.equal(disposedCount, 1);
	// Old disposer does not remove the replacement domain.
	unregOld();

	const enc = new TextEncoder();
	const fromBytes = await bridge.handleRawMessage(
		enc.encode(JSON.stringify({ id: 1, method: 'Custom.ping' })),
	);
	assert.equal(fromBytes.jsonrpc, undefined);
	assert.deepEqual(fromBytes.result, { v: 2 });

	const ab = enc.encode(
		JSON.stringify({ id: 2, method: 'Custom.ping' }),
	).buffer;
	const fromAb = await bridge.handleRawMessage(ab);
	assert.deepEqual(fromAb.result, { v: 2 });

	const badJson = await bridge.handleRawMessage('{not json');
	assert.equal(badJson.error.code, CDP_ERROR_CODES.PARSE_ERROR);

	const badSession = await bridge.handleRawMessage(
		JSON.stringify({ id: 3, method: 'Custom.ping', sessionId: 'missing' }),
	);
	assert.equal(badSession.error.code, CDP_ERROR_CODES.SESSION_NOT_FOUND);

	bridge.dispose();
	assert.equal(bridge.isDisposed, true);
	const afterDispose = await bridge.handleRawMessage(
		JSON.stringify({ id: 4, method: 'Custom.ping' }),
	);
	assert.equal(afterDispose.error.code, CDP_ERROR_CODES.BRIDGE_DISPOSED);
});

test('CDPBridge built-in Target domain attaches, detaches, and emits discovery events', async () => {
	const { CDPBridge } = await loadBridge();
	const bridge = new CDPBridge();
	const events = [];
	bridge.onEvent((ev) => events.push(ev));

	const info = bridge.registerTarget({
		targetId: 'page-1',
		type: 'page',
		title: 'Home',
		url: 'https://example.test/',
	});
	assert.equal(info.targetId, 'page-1');

	const targetsRes = await bridge.handleRawMessage(
		JSON.stringify({ id: 1, method: 'Target.getTargets' }),
	);
	assert.equal(targetsRes.result.targetInfos.length, 1);

	await bridge.handleRawMessage(
		JSON.stringify({
			id: 2,
			method: 'Target.setDiscoverTargets',
			params: { discover: true },
		}),
	);
	assert.ok(events.some((e) => e.method === 'Target.targetCreated'));

	const attachRes = await bridge.handleRawMessage(
		JSON.stringify({
			id: 3,
			method: 'Target.attachToTarget',
			params: { targetId: 'page-1' },
		}),
	);
	const sessionId = attachRes.result.sessionId;
	assert.ok(sessionId);

	await bridge.handleRawMessage(
		JSON.stringify({
			id: 4,
			method: 'Target.detachFromTarget',
			params: { sessionId },
		}),
	);
	assert.ok(events.some((e) => e.method === 'Target.detachedFromTarget'));

	bridge.dispose();
});
