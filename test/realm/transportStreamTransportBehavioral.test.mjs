import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-stream-tx-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { default as StreamTransport } from './src/transport/StreamTransport.ts';
					export {
						default as RevivingTransport,
						wispGone,
					} from './src/transport/RevivingTransport.ts';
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

test('StreamTransport opens UDP and TCP/TLS streams and throws on RPC failure', async () => {
	const { mod, dir } = await loadModules();
	try {
		const calls = [];
		const { port1, port2 } = new MessageChannel();
		const transport = new mod.StreamTransport(port1);
		transport.rpc = {
			abort() {},
			async call(name, payload, transfer) {
				calls.push({ name, payload, transferLen: transfer.length });
				if (payload.host === 'fail.example') {
					payload.stream.close();
					return { result: 'failure', error: 'blocked by relay' };
				}
				payload.stream.postMessage({ ok: true, kind: name });
				return { result: 'success' };
			},
		};

		const udpPort = await transport.stream('udp', 'stun.example', 3478);
		const udpMsg = await new Promise((resolve) => {
			udpPort.addEventListener('message', (e) => resolve(e.data), {
				once: true,
			});
			udpPort.start();
		});
		assert.deepEqual(udpMsg, { ok: true, kind: 'udp' });
		udpPort.close();

		const tcpPort = await transport.stream('tcp', 'tls.example', 443, true);
		const tcpMsg = await new Promise((resolve) => {
			tcpPort.addEventListener('message', (e) => resolve(e.data), {
				once: true,
			});
			tcpPort.start();
		});
		assert.deepEqual(tcpMsg, { ok: true, kind: 'tcp' });
		tcpPort.close();

		await assert.rejects(
			() => transport.stream('tcp', 'fail.example', 80),
			/blocked by relay/,
		);

		assert.equal(calls.length, 3);
		assert.equal(calls[0].name, 'udp');
		assert.equal(calls[0].payload.port, 3478);
		assert.equal(calls[0].transferLen, 1);
		assert.equal(calls[1].name, 'tcp');
		assert.equal(calls[1].payload.tls, true);
		assert.equal(calls[2].payload.tls, false);
		port1.close();
		port2.close();
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('RevivingTransport wispGone detects dead carrier errors and lost() revives before next request', async () => {
	const { mod, dir } = await loadModules();
	try {
		assert.equal(mod.wispGone(new Error('MuxTaskEnded')), true);
		assert.equal(mod.wispGone('WebTransportCarrierLost'), true);
		assert.equal(mod.wispGone(new Error('WsImplSocketClosed')), true);
		assert.equal(mod.wispGone(new Error('TLS certificate invalid')), false);

		let built = 0;
		const seen = [];
		const make = () => {
			const gen = ++built;
			return {
				async init() {},
				async request(url) {
					seen.push(`${gen}:${url}`);
					return {
						body: new Uint8Array(),
						headers: [],
						status: 200,
						statusText: 'OK',
					};
				},
				connect() {
					throw new Error('unused');
				},
			};
		};
		const rt = new mod.RevivingTransport(make);
		assert.equal(built, 1);
		await rt.request(
			new URL('https://a.example/1'),
			'GET',
			null,
			[],
			undefined,
		);
		assert.deepEqual(seen, ['1:https://a.example/1']);

		rt.lost();
		await rt.request(
			new URL('https://a.example/2'),
			'GET',
			null,
			[],
			undefined,
		);
		assert.equal(built, 2);
		assert.deepEqual(seen, ['1:https://a.example/1', '2:https://a.example/2']);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
