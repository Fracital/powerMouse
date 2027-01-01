import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { transportName, resolveHttp3 } = await loadModule(
	'src/transport/construct.ts',
);
const { errorText, serveRaw, rawOverPort, Saturation } = await loadModule(
	'src/transport/shards.ts',
);

describe('src/transport/construct', () => {
	test('derives transport names and resolves http3 module URLs', () => {
		assert.equal(transportName('/epoxy/index.mjs'), 'epoxy');
		assert.equal(
			transportName('@mercuryworkshop/epoxy-transport/dist/index.mjs'),
			'epoxy',
		);
		assert.equal(
			transportName('https://cdn.example/lib/custom-transport.cjs'),
			'custom',
		);
		assert.equal(transportName(''), 'transport');

		const rawBool = { module: '/epoxy/index.mjs', http3: true };
		assert.equal(resolveHttp3(rawBool, 'https://host.example/app/'), rawBool);

		const resolved = resolveHttp3(
			{ module: '/epoxy/index.mjs', http3: { module: './h3.mjs' } },
			'https://host.example/app/page.html',
		);
		assert.equal(resolved.http3.module, 'https://host.example/app/h3.mjs');
	});
});

describe('src/transport/shards', () => {
	test('proxies raw streams, datagrams, closeReason, and errorText over MessageChannel', async () => {
		assert.equal(errorText(new Error('boom')), 'boom');
		assert.equal(errorText('plain'), 'plain');

		const sat = new Saturation(() => {});
		assert.equal(sat.saturated, false);
		assert.equal(sat.lag, 0);

		const writtenByClient = [];
		const sentDatagrams = [];
		let closeServerRead;
		const raw = {
			read: new ReadableStream({
				start(controller) {
					controller.enqueue(new Uint8Array([1, 2, 3]));
					closeServerRead = () => controller.close();
				},
			}),
			write: new WritableStream({
				write(chunk) {
					writtenByClient.push([...chunk]);
				},
				close() {
					closeServerRead();
				},
			}),
			send: async (datagram) => {
				if (datagram[0] === 9) throw new Error('datagram rejected');
				sentDatagrams.push([...datagram]);
			},
			closeReason: () => 42,
		};

		const { port1, port2 } = new MessageChannel();
		let settledCount = 0;
		serveRaw(port1, raw);
		const client = rawOverPort(port2, { send: true, closeReason: true }, () => {
			settledCount++;
		});

		const writer = client.write.getWriter();
		await writer.write(new Uint8Array([4, 5]));
		await client.send(new Uint8Array([7, 8]));
		await assert.rejects(
			() => client.send(new Uint8Array([9])),
			/datagram rejected/,
		);
		await writer.close();

		const reader = client.read.getReader();
		const received = [];
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			received.push([...value]);
		}

		assert.deepEqual(received, [[1, 2, 3]]);
		assert.deepEqual(writtenByClient, [[4, 5]]);
		assert.deepEqual(sentDatagrams, [[7, 8]]);
		assert.equal(client.closeReason(), 42);
		assert.equal(settledCount, 1);
		await assert.rejects(
			() => client.send(new Uint8Array([1])),
			/the stream ended/,
		);
	});
});
