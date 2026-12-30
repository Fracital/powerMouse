import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleAndImport(relEntry) {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, relEntry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`;
	return import(dataUrl);
}

async function readAll(stream) {
	const reader = stream.getReader();
	const out = [];
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		out.push(value);
	}
	return out;
}

test('shards constants, errorText, and Saturation initial state', async () => {
	const mod = await bundleAndImport('src/transport/shards.ts');
	assert.equal(mod.SHARD_WORKER_NAME, 'stomp-shard');
	assert.equal(mod.SHARD_RPC, '$stomp$shard');
	assert.equal(mod.SATURATED_LAG_MS, 6);

	assert.equal(mod.errorText(new Error('boom')), 'boom');
	assert.equal(mod.errorText({ message: 'obj-msg' }), 'obj-msg');
	assert.equal(mod.errorText('plain'), 'plain');
	assert.equal(mod.errorText(42), '42');
	assert.equal(mod.errorText(null), 'null');

	const sat = new mod.Saturation(() => {});
	assert.equal(sat.saturated, false);
	assert.equal(sat.lag, 0);
});

test('serveRaw and rawOverPort relay streams, datagrams, and closeReason', async () => {
	const mod = await bundleAndImport('src/transport/shards.ts');
	const channel = new MessageChannel();

	const receivedByShard = [];
	const sentDatagrams = [];
	let closeReason = 1000;

	let closeShardRead;
	const shardRead = new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array([1, 2, 3]));
			// Subarray view forces own() to copy out its slice.
			const big = new Uint8Array([9, 4, 5, 6, 8]);
			controller.enqueue(big.subarray(1, 4));
			closeShardRead = () => controller.close();
		},
	});
	const shardWrite = new WritableStream({
		write(chunk) {
			receivedByShard.push(Array.from(chunk));
		},
	});

	mod.serveRaw(channel.port1, {
		read: shardRead,
		write: shardWrite,
		send: async (dg) => {
			sentDatagrams.push(Array.from(dg));
			if (dg[0] === 0xff) throw new Error('datagram rejected');
		},
		closeReason: () => closeReason,
	});

	let settledCount = 0;
	const client = mod.rawOverPort(
		channel.port2,
		{ send: true, closeReason: true },
		() => {
			settledCount += 1;
		},
	);

	// Caller mutates buffer immediately after write(); copy() preserves original bytes.
	const writer = client.write.getWriter();
	const buf = new Uint8Array([10, 20]);
	await writer.write(buf);
	buf[0] = 99;
	await writer.write(new Uint8Array([30]));

	await client.send(new Uint8Array([7, 8]));
	await assert.rejects(
		() => client.send(new Uint8Array([0xff])),
		/datagram rejected/,
	);
	await writer.close();
	closeShardRead();

	const chunks = await readAll(client.read);
	assert.deepEqual(
		chunks.map((c) => Array.from(c)),
		[
			[1, 2, 3],
			[4, 5, 6],
		],
	);
	assert.equal(client.closeReason(), 1000);
	assert.equal(settledCount, 1);

	await new Promise((r) => setTimeout(r, 20));
	assert.deepEqual(receivedByShard, [[10, 20], [30]]);
	assert.deepEqual(sentDatagrams, [[7, 8], [0xff]]);

	// After stream end, send() rejects immediately.
	await assert.rejects(
		() => client.send(new Uint8Array([1])),
		/the stream ended/,
	);
	closeReason = 1001;
});

test('serveRaw and rawOverPort propagate stream errors and reject pending sends', async () => {
	const mod = await bundleAndImport('src/transport/shards.ts');
	const channel = new MessageChannel();

	let releaseSend;
	let errorRead;
	const shardRead = new ReadableStream({
		start(controller) {
			errorRead = () => controller.error(new Error('pipe broke'));
		},
	});
	const shardWrite = new WritableStream({
		write() {},
	});

	mod.serveRaw(channel.port1, {
		read: shardRead,
		write: shardWrite,
		send: () =>
			new Promise((resolve) => {
				releaseSend = resolve;
			}),
	});

	let settled = 0;
	const client = mod.rawOverPort(
		channel.port2,
		{ send: true, closeReason: false },
		() => {
			settled += 1;
		},
	);
	assert.equal(client.closeReason, undefined);

	const pendingSend = client.send(new Uint8Array([5]));
	await new Promise((r) => setTimeout(r, 15));
	errorRead();

	await assert.rejects(() => readAll(client.read), /pipe broke/);
	await assert.rejects(() => pendingSend, /the stream ended/);
	assert.equal(settled, 1);
	releaseSend?.();
});

test('rawOverPort cancel forwards cancel reason to shard reader', async () => {
	const mod = await bundleAndImport('src/transport/shards.ts');
	const channel = new MessageChannel();

	let cancelledWith;
	const shardRead = new ReadableStream({
		cancel(reason) {
			cancelledWith = reason;
		},
	});
	const shardWrite = new WritableStream({ write() {} });

	mod.serveRaw(channel.port1, {
		read: shardRead,
		write: shardWrite,
	});

	const client = mod.rawOverPort(channel.port2, {
		send: false,
		closeReason: false,
	});
	assert.equal(client.send, undefined);

	const reader = client.read.getReader();
	await reader.cancel('stop-now');
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(cancelledWith, 'stop-now');

	channel.port1.close();
	channel.port2.close();
});
