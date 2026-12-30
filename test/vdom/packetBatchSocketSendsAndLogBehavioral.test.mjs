import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule(entryPoint) {
	const result = await build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

function makeWispPacket(type, streamId) {
	const buf = new ArrayBuffer(5);
	const bytes = new Uint8Array(buf);
	bytes[0] = type;
	new DataView(buf).setUint32(1, streamId, true);
	return buf;
}

test('packetBatch batches packets, flushes on max, owns subarray buffers, and wispFeed delays CLOSE after DATA', async () => {
	const { PacketBatch, ownBuffer, wispFeed } = await loadModule(
		'src/transport/packetBatch.ts',
	);

	// PacketBatch flush on max and clear
	const posted = [];
	const batch = new PacketBatch((items) => posted.push(items), { max: 10 });
	batch.push(new ArrayBuffer(4));
	batch.push(new ArrayBuffer(6)); // hits max=10 -> immediate flush
	assert.equal(posted.length, 1);
	assert.equal(posted[0].length, 2);

	batch.push(new ArrayBuffer(3));
	batch.clear();
	await new Promise((r) => setTimeout(r, 15));
	assert.equal(posted.length, 1);

	// ownBuffer zero-copy vs subarray copy
	const full = new Uint8Array([1, 2, 3, 4]);
	assert.equal(ownBuffer(full), full.buffer);
	const sub = full.subarray(1, 3);
	const copied = ownBuffer(sub);
	assert.notEqual(copied, full.buffer);
	assert.deepEqual(Array.from(new Uint8Array(copied)), [2, 3]);

	// wispFeed delays CLOSE for stream that received DATA in the same task
	const fed = [];
	const feed = wispFeed((pkt) => fed.push(new Uint8Array(pkt)[0]));
	feed.push(makeWispPacket(0x02, 7)); // DATA stream 7
	feed.push(makeWispPacket(0x04, 7)); // CLOSE stream 7 -> held
	feed.push(makeWispPacket(0x02, 8)); // DATA stream 8 -> held behind CLOSE
	assert.deepEqual(fed, [0x02]);
	await new Promise((r) => setTimeout(r, 20));
	assert.deepEqual(fed, [0x02, 0x04, 0x02]);

	// flush() drains held packets immediately
	const fed2 = [];
	const feed2 = wispFeed((pkt) => fed2.push(new Uint8Array(pkt)[0]));
	feed2.push(makeWispPacket(0x02, 9));
	feed2.push(makeWispPacket(0x04, 9));
	assert.deepEqual(fed2, [0x02]);
	feed2.flush();
	assert.deepEqual(fed2, [0x02, 0x04]);
});

test('socketSends acknowledgedSends preserves order across sync/async/errors and settledSends serializes epoxy', async () => {
	const { acknowledgedSends, settledSends } = await loadModule(
		'src/transport/socketSends.ts',
	);

	const acks = [];
	let resolveFirst;
	const wrapped = acknowledgedSends(
		(data) => {
			if (data === 'slow')
				return new Promise((r) => {
					resolveFirst = () => {
						acks.push('done:slow');
						r();
					};
				});
			if (data === 'throw') throw new Error('sync boom');
			if (data === 'reject') return Promise.reject(new Error('async boom'));
			acks.push(`sync:${data}`);
			return undefined;
		},
		() => acks.push('ack'),
	);

	wrapped('slow');
	wrapped('sync1');
	wrapped('throw');
	wrapped('reject');
	assert.deepEqual(acks, ['sync:sync1']);
	resolveFirst();
	await new Promise((r) => setTimeout(r, 15));
	assert.deepEqual(acks, [
		'sync:sync1',
		'done:slow',
		'ack',
		'ack',
		'ack',
		'ack',
	]);

	// settledSends passes through transport without client.connect_websocket
	class PlainTransport {
		connect() {
			return [() => 'plain-send', () => {}];
		}
	}
	const PlainWrapped = settledSends(PlainTransport);
	const plain = new PlainWrapped();
	assert.equal(plain.connect()[0]('x'), 'plain-send');
});

test('transportLog emits notes, isolates throwing listeners, normalizes relayNote, and formats connectionLine', async () => {
	const {
		watchTransportNotes,
		wispNote,
		relayNote,
		logTransport,
		rideOf,
		connectionLine,
	} = await loadModule('src/transport/transportLog.ts');

	const notes = [];
	const unwatchBad = watchTransportNotes(() => {
		throw new Error('listener boom');
	});
	const unwatch = watchTransportNotes((note) => notes.push(note));

	wispNote('warn', 'dropped');
	relayNote({ level: 'bogus', text: 'relayed', verbose: true });
	logTransport('opening');
	logTransport('[wt] session');

	unwatchBad();
	unwatch();
	wispNote('info', 'ignored');

	assert.deepEqual(notes, [
		{ level: 'warn', text: '[wisp] dropped' },
		{ level: 'info', text: 'relayed', verbose: true },
		{ level: 'info', text: '[net] opening', verbose: true },
		{ level: 'info', text: '[wt] session', verbose: true },
	]);

	const nested = { base: { base: { carrier: 'webtransport' } } };
	assert.equal(rideOf(nested, true), 'on WebTransport (QUIC datagrams)');
	assert.equal(
		rideOf({ carrier: 'websocket' }, false),
		'on the WebSocket (TCP)',
	);
	assert.match(
		connectionLine(nested, '3', 'https://example.com', 'p1', 'anonymous', 2),
		/HTTP\/3 to https:\/\/example\.com, connection 2: QUIC over a Wisp UDP stream, on WebTransport \(QUIC datagrams\); partition p1, without credentials/,
	);
});
