import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-sh-bb-tl-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { BodyBytes } from './src/server/bodyBytes.ts';
					export { ShieldsStore } from './src/server/shields.ts';
					export {
						watchTransportNotes,
						wispNote,
						relayNote,
						logTransport,
						rideOf,
						connectionLine,
					} from './src/transport/transportLog.ts';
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

test('BodyBytes handles empty, single, multi-chunk bodies, handOver, and non-Uint8Array rejection', async () => {
	const { mod, dir } = await loadModules();
	try {
		const empty = await mod.BodyBytes.read(new Response(null));
		assert.equal(empty.size, 0);
		assert.equal(empty.bytes.byteLength, 0);
		assert.equal(empty.handOver().byteLength, 0);

		const single = new mod.BodyBytes([new Uint8Array([1, 2, 3])]);
		assert.equal(single.size, 3);
		assert.deepEqual([...new Uint8Array(single.handOver())], [1, 2, 3]);
		// Single chunk handOver copies so bytes stay valid.
		assert.deepEqual([...single.bytes], [1, 2, 3]);

		const multi = new mod.BodyBytes([
			new Uint8Array([1, 2]),
			new Uint8Array([]),
			new Uint8Array([3, 4, 5]),
		]);
		assert.equal(multi.size, 5);
		assert.deepEqual([...multi.bytes], [1, 2, 3, 4, 5]);
		assert.deepEqual([...new Uint8Array(multi.handOver())], [1, 2, 3, 4, 5]);

		const badRes = {
			body: new ReadableStream({
				start(controller) {
					controller.enqueue('not-bytes');
					controller.close();
				},
			}),
		};
		await assert.rejects(() => mod.BodyBytes.read(badRes), TypeError);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('transportLog emits notes, isolates throwing listeners, unwraps carriers, and formats connectionLine', async () => {
	const { mod, dir } = await loadModules();
	try {
		const seen = [];
		const unBad = mod.watchTransportNotes(() => {
			throw new Error('listener boom');
		});
		const unGood = mod.watchTransportNotes((note) => seen.push(note));

		mod.wispNote('warn', 'dropped');
		mod.relayNote({ level: 'info', text: '[net] relayed', verbose: true });
		mod.logTransport('opened');
		mod.logTransport('[wt] datagram');

		assert.deepEqual(seen, [
			{ level: 'warn', text: '[wisp] dropped' },
			{ level: 'info', text: '[net] relayed', verbose: true },
			{ level: 'info', text: '[net] opened', verbose: true },
			{ level: 'info', text: '[wt] datagram', verbose: true },
		]);

		unBad();
		unGood();
		mod.wispNote('info', 'silent');
		assert.equal(seen.length, 4);

		const wtWrapped = { base: { carrier: 'webtransport' } };
		const wsWrapped = { carrier: 'websocket' };
		assert.equal(
			mod.rideOf(wtWrapped, true),
			'on WebTransport (QUIC datagrams)',
		);
		assert.equal(
			mod.rideOf(wtWrapped, false),
			"on WebTransport (the session's QUIC stream)",
		);
		assert.equal(mod.rideOf(wsWrapped, false), 'on the WebSocket (TCP)');
		assert.equal(
			mod.connectionLine(
				wtWrapped,
				'3',
				'https://example.com',
				'example.com same-site',
				'anonymous',
				2,
			),
			'HTTP/3 to https://example.com, connection 2: QUIC over a Wisp UDP stream, on WebTransport (QUIC datagrams); partition example.com same-site, without credentials',
		);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('ShieldsStore enforces wildcard defaults, per-host overrides, onion exemption, and allowHttp', async () => {
	const { mod, dir } = await loadModules();
	try {
		const store = new mod.ShieldsStore();
		assert.equal(store.blocks('example.com'), true);
		assert.equal(store.httpsUpgrade('example.com'), false);
		assert.equal(store.cookies('example.com'), 'allow');
		assert.equal(store.fingerprintConfig('example.com'), undefined);

		store.set(
			[
				{
					host: '*',
					enabled: true,
					mode: 'standard',
					httpsUpgrade: 'strict',
					cookies: 'third-party',
				},
				{
					host: 'Off.Example',
					enabled: false,
					mode: 'allow',
					httpsUpgrade: 'strict',
					cookies: 'all',
					blockScripts: true,
				},
			],
			123456,
		);
		assert.equal(store.seed, 123456);
		// Invalid seeds do not overwrite.
		store.set(
			[
				{
					host: '*',
					enabled: true,
					mode: 'standard',
					httpsUpgrade: 'strict',
					cookies: 'third-party',
				},
				{
					host: 'Off.Example',
					enabled: false,
					mode: 'allow',
					httpsUpgrade: 'strict',
					cookies: 'all',
					blockScripts: true,
				},
			],
			-1,
		);
		assert.equal(store.seed, 123456);

		assert.equal(store.standard('a.example'), true);
		assert.equal(store.httpsUpgrade('a.example'), true);
		assert.equal(store.httpsOnly('a.example'), true);
		assert.equal(store.cookies('a.example'), 'third-party');
		assert.equal(store.httpsUpgrade('duck.onion.'), false);
		assert.equal(store.httpsOnly('duck.onion'), false);

		store.allowHttp('A.Example');
		assert.equal(store.httpsUpgrade('a.example'), false);
		assert.equal(store.httpsOnly('a.example'), false);

		assert.equal(store.down('off.example'), true);
		assert.equal(store.blocks('off.example'), false);
		assert.equal(store.cookies('off.example'), 'allow');
		assert.equal(store.blockScripts('off.example'), false);
		assert.equal(store.fingerprint('off.example'), false);
		assert.deepEqual(store.fingerprintConfig('off.example'), []);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
