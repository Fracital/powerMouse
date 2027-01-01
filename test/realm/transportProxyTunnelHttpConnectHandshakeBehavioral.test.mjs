import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-http-connect-'));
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
	const data =
		typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
	const out = new Uint8Array(5 + data.length);
	out[0] = type;
	out[1] = streamId & 0xff;
	out[2] = (streamId >>> 8) & 0xff;
	out[3] = (streamId >>> 16) & 0xff;
	out[4] = (streamId >>> 24) & 0xff;
	out.set(data, 5);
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

test('wrapWispPipeWithProxy handles HTTP CONNECT Basic auth, split 200 header, and 407/502 errors', async () => {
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
			type: 'http',
			host: 'proxy.local',
			port: 8080,
			username: 'alice',
			password: 'secret',
		});
		const reader = wrapped.read.getReader();
		const writer = wrapped.write.getWriter();

		await writer.write(makeConnect(1, 443, '::1'));
		await nextSent(); // rewritten CONNECT
		const req = Buffer.from((await nextSent()).subarray(5)).toString('utf8');
		const expectedAuth = Buffer.from('alice:secret', 'utf8').toString('base64');
		assert.match(req, /^CONNECT \[::1\]:443 HTTP\/1\.1\r\n/);
		assert.ok(req.includes(`Proxy-Authorization: Basic ${expectedAuth}\r\n`));

		// Split 200 response across two DATA packets plus trailing byte 0x99.
		innerReadCtrl.enqueue(makeWisp(0x02, 1, 'HTTP/1.1 200 Connection ').buffer);
		innerReadCtrl.enqueue(
			makeWisp(
				0x02,
				1,
				Buffer.concat([
					Buffer.from('Established\r\n\r\n', 'utf8'),
					Buffer.from([0x99]),
				]),
			).buffer,
		);
		const trailing = await reader.read();
		assert.deepEqual(
			[...new Uint8Array(trailing.value)],
			[0x02, 1, 0, 0, 0, 0x99],
		);

		// 407 maps to CLOSE_BLOCKED (0x48).
		await writer.write(makeConnect(2, 443, 'auth.example'));
		await nextSent();
		await nextSent();
		innerReadCtrl.enqueue(
			makeWisp(0x02, 2, 'HTTP/1.1 407 Proxy Auth Required\r\n\r\n').buffer,
		);
		const closed407 = new Uint8Array((await reader.read()).value);
		assert.equal(closed407[0], 0x04);
		assert.equal(closed407[1], 2);
		assert.equal(closed407[5], 0x48);

		// 502 maps to CLOSE_UNREACHABLE (0x42).
		await writer.write(makeConnect(3, 443, 'down.example'));
		await nextSent();
		await nextSent();
		innerReadCtrl.enqueue(
			makeWisp(0x02, 3, 'HTTP/1.1 502 Bad Gateway\r\n\r\n').buffer,
		);
		const closed502 = new Uint8Array((await reader.read()).value);
		assert.equal(closed502[0], 0x04);
		assert.equal(closed502[1], 3);
		assert.equal(closed502[5], 0x42);

		innerReadCtrl.close();
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
