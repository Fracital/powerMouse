import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					transportLog,
					watchTransportNotes,
					wispNote,
					relayNote,
					logTransport,
					rideOf,
					connectionLine,
				} from './src/transport/transportLog.ts';
				export {
					isPortBody,
					sendBody,
					receiveCounted,
					shortLength,
					INLINE_MAX,
					readShort,
				} from './src/transport/bodyPort.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('transportLog emits wisp/net/wt/relay notes and formats connectionLine', async () => {
	const {
		transportLog,
		watchTransportNotes,
		wispNote,
		relayNote,
		logTransport,
		rideOf,
		connectionLine,
	} = await loadModules();

	const notes = [];
	const unwatch = watchTransportNotes((n) => notes.push(n));
	try {
		wispNote('info', 'connected');
		logTransport('HTTP/2 ready');
		logTransport('[wt] #1 up');
		relayNote({ level: 'warn', text: 'relayed', verbose: true });
		transportLog.on = true;

		assert.deepEqual(notes, [
			{ level: 'info', text: '[wisp] connected' },
			{ level: 'info', text: '[net] HTTP/2 ready', verbose: true },
			{ level: 'info', text: '[wt] #1 up', verbose: true },
			{ level: 'warn', text: 'relayed', verbose: true },
		]);

		const wtTransport = { base: { carrier: 'webtransport' } };
		assert.equal(rideOf(wtTransport, true), 'on WebTransport (QUIC datagrams)');
		assert.equal(
			rideOf(wtTransport, false),
			"on WebTransport (the session's QUIC stream)",
		);
		assert.match(
			connectionLine(
				{ carrier: 'websocket' },
				'1.1',
				'https://example.com',
				'p1',
				'anonymous',
				2,
			),
			/HTTP\/1\.1 to https:\/\/example\.com, connection 2: TLS over a Wisp TCP stream, on the WebSocket \(TCP\); partition p1, without credentials/,
		);
	} finally {
		transportLog.on = false;
		unwatch();
	}
});

test('bodyPort transfers chunks with encoded byte count and handles shortLength/readShort', async () => {
	const {
		isPortBody,
		sendBody,
		receiveCounted,
		shortLength,
		INLINE_MAX,
		readShort,
	} = await loadModules();

	assert.equal(shortLength([['Content-Length', String(INLINE_MAX)]]), true);
	assert.equal(
		shortLength([['Content-Length', String(INLINE_MAX + 1)]]),
		false,
	);
	assert.equal(shortLength([['Content-Length', 'abc']]), false);
	assert.equal(shortLength([['X-Other', '1']]), false);

	const shortStream = new ReadableStream({
		start(c) {
			c.enqueue(new Uint8Array([1, 2, 3]));
			c.close();
		},
	});
	const shortResult = await readShort(shortStream);
	assert.deepEqual(Array.from(new Uint8Array(shortResult.whole)), [1, 2, 3]);

	const src = new ReadableStream({
		start(c) {
			c.enqueue(new Uint8Array([10, 20]));
			c.enqueue(new Uint8Array([30, 40]));
			c.close();
		},
	});
	const portBody = sendBody(src, true, () => 42);
	assert.equal(isPortBody(portBody), true);
	assert.equal(isPortBody(null), false);

	let settled = false;
	const { body, encodedBytes } = receiveCounted(portBody, () => {
		settled = true;
	});
	const reader = body.getReader();
	const out = [];
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		out.push(...value);
	}
	assert.deepEqual(out, [10, 20, 30, 40]);
	assert.equal(encodedBytes(), 42);
	assert.equal(settled, true);
});
