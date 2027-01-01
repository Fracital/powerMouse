import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-log-batch-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export {
						connectionLine,
						logTransport,
						relayNote,
						rideOf,
						watchTransportNotes,
						wispNote,
					} from './src/transport/transportLog.ts';
					export {
						PacketBatch,
						ownBuffer,
						wispFeed,
					} from './src/transport/packetBatch.ts';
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

function makePacket(type, streamId, payload = []) {
	const out = new Uint8Array(5 + payload.length);
	out[0] = type;
	out[1] = streamId & 0xff;
	out[2] = (streamId >>> 8) & 0xff;
	out[3] = (streamId >>> 16) & 0xff;
	out[4] = (streamId >>> 24) & 0xff;
	out.set(payload, 5);
	return out;
}

test('transportLog relays notes, formats prefixes, walks carrier wrappers, and builds connection lines', async () => {
	const { mod, dir } = await loadModules();
	const seen = [];
	const unwatch = mod.watchTransportNotes((note) => seen.push(note));
	try {
		mod.wispNote('warn', 'dropped');
		mod.logTransport('opened');
		mod.logTransport('[wt] handshake');
		mod.relayNote(null);
		mod.relayNote({ level: 'bogus', text: 'coerced', verbose: true });
		mod.relayNote({ level: 'warn', text: 'alert', verbose: 'yes' });

		assert.deepEqual(seen, [
			{ level: 'warn', text: '[wisp] dropped' },
			{ level: 'info', text: '[net] opened', verbose: true },
			{ level: 'info', text: '[wt] handshake', verbose: true },
			{ level: 'info', text: 'coerced', verbose: true },
			{ level: 'warn', text: 'alert' },
		]);

		const wrappedWt = { base: { base: { carrier: 'webtransport' } } };
		const wrappedWs = { base: { carrier: 'websocket' } };
		assert.equal(
			mod.rideOf(wrappedWt, true),
			'on WebTransport (QUIC datagrams)',
		);
		assert.equal(
			mod.rideOf(wrappedWt, false),
			"on WebTransport (the session's QUIC stream)",
		);
		assert.equal(mod.rideOf(wrappedWs, false), 'on the WebSocket (TCP)');
		assert.equal(
			mod.rideOf({}, false),
			"on the transport's own connection to its relay",
		);

		assert.equal(
			mod.connectionLine(
				wrappedWt,
				'3',
				'https://cdn.example',
				'site-a',
				'anonymous',
				2,
			),
			'HTTP/3 to https://cdn.example, connection 2: QUIC over a Wisp UDP stream, on WebTransport (QUIC datagrams); partition site-a, without credentials',
		);
		assert.equal(
			mod.connectionLine(
				wrappedWs,
				undefined,
				'http://plain.example',
				'',
				'include',
				1,
			),
			'HTTP (version not reported) to http://plain.example: a Wisp TCP stream, on the WebSocket (TCP)',
		);
	} finally {
		unwatch();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('PacketBatch flushes at max/clear and wispFeed defers same-task CLOSE after DATA', async () => {
	const { mod, dir } = await loadModules();
	try {
		const posted = [];
		const batch = new mod.PacketBatch((b) => posted.push(b), { max: 10 });
		batch.push(new ArrayBuffer(6));
		assert.equal(posted.length, 0);
		batch.push(new ArrayBuffer(5));
		assert.equal(posted.length, 1);
		assert.equal(posted[0].length, 2);

		batch.push(new ArrayBuffer(3));
		batch.clear();
		batch.flush();
		assert.equal(posted.length, 1);

		const whole = new Uint8Array([1, 2, 3]);
		assert.equal(mod.ownBuffer(whole), whole.buffer);
		const view = whole.subarray(1, 3);
		assert.notEqual(mod.ownBuffer(view), whole.buffer);
		assert.deepEqual(
			new Uint8Array(mod.ownBuffer(view)),
			new Uint8Array([2, 3]),
		);

		const got = [];
		const feed = mod.wispFeed((pkt) => got.push(new Uint8Array(pkt)[0]));
		feed.push(makePacket(0x02, 5, [1]).buffer);
		feed.push(makePacket(0x04, 5, [0x02]).buffer);
		assert.deepEqual(got, [0x02]);
		feed.flush();
		assert.deepEqual(got, [0x02, 0x04]);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
