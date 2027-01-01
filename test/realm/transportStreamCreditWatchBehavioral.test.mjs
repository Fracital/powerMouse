import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-credit-watch-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export {
						STREAM_CREDIT,
						STREAM_LIMIT,
						UPLOAD_CREDIT,
						StreamCreditWatch,
						namesStreamCredit,
						relayCredit,
						serverStreamLimit,
						watchCredit,
					} from './src/transport/streamCredit.ts';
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

function makeInfo(extensions) {
	const parts = [0x05, 0, 0, 0, 0, 2, 0];
	for (const { id, payload } of extensions) {
		const len = payload.length;
		parts.push(
			id,
			len & 0xff,
			(len >>> 8) & 0xff,
			(len >>> 16) & 0xff,
			(len >>> 24) & 0xff,
			...payload,
		);
	}
	return new Uint8Array(parts);
}

test('streamCredit parses INFO extensions 0xE2 and 0xE3 and rejects malformed packets', async () => {
	const { mod, dir } = await loadModule();
	try {
		assert.equal(mod.STREAM_CREDIT, 0xe2);
		assert.equal(mod.STREAM_LIMIT, 0xe3);
		assert.equal(mod.UPLOAD_CREDIT, 0xe4);

		const withCredit = makeInfo([{ id: 0xe2, payload: [0, 0, 0, 0] }]);
		const withLimit = makeInfo([{ id: 0xe3, payload: [0x00, 0x04, 0, 0] }]);
		const withZeroLimit = makeInfo([{ id: 0xe3, payload: [0, 0, 0, 0] }]);
		const nonZeroStream = withCredit.slice();
		nonZeroStream[1] = 1;

		assert.equal(mod.namesStreamCredit(withCredit), true);
		assert.equal(mod.namesStreamCredit(withLimit), false);
		assert.equal(mod.namesStreamCredit(nonZeroStream), false);
		assert.equal(
			mod.namesStreamCredit(new Uint8Array([0x05, 0, 0, 0, 0, 2, 0, 0xe2, 99])),
			false,
		);

		assert.equal(mod.serverStreamLimit(withLimit), 1024);
		assert.equal(mod.serverStreamLimit(withZeroLimit), null);
		assert.equal(mod.serverStreamLimit(withCredit), null);
		assert.equal(mod.serverStreamLimit(nonZeroStream), null);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('StreamCreditWatch tracks newest settled connection and falls back on end', async () => {
	const { mod, dir } = await loadModule();
	try {
		const infoCredit = makeInfo([{ id: 0xe2, payload: [] }]);
		const v1Continue = new Uint8Array([0x03, 0, 0, 0, 0, 16, 0, 0, 0]);

		const w1 = new mod.StreamCreditWatch();
		w1.fromServer(infoCredit);
		assert.equal(mod.relayCredit.on, false);
		w1.fromClient(infoCredit);
		assert.equal(w1.on, true);
		assert.equal(mod.relayCredit.on, true);

		// A newer v1 connection without credit takes over once settled.
		const w2 = new mod.StreamCreditWatch();
		w2.fromServer(v1Continue);
		assert.equal(w2.on, false);
		assert.equal(mod.relayCredit.on, false);

		// Ending the v1 connection restores w1's credit state.
		w2.end();
		assert.equal(mod.relayCredit.on, true);

		w1.end();
		assert.equal(mod.relayCredit.on, false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('watchCredit forwards packets and tracks INFO credit negotiation over streams', async () => {
	const { mod, dir } = await loadModule();
	try {
		const infoCredit = makeInfo([{ id: 0xe2, payload: [] }]);
		let serverCtrl;
		const clientSent = [];
		const rawRead = new ReadableStream({
			start(controller) {
				serverCtrl = controller;
			},
		});
		const rawWrite = new WritableStream({
			write(packet) {
				clientSent.push(new Uint8Array(packet));
			},
		});
		const wrapped = mod.watchCredit(rawRead, rawWrite);
		const reader = wrapped.read.getReader();
		const writer = wrapped.write.getWriter();

		serverCtrl.enqueue(infoCredit.slice().buffer);
		const got = await reader.read();
		assert.deepEqual(new Uint8Array(got.value), infoCredit);
		assert.equal(mod.relayCredit.on, false);

		await writer.write(infoCredit);
		assert.equal(clientSent.length, 1);
		assert.equal(mod.relayCredit.on, true);

		serverCtrl.close();
		assert.equal((await reader.read()).done, true);
		assert.equal(mod.relayCredit.on, false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
