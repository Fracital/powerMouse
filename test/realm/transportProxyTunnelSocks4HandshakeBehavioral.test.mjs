import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-socks4-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { wrapWispPipeWithProxy } from './src/transport/proxyTunnel.ts';
				`,
				resolveDir: process.cwd(),
				loader: 'ts',
			},
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outFile,
			logLevel: 'silent',
		});
		const mod = await import(pathToFileURL(outFile).href);
		return { mod, dir };
	} catch (error) {
		fs.rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

function makeWisp(type, streamId, payload) {
	const out = new Uint8Array(5 + payload.length);
	out[0] = type;
	out[1] = streamId & 0xff;
	out[2] = (streamId >>> 8) & 0xff;
	out[3] = (streamId >>> 16) & 0xff;
	out[4] = (streamId >>> 24) & 0xff;
	out.set(payload, 5);
	return out;
}

function makeConnect(streamId, port, host) {
	const hostBytes = Buffer.from(host, 'utf8');
	const payload = new Uint8Array(3 + hostBytes.length);
	payload[0] = 0x01; // TCP
	payload[1] = port & 0xff;
	payload[2] = (port >>> 8) & 0xff;
	payload.set(hostBytes, 3);
	return makeWisp(0x01, streamId, payload);
}

test('wrapWispPipeWithProxy handles SOCKS4a hostname, trailing data, IPv4, and reject reply', async () => {
	const { mod, dir } = await loadModule();
	try {
		let innerReadCtrl;
		const waiters = [];
		const sent = [];
		const nextSent = () =>
			new Promise((resolve) => {
				if (sent.length > 0) return resolve(sent.shift());
				waiters.push(resolve);
			});
		const inner = {
			read: new ReadableStream({
				start(controller) {
					innerReadCtrl = controller;
				},
			}),
			write: new WritableStream({
				write(pkt) {
					const copy = new Uint8Array(pkt);
					const waiter = waiters.shift();
					if (waiter) waiter(copy);
					else sent.push(copy);
				},
			}),
		};

		const wrapped = mod.wrapWispPipeWithProxy(inner, {
			type: 'socks4a',
			host: 'proxy.local',
			port: 1080,
			username: 'bob',
		});
		const reader = wrapped.read.getReader();
		const writer = wrapped.write.getWriter();

		await writer.write(makeConnect(1, 443, 'host.example'));
		const rewritten1 = await nextSent();
		assert.equal(rewritten1[0], 0x01);
		assert.equal(Buffer.from(rewritten1.subarray(8)).toString(), 'proxy.local');

		const req1 = (await nextSent()).subarray(5);
		assert.equal(req1[0], 0x04);
		assert.equal(req1[1], 0x01);
		assert.equal((req1[2] << 8) | req1[3], 443);
		assert.deepEqual([...req1.subarray(4, 8)], [0, 0, 0, 1]);
		assert.equal(
			Buffer.from(req1.subarray(8)).toString('utf8'),
			'bob\0host.example\0',
		);

		innerReadCtrl.enqueue(
			makeWisp(0x02, 1, [0x00, 0x5a, 0, 0, 0, 0, 0, 0, 0x77]).buffer,
		);
		const trailing = await reader.read();
		assert.deepEqual(
			[...new Uint8Array(trailing.value)],
			[0x02, 1, 0, 0, 0, 0x77],
		);

		// IPv4 target uses direct IPv4 bytes, and 0x5b reject maps to CLOSE 0x44.
		await writer.write(makeConnect(2, 80, '93.184.216.34'));
		await nextSent(); // rewritten CONNECT
		const req2 = (await nextSent()).subarray(5);
		assert.equal(req2[0], 0x04);
		assert.equal((req2[2] << 8) | req2[3], 80);
		assert.deepEqual([...req2.subarray(4, 8)], [93, 184, 216, 34]);
		assert.equal(Buffer.from(req2.subarray(8)).toString('utf8'), 'bob\0');

		innerReadCtrl.enqueue(
			makeWisp(0x02, 2, [0x00, 0x5b, 0, 0, 0, 0, 0, 0]).buffer,
		);
		const closed = await reader.read();
		const closedBytes = new Uint8Array(closed.value);
		assert.equal(closedBytes[0], 0x04);
		assert.equal(closedBytes[1], 2);
		assert.equal(closedBytes[5], 0x44);

		innerReadCtrl.close();
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
