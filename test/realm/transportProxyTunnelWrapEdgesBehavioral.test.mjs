import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-proxy-wrap-'));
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

function makeConnect(streamId, streamType, port, host) {
	const hostBytes = Buffer.from(host, 'utf8');
	const out = new Uint8Array(8 + hostBytes.length);
	out[0] = 0x01; // CONNECT
	out[1] = streamId & 0xff;
	out[2] = (streamId >>> 8) & 0xff;
	out[3] = (streamId >>> 16) & 0xff;
	out[4] = (streamId >>> 24) & 0xff;
	out[5] = streamType;
	out[6] = port & 0xff;
	out[7] = (port >>> 8) & 0xff;
	out.set(hostBytes, 8);
	return out;
}

function readStreamId(pkt) {
	return (pkt[1] | (pkt[2] << 8) | (pkt[3] << 16) | (pkt[4] << 24)) >>> 0;
}

test('wrapWispPipeWithProxy blocks UDP CONNECT with CLOSE 0x48 and forwards TCP CONNECT to proxy', async () => {
	const { mod, dir } = await loadModule();
	try {
		let innerReadCtrl;
		const forwarded = [];
		const inner = {
			read: new ReadableStream({
				start(controller) {
					innerReadCtrl = controller;
				},
			}),
			write: new WritableStream({
				write(pkt) {
					forwarded.push(new Uint8Array(pkt));
				},
			}),
		};

		const wrapped = mod.wrapWispPipeWithProxy(inner, {
			type: 'http',
			host: 'proxy.local',
			port: 8080,
		});
		const reader = wrapped.read.getReader();
		const writer = wrapped.write.getWriter();

		// UDP stream must be refused locally with CLOSE 0x48.
		await writer.write(makeConnect(7, 0x02, 443, 'target.example'));
		const refused = await reader.read();
		assert.equal(refused.done, false);
		const refusedBytes = new Uint8Array(refused.value);
		assert.equal(refusedBytes[0], 0x04); // CLOSE
		assert.equal(readStreamId(refusedBytes), 7);
		assert.equal(refusedBytes[5], 0x48); // CLOSE_BLOCKED
		assert.equal(forwarded.length, 0);

		// TCP stream CONNECT is rewritten to the configured HTTP proxy,
		// followed by the HTTP CONNECT request DATA frame.
		await writer.write(makeConnect(8, 0x01, 443, 'target.example'));
		assert.equal(forwarded.length, 2);
		const rewrite = forwarded[0];
		assert.equal(rewrite[0], 0x01);
		assert.equal(readStreamId(rewrite), 8);
		assert.equal(rewrite[5], 0x01);
		assert.equal(rewrite[6] | (rewrite[7] << 8), 8080);
		assert.equal(
			Buffer.from(rewrite.subarray(8)).toString('utf8'),
			'proxy.local',
		);
		const connectData = forwarded[1];
		assert.equal(connectData[0], 0x02);
		assert.equal(readStreamId(connectData), 8);
		assert.match(
			Buffer.from(connectData.subarray(5)).toString('utf8'),
			/^CONNECT target\.example:443 HTTP\/1\.1\r\n/,
		);

		// Closing inner stream closes wrapped readable stream cleanly.
		innerReadCtrl.close();
		// Drain any queued handshake responses until done.
		let ended = false;
		for (let i = 0; i < 4; i++) {
			const next = await reader.read();
			if (next.done) {
				ended = true;
				break;
			}
		}
		assert.equal(ended, true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
