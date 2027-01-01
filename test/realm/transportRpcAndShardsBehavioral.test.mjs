import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { RpcHelper } from './src/transport/rpc.ts';
				export {
					errorText,
					serveRaw,
					rawOverPort,
				} from './src/transport/shards.ts';
			`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('RpcHelper: round-trips calls, rejects unknown/timeout/abort, and resolves settled()', async () => {
	const { RpcHelper } = await loadModules();
	const channel = new MessageChannel();

	const server = new RpcHelper(
		{
			echo: async (x) => [`ok:${x}`, []],
			slow: () => new Promise(() => {}),
			boom: async () => {
				throw new Error('handler failed');
			},
		},
		'test-rpc',
		(data, transfer) => channel.port1.postMessage(data, transfer),
	);
	const client = new RpcHelper({}, 'test-rpc', (data, transfer) =>
		channel.port2.postMessage(data, transfer),
	);

	channel.port1.onmessage = (e) => server.receive(e.data);
	channel.port2.onmessage = (e) => client.receive(e.data);

	assert.equal(await client.call('echo', 42), 'ok:42');
	await assert.rejects(() => client.call('boom', null), /handler failed/);
	await assert.rejects(
		() => client.call('toString', null),
		/Unknown RPC method/,
	);
	await assert.rejects(
		() => client.call('slow', null, [], 15),
		/timed out after 15ms/,
	);
	await client.settled();

	// Abort rejects pending and future calls immediately
	const pending = client.call('slow', null);
	client.abort('port died');
	await assert.rejects(() => pending, /port died/);
	await assert.rejects(() => client.call('echo', 1), /port died/);

	channel.port1.close();
	channel.port2.close();
});

test('shards: errorText and serveRaw/rawOverPort round-trip bytes, datagrams, and closeReason', async () => {
	const { errorText, serveRaw, rawOverPort } = await loadModules();
	assert.equal(errorText(new Error('nope')), 'nope');
	assert.equal(errorText('raw'), 'raw');

	const channel = new MessageChannel();
	const written = [];
	const sent = [];

	let closeRead;
	serveRaw(channel.port1, {
		read: new ReadableStream({
			start(c) {
				c.enqueue(new Uint8Array([1, 2, 3]));
				closeRead = () => c.close();
			},
		}),
		write: new WritableStream({
			write(chunk) {
				written.push([...chunk]);
			},
		}),
		send: async (dgram) => {
			sent.push([...dgram]);
		},
		closeReason: () => 0x02,
	});

	let settled = false;
	const remote = rawOverPort(
		channel.port2,
		{ send: true, closeReason: true },
		() => {
			settled = true;
		},
	);

	const w = remote.write.getWriter();
	await w.write(new Uint8Array([9, 8]));
	await remote.send(new Uint8Array([7, 6]));
	assert.deepEqual(written, [[9, 8]]);
	assert.deepEqual(sent, [[7, 6]]);

	const r = remote.read.getReader();
	const chunk = await r.read();
	assert.deepEqual([...chunk.value], [1, 2, 3]);
	closeRead();
	assert.equal((await r.read()).done, true);
	assert.equal(settled, true);
	assert.equal(remote.closeReason(), 0x02);
});
