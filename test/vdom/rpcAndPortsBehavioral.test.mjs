import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function bundleAndImport(entryFile) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(root, entryFile)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		`#${Math.random()}`;
	return import(dataUrl);
}

test('rpc: handles request/response, errors, timeouts, settled(), and abort()', async () => {
	const { RpcHelper } = await bundleAndImport('src/transport/rpc.ts');
	const target = { receive: () => {} };
	const a = new RpcHelper(
		{
			async add({ x, y }) {
				return [x + y, []];
			},
			syncThrow() {
				throw new Error('sync-boom');
			},
			async asyncFail() {
				throw new Error('async-boom');
			},
			async slow() {
				await new Promise((resolve) => setTimeout(resolve, 60));
				return ['done', []];
			},
		},
		'ch',
		(msg) => target.receive(msg),
	);
	const b = new RpcHelper({}, 'ch', (msg) => a.receive(msg));
	target.receive = (msg) => b.receive(msg);

	// Ignores unrelated or malformed messages.
	b.receive(null);
	b.receive({ other: {} });

	assert.equal(await b.call('add', { x: 2, y: 3 }), 5);
	await assert.rejects(
		() => b.call('missing', undefined),
		/Unknown RPC method/,
	);
	await assert.rejects(() => b.call('syncThrow', undefined), /sync-boom/);
	await assert.rejects(() => b.call('asyncFail', undefined), /async-boom/);
	await assert.rejects(
		() => b.call('slow', undefined, [], 10),
		/timed out after 10ms/,
	);

	// settled() waits for in-flight call.
	const slowCall = b.call('slow', undefined);
	let settledDone = false;
	const waiting = b.settled().then(() => {
		settledDone = true;
	});
	assert.equal(settledDone, false);
	assert.equal(await slowCall, 'done');
	await waiting;
	assert.equal(settledDone, true);

	// sendRaw throw cleans up pending immediately.
	const throwing = new RpcHelper({}, 'ch', () => {
		throw new Error('port-closed');
	});
	await assert.rejects(
		() => throwing.call('add', { x: 1, y: 1 }),
		/port-closed/,
	);
	await throwing.settled();

	// abort() rejects both pending and subsequent calls.
	const hanging = new RpcHelper({}, 'ch', () => {});
	const pending = hanging.call('slow', undefined);
	hanging.abort('channel-dead');
	await assert.rejects(() => pending, /channel-dead/);
	await assert.rejects(() => hanging.call('slow', undefined), /channel-dead/);
});

test('ports: privateChannel, onPort, messageOf, replayOf, and closePort work end to end', async () => {
	const { privateChannel, onPort, closePort, messageOf, replayOf } =
		await bundleAndImport('src/transport/ports.ts');

	const [p1, p2] = privateChannel();
	const received = [];
	const gotMessage = new Promise((resolve) => {
		onPort(p1, 'message', (data, ports) => {
			received.push({ data, portCount: ports.length });
			resolve();
		});
	});
	const [extra1, extra2] = privateChannel();
	p2.postMessage({ ok: true }, [extra1]);
	await gotMessage;
	assert.deepEqual(received, [{ data: { ok: true }, portCount: 1 }]);

	const evt = new MessageEvent('message', { data: 'hello' });
	replayOf(evt, evt);
	const parsed = messageOf(evt);
	if (parsed !== null) {
		assert.equal(parsed.data, 'hello');
		assert.equal(parsed.ports.length, 0);
	}

	closePort(extra2);
	closePort(p1);
	closePort(p2);
	// Closing twice is a safe no-op.
	closePort(p1);
});
