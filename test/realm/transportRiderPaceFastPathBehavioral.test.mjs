import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-rider-pace-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { paceRider } from './src/transport/riderPace.ts';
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

function makePacket(type, streamId, payloadLen) {
	const buf = new Uint8Array(5 + payloadLen);
	buf[0] = type;
	buf[1] = streamId & 0xff;
	buf[2] = (streamId >>> 8) & 0xff;
	buf[3] = (streamId >>> 16) & 0xff;
	buf[4] = (streamId >>> 24) & 0xff;
	return buf;
}

test('paceRider delivers TCP DATA, short packets, UDP fast-path, and reports exact took bytes', async () => {
	const { mod, dir } = await loadModule();
	try {
		const took = [];
		const got = [];
		const port = {
			postMessage(msg) {
				took.push(msg.took);
			},
		};
		const pace = mod.paceRider(port, (pkt) => got.push(pkt.byteLength));

		// Register stream 7 as UDP.
		const udpConnect = new Uint8Array([0x01, 7, 0, 0, 0, 0x02]);
		pace.sent(udpConnect);

		const tcpData = makePacket(0x02, 1, 100).buffer;
		const udpData = makePacket(0x02, 7, 40).buffer;
		const udpClose = makePacket(0x04, 7, 0).buffer;
		const tiny = new Uint8Array([1, 2, 3]).buffer;

		pace.take([tcpData, udpData, udpClose, tiny]);
		assert.deepEqual(got, [45, 5, 105, 3]);
		assert.deepEqual(took, [158]);

		pace.end(true);
		// Post-end take is ignored.
		pace.take([makePacket(0x02, 1, 10).buffer]);
		assert.equal(got.length, 4);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
