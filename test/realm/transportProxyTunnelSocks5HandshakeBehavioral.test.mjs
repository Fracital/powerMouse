import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-socks5-'));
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

test('wrapWispPipeWithProxy performs SOCKS5 auth handshake, forwards trailing data, and maps refused error', async () => {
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
			type: 'socks5',
			host: 'proxy.local',
			port: 1080,
			username: 'alice',
			password: 'secret',
		});
		const reader = wrapped.read.getReader();
		const writer = wrapped.write.getWriter();

		await writer.write(makeConnect(1, 443, 'target.example'));
		const rewritten = await nextSent();
		assert.equal(rewritten[0], 0x01);
		assert.equal(Buffer.from(rewritten.subarray(8)).toString(), 'proxy.local');

		const greeting = (await nextSent()).subarray(5);
		assert.equal(greeting[0], 0x05);
		assert.ok([...greeting.subarray(2)].includes(0x02));

		// Proxy picks username/password auth (0x02).
		innerReadCtrl.enqueue(makeWisp(0x02, 1, [0x05, 0x02]).buffer);
		const auth = (await nextSent()).subarray(5);
		assert.equal(auth[0], 0x01);
		assert.equal(auth[1], 5);
		assert.equal(Buffer.from(auth.subarray(2, 7)).toString(), 'alice');
		assert.equal(auth[7], 6);
		assert.equal(Buffer.from(auth.subarray(8, 14)).toString(), 'secret');

		// Proxy accepts auth -> wrapper sends SOCKS5 CONNECT for target.example:443.
		innerReadCtrl.enqueue(makeWisp(0x02, 1, [0x01, 0x00]).buffer);
		const req = (await nextSent()).subarray(5);
		assert.equal(req[0], 0x05);
		assert.equal(req[1], 0x01);
		assert.equal(req[3], 0x03);
		assert.equal(
			Buffer.from(req.subarray(5, 5 + req[4])).toString(),
			'target.example',
		);
		assert.equal((req[5 + req[4]] << 8) | req[6 + req[4]], 443);

		// Proxy replies success + 1 trailing byte.
		innerReadCtrl.enqueue(
			makeWisp(0x02, 1, [0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0, 0x42])
				.buffer,
		);
		const trailing = await reader.read();
		assert.deepEqual(
			[...new Uint8Array(trailing.value)],
			[0x02, 1, 0, 0, 0, 0x42],
		);

		// Second stream: proxy returns SOCKS5 connection refused (0x05) -> CLOSE 0x44.
		await writer.write(makeConnect(2, 443, 'refused.example'));
		await nextSent(); // rewritten CONNECT
		await nextSent(); // greeting
		innerReadCtrl.enqueue(makeWisp(0x02, 2, [0x05, 0x02]).buffer);
		await nextSent(); // auth
		innerReadCtrl.enqueue(makeWisp(0x02, 2, [0x01, 0x00]).buffer);
		await nextSent(); // CONNECT req
		innerReadCtrl.enqueue(
			makeWisp(0x02, 2, [0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]).buffer,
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
