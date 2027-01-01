import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					watchTransportNotes,
					wispNote,
					relayNote,
					logTransport,
					rideOf,
					connectionLine,
				} from './src/transport/transportLog.ts';
				export {
					compileDomainMatcher,
					AdSessionTracker,
					encodeTlvFrame,
					encodeReqHead,
					parseRespHead,
					parseErrorFrame,
					TlvDecoder,
				} from './src/transport/transparentHttp.ts';
			`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('transportLog: dispatches wisp/relay/net notes and formats connectionLine', async () => {
	const {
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
		relayNote({ level: 'warn', text: 'dropped', verbose: true });
		logTransport('opened');
		logTransport('[wt] handshake ok');
		assert.deepEqual(notes, [
			{ level: 'info', text: '[wisp] connected' },
			{ level: 'warn', text: 'dropped', verbose: true },
			{ level: 'info', text: '[net] opened', verbose: true },
			{ level: 'info', text: '[wt] handshake ok', verbose: true },
		]);

		const wt = { base: { carrier: 'webtransport' } };
		assert.equal(rideOf(wt, true), 'on WebTransport (QUIC datagrams)');
		assert.equal(
			connectionLine(wt, '3', 'https://a.example', 'p1', 'anonymous', 2),
			'HTTP/3 to https://a.example, connection 2: QUIC over a Wisp UDP stream, on WebTransport (QUIC datagrams); partition p1, without credentials',
		);
		assert.equal(
			connectionLine(
				{ carrier: 'websocket' },
				'2',
				'https://b.example',
				'',
				'',
			),
			'HTTP/2 to https://b.example: TLS over a Wisp TCP stream, on the WebSocket (TCP)',
		);
	} finally {
		unwatch();
	}
});

test('transparentHttp: compileDomainMatcher and AdSessionTracker', async () => {
	const { compileDomainMatcher, AdSessionTracker } = await loadModules();

	const match = compileDomainMatcher([
		'ads.example.com',
		'*.rev.iq',
		'.cdn.test',
	]);
	assert.equal(match('ADS.example.com.'), true);
	assert.equal(match('sub.ads.example.com'), false);
	assert.equal(match('a.rev.iq'), true);
	assert.equal(match('rev.iq'), false);
	assert.equal(match('edge.cdn.test'), true);
	assert.equal(match('cdn.test'), false);

	const tracker = new AdSessionTracker('https://ad.example.co.uk/click');
	assert.equal(tracker.matchesUrl('https://sub.example.co.uk/land'), true);
	assert.equal(tracker.matchesUrl('https://other.example/'), false);
	tracker.recordRedirect('https://tracker.net/hop');
	assert.equal(tracker.matchesUrl('https://tracker.net/next'), true);
	assert.equal(tracker.checkUserNavigation('https://unrelated.org/'), false);
	assert.equal(tracker.active, false);
});

test('transparentHttp: TLV framing, encodeReqHead, parseRespHead, and parseErrorFrame', async () => {
	const {
		encodeTlvFrame,
		encodeReqHead,
		parseRespHead,
		parseErrorFrame,
		TlvDecoder,
	} = await loadModules();

	const f1 = encodeTlvFrame(0x12, new Uint8Array([1, 2, 3]));
	const f2 = encodeTlvFrame(0x13);
	const merged = new Uint8Array(f1.byteLength + f2.byteLength);
	merged.set(f1, 0);
	merged.set(f2, f1.byteLength);

	const dec = new TlvDecoder();
	assert.deepEqual(dec.push(merged.subarray(0, 4)), []);
	const out = dec.push(merged.subarray(4));
	assert.equal(out.length, 2);
	assert.equal(out[0].type, 0x12);
	assert.deepEqual([...out[0].payload], [1, 2, 3]);
	assert.equal(out[1].type, 0x13);
	assert.equal(out[1].payload.byteLength, 0);

	const req = encodeReqHead(
		'GET',
		'/hello',
		[
			['host', 'a.example'],
			['bad', 'x\ny'],
		],
		3,
	);
	assert.equal(req[0], 0x01);
	assert.equal(req[5], 3);

	const enc = new TextEncoder();
	const nameBytes = enc.encode('content-type');
	const valBytes = enc.encode('text/plain');
	const protoBytes = enc.encode('h2');
	const respBuf = new Uint8Array(
		1 +
			2 +
			1 +
			protoBytes.length +
			2 +
			2 +
			nameBytes.length +
			2 +
			valBytes.length,
	);
	let o = 0;
	respBuf[o++] = 1;
	respBuf[o++] = 200;
	respBuf[o++] = 0;
	respBuf[o++] = protoBytes.length;
	respBuf.set(protoBytes, o);
	o += protoBytes.length;
	respBuf[o++] = 1;
	respBuf[o++] = 0;
	respBuf[o++] = nameBytes.length;
	respBuf[o++] = 0;
	respBuf.set(nameBytes, o);
	o += nameBytes.length;
	respBuf[o++] = valBytes.length;
	respBuf[o++] = 0;
	respBuf.set(valBytes, o);
	assert.deepEqual(parseRespHead(respBuf), {
		flags: 1,
		status: 200,
		proto: 'h2',
		headers: [['content-type', 'text/plain']],
	});

	assert.deepEqual(parseErrorFrame(new Uint8Array([0xf6, 0x01, 0x6f, 0x6b])), {
		status: 502,
		message: 'ok',
	});
});
