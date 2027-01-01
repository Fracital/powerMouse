import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRpcHelper() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { RpcHelper } from './src/transport/rpc.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('RpcHelper handles request/response roundtrips, transferables, and error replies', async () => {
	const { RpcHelper } = await loadRpcHelper();
	const buf = new ArrayBuffer(4);
	const sent = [];

	const client = new RpcHelper({}, 'ch', (data, transfer) => {
		sent.push({ data, transfer });
		server.receive(data);
	});
	const server = new RpcHelper(
		{
			async echo(args) {
				return [`echo:${args}`, [buf]];
			},
			async ping() {
				return undefined;
			},
			syncThrow() {
				throw 'plain-failure';
			},
			async asyncReject() {
				throw new Error('boom');
			},
		},
		'ch',
		(data, transfer) => {
			sent.push({ data, transfer });
			client.receive(data);
		},
	);

	// Invalid / unrelated frames are ignored without throwing
	client.receive(null);
	client.receive('bad');
	client.receive({ other: { $type: 'response', $token: 0 } });
	client.receive({ ch: null });
	client.receive({ ch: { $type: 'response', $token: 999, $data: 'stale' } });

	const echoed = await client.call('echo', 'hi');
	assert.equal(echoed, 'echo:hi');
	assert.deepEqual(sent.at(-1).transfer, [buf]);

	const pong = await client.call('ping', undefined);
	assert.equal(pong, undefined);

	await assert.rejects(
		() => client.call('syncThrow', undefined),
		/plain-failure/,
	);
	await assert.rejects(() => client.call('asyncReject', undefined), /boom/);

	// Unknown and inherited prototype methods are refused via Object.hasOwn
	await assert.rejects(
		() => client.call('missing', undefined),
		/Unknown RPC method missing/,
	);
	await assert.rejects(
		() => client.call('toString', undefined),
		/Unknown RPC method toString/,
	);
	await client.settled();
});

test('RpcHelper replyError swallows closed-channel sendRaw throws', async () => {
	const { RpcHelper } = await loadRpcHelper();
	let calls = 0;
	const helper = new RpcHelper(
		{
			fail() {
				throw new Error('handler-boom');
			},
		},
		'rpc',
		() => {
			calls++;
			throw new Error('port-closed');
		},
	);

	helper.receive({
		rpc: { $type: 'request', $method: 'fail', $args: null, $token: 7 },
	});
	assert.equal(calls, 1);
	await helper.settled();
});

test('RpcHelper call handles sendRaw throws, timeouts, abort, and settled waiters', async () => {
	const { RpcHelper } = await loadRpcHelper();

	// Immediate settled when idle
	const idleHelper = new RpcHelper({}, 'a', () => {});
	await idleHelper.settled();

	// sendRaw throw cleans up pending and wakes settled()
	const throwingHelper = new RpcHelper({}, 'a', () => {
		throw new Error('send-failed');
	});
	const sendErr = throwingHelper.call('x', 1, [], 5000);
	await assert.rejects(() => sendErr, /send-failed/);
	await throwingHelper.settled();

	// Timeout cleans up pending and wakes settled()
	const slowHelper = new RpcHelper({}, 'a', () => {});
	let woke = false;
	const waitSlow = slowHelper.settled().then(() => {
		woke = true;
	});
	await assert.rejects(
		() => slowHelper.call('slow', 1, [], 25),
		/RPC call "slow" timed out after 25ms/,
	);
	await waitSlow;
	assert.equal(woke, true);

	// Abort rejects pending calls, wakes multiple settled waiters, and blocks later calls
	const sentAfterAbort = [];
	const abortHelper = new RpcHelper(
		{
			async delayed() {
				await new Promise((r) => setTimeout(r, 20));
				return ['late', []];
			},
		},
		'a',
		(data) => {
			sentAfterAbort.push(data);
		},
	);
	const p1 = abortHelper.call('one', 1);
	const p2 = abortHelper.call('two', 2, [], 5000);
	let settledCount = 0;
	const s1 = abortHelper.settled().then(() => {
		settledCount++;
	});
	const s2 = abortHelper.settled().then(() => {
		settledCount++;
	});

	// Trigger an in-flight request whose async reply finishes after abort
	abortHelper.receive({
		a: { $type: 'request', $method: 'delayed', $args: null, $token: 42 },
	});
	abortHelper.abort('channel-dead');

	await assert.rejects(() => p1, /channel-dead/);
	await assert.rejects(() => p2, /channel-dead/);
	await Promise.all([s1, s2]);
	assert.equal(settledCount, 2);

	await assert.rejects(() => abortHelper.call('three', 3), /channel-dead/);
	await new Promise((r) => setTimeout(r, 40));
	// Aborted helper suppresses replies to in-flight requests
	assert.equal(sentAfterAbort.length, 2);
});
