import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule(entryPoint) {
	const result = await build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('shards serveRaw and rawOverPort round-trip data, send datagrams, closeReason, errors, and settled()', async () => {
	const { errorText, serveRaw, rawOverPort } = await loadModule(
		'src/transport/shards.ts',
	);

	assert.equal(errorText(new Error('boom')), 'boom');
	assert.equal(errorText({ message: 'obj-err' }), 'obj-err');
	assert.equal(errorText('plain'), 'plain');
	assert.equal(errorText(null), 'null');

	// Successful round-trip with send() and closeReason()
	const written = [];
	const datagrams = [];
	let settledCount = 0;
	let readController;
	const ch = new MessageChannel();
	serveRaw(ch.port1, {
		read: new ReadableStream({
			start(c) {
				readController = c;
				c.enqueue(new Uint8Array([1, 2]));
				c.enqueue(new Uint8Array([3, 4]));
			},
		}),
		write: new WritableStream({
			write(chunk) {
				written.push(...chunk);
			},
			close() {
				readController.close();
			},
		}),
		async send(dg) {
			if (dg[0] === 0xff) throw new Error('too big');
			datagrams.push(Array.from(dg));
		},
		closeReason: () => 0x02,
	});

	const remote = rawOverPort(
		ch.port2,
		{ send: true, closeReason: true },
		() => settledCount++,
	);
	const w = remote.write.getWriter();
	await w.write(new Uint8Array([10, 20]));
	await remote.send(new Uint8Array([7, 8]));
	await assert.rejects(() => remote.send(new Uint8Array([0xff])), /too big/);
	await w.close();

	const got = [];
	const r = remote.read.getReader();
	for (;;) {
		const { done, value } = await r.read();
		if (done) break;
		got.push(...value);
	}
	assert.deepEqual(got, [1, 2, 3, 4]);
	assert.deepEqual(written, [10, 20]);
	assert.deepEqual(datagrams, [[7, 8]]);
	assert.equal(remote.closeReason(), 0x02);
	assert.equal(settledCount, 1);

	// Sending after stream end rejects immediately
	await assert.rejects(
		() => remote.send(new Uint8Array([1])),
		/the stream ended/,
	);

	// Error propagation from serveRaw to rawOverPort reader
	const ch2 = new MessageChannel();
	let settled2 = 0;
	serveRaw(ch2.port1, {
		read: new ReadableStream({
			start(c) {
				c.error(new Error('read failed'));
			},
		}),
		write: new WritableStream({}),
	});
	const remote2 = rawOverPort(
		ch2.port2,
		{ send: false, closeReason: false },
		() => settled2++,
	);
	await assert.rejects(() => remote2.read.getReader().read(), /read failed/);
	assert.equal(settled2, 1);
});

test('wispWebTransport relayPlan and firstStartMs handle discovery, direct, wss, and ws URLs', async () => {
	const { relayPlan, firstStartMs } = await loadModule(
		'src/transport/wispWebTransport.ts',
	);

	assert.ok(firstStartMs(1000) > 0 && firstStartMs(1000) <= 1000);

	// Default derived wss:// plan
	const wss = relayPlan('wss://relay.example/wisp/', {});
	assert.equal(wss.discovery, 'https://relay.example/webtransport.json');
	assert.equal(wss.direct, 'https://relay.example/wisp/');
	assert.equal(wss.derived, true);

	// Default ws:// plan has no direct HTTPS URL
	const ws = relayPlan('ws://localhost:8080/wisp/', {});
	assert.equal(ws.discovery, 'http://localhost:8080/webtransport.json');
	assert.equal(ws.direct, undefined);
	assert.equal(ws.derived, undefined);

	// Explicit discovery option overrides derived plan
	const disc = relayPlan('wss://relay.example/wisp/', {
		discovery: '/custom/wt.json',
	});
	assert.equal(disc.discovery, 'https://relay.example/custom/wt.json');
	assert.equal(disc.key, 'https://relay.example/custom/wt.json');

	// Explicit direct URL option overrides derived plan
	const direct = relayPlan('wss://relay.example/wisp/', {
		url: 'https://wt.example/session',
	});
	assert.equal(direct.direct, 'https://wt.example/session');
	assert.equal(direct.key, 'https://wt.example/session');
});
