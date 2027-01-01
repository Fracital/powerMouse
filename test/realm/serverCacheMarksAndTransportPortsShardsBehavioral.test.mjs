import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-cm-ports-shards-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export {
						CACHE_SECRET_KEY,
						newCacheSecret,
						useCacheSecret,
						cacheMarkOf,
						keepCacheSecretWith,
						renewCacheSecret,
					} from './src/server/cacheMarks.ts';
					export {
						privateChannel,
						messageOf,
						onPort,
						closePort,
					} from './src/transport/ports.ts';
					export {
						errorText,
						serveRaw,
						rawOverPort,
					} from './src/transport/shards.ts';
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

test('cacheMarks validates secrets, returns 16-char base64url marks, and rotates on renew', async () => {
	const { mod, dir } = await loadModules();
	try {
		assert.equal(mod.CACHE_SECRET_KEY, 'cacheMarkSecret');
		// Empty before secret is set.
		assert.equal(mod.cacheMarkOf('https://a.test'), '');
		// Invalid secrets are ignored.
		mod.useCacheSecret('not-hex');
		mod.useCacheSecret('A'.repeat(64));
		assert.equal(mod.cacheMarkOf('https://a.test'), '');

		const s1 = mod.newCacheSecret();
		assert.match(s1, /^[0-9a-f]{64}$/);
		mod.useCacheSecret(s1);
		assert.equal(mod.cacheMarkOf(null), '');

		const mA1 = mod.cacheMarkOf('https://a.test');
		const mA2 = mod.cacheMarkOf('https://a.test');
		const mACtrl = mod.cacheMarkOf('https://a.test', 'ctrl-1');
		const mB = mod.cacheMarkOf('https://b.test');
		assert.equal(mA1.length, 16);
		assert.equal(/[+/]/.test(mA1), false);
		assert.equal(mA1, mA2);
		assert.notEqual(mA1, mACtrl);
		assert.notEqual(mA1, mB);

		let kept = null;
		mod.keepCacheSecretWith(async (fresh) => {
			kept = fresh;
		});
		await mod.renewCacheSecret();
		assert.match(kept, /^[0-9a-f]{64}$/);
		assert.notEqual(kept, s1);
		assert.notEqual(mod.cacheMarkOf('https://a.test'), mA1);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('transport ports privateChannel/onPort/closePort deliver messages cleanly', async () => {
	const { mod, dir } = await loadModules();
	try {
		const [p1, p2] = mod.privateChannel();
		const got = await new Promise((resolve) => {
			mod.onPort(p1, 'message', (data) => {
				resolve(data);
			});
			p2.postMessage({ ok: 42 });
		});
		assert.deepEqual(got, { ok: 42 });
		mod.closePort(p1);
		mod.closePort(p2);
		// Calling closePort again is safe.
		mod.closePort(p1);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('shards errorText and serveRaw/rawOverPort round-trip data, datagrams, and closeReason', async () => {
	const { mod, dir } = await loadModules();
	try {
		assert.equal(mod.errorText(new Error('boom')), 'boom');
		assert.equal(mod.errorText('plain'), 'plain');

		const [clientPort, serverPort] = mod.privateChannel();
		const written = [];
		const sent = [];
		let readController;
		const serverRaw = {
			read: new ReadableStream({
				start(controller) {
					readController = controller;
					controller.enqueue(new Uint8Array([1, 2, 3]));
				},
			}),
			write: new WritableStream({
				write(chunk) {
					written.push([...chunk]);
					readController.close();
				},
			}),
			send: async (datagram) => {
				sent.push([...datagram]);
				if (datagram[0] === 9) throw new Error('denied');
			},
			closeReason: () => 7,
		};

		mod.serveRaw(serverPort, serverRaw);
		let ended = false;
		const clientRaw = mod.rawOverPort(
			clientPort,
			{ send: true, closeReason: true },
			() => {
				ended = true;
			},
		);

		await clientRaw.send(new Uint8Array([8]));
		await assert.rejects(() => clientRaw.send(new Uint8Array([9])), /denied/);
		assert.deepEqual(sent, [[8], [9]]);

		const writer = clientRaw.write.getWriter();
		await writer.write(new Uint8Array([4, 5]));
		await writer.close();

		const reader = clientRaw.read.getReader();
		const chunk = await reader.read();
		assert.deepEqual([...chunk.value], [1, 2, 3]);
		const done = await reader.read();
		assert.equal(done.done, true);
		assert.equal(ended, true);
		assert.equal(clientRaw.closeReason(), 7);
		assert.deepEqual(written, [[4, 5]]);
		await assert.rejects(
			() => clientRaw.send(new Uint8Array([1])),
			/the stream ended/,
		);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
