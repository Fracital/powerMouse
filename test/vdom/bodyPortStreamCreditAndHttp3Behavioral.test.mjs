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

function makeInfoPacket(extensions) {
	let extLen = 0;
	for (const [, payload] of extensions) extLen += 5 + payload.length;
	const pkt = new Uint8Array(7 + extLen);
	pkt[0] = 0x05; // INFO, stream 0
	pkt[5] = 2; // major
	pkt[6] = 0; // minor
	let off = 7;
	for (const [id, payload] of extensions) {
		pkt[off] = id;
		new DataView(pkt.buffer).setUint32(off + 1, payload.length, true);
		pkt.set(payload, off + 5);
		off += 5 + payload.length;
	}
	return pkt;
}

test('bodyPort transfers chunks, reports encodedBytes, handles cancel/error, and readShort inlines or streams', async () => {
	const {
		isPortBody,
		shortLength,
		readShort,
		sendBody,
		receiveBody,
		receiveCounted,
		INLINE_MAX,
	} = await loadModule('src/transport/bodyPort.ts');

	assert.equal(isPortBody(null), false);
	assert.equal(isPortBody({}), false);
	assert.equal(isPortBody({ $stompBodyPort: {} }), true);

	assert.equal(shortLength([['Content-Length', '100']]), true);
	assert.equal(shortLength([['content-length', String(INLINE_MAX)]]), true);
	assert.equal(
		shortLength([['content-length', String(INLINE_MAX + 1)]]),
		false,
	);
	assert.equal(shortLength([['content-length', 'abc']]), false);
	assert.equal(shortLength([]), false);

	// readShort fast inline path
	const small = new ReadableStream({
		start(c) {
			c.enqueue(new Uint8Array([1, 2]));
			c.enqueue(new Uint8Array([3, 4]));
			c.close();
		},
	});
	const inlined = await readShort(small);
	assert.ok(inlined.whole instanceof ArrayBuffer);
	assert.deepEqual(Array.from(new Uint8Array(inlined.whole)), [1, 2, 3, 4]);

	// readShort falls back to stream when size > INLINE_MAX
	const big = new ReadableStream({
		start(c) {
			c.enqueue(new Uint8Array(INLINE_MAX + 10));
			c.close();
		},
	});
	const streamed = await readShort(big);
	assert.equal(streamed.whole, null);
	const rBig = streamed.rest.getReader();
	let total = 0;
	for (;;) {
		const { done, value } = await rBig.read();
		if (done) break;
		total += value.byteLength;
	}
	assert.equal(total, INLINE_MAX + 10);

	// readShort propagates upstream error on returned rest stream
	const errStream = new ReadableStream({
		start(c) {
			c.error(new Error('short boom'));
		},
	});
	const errRes = await readShort(errStream);
	assert.equal(errRes.whole, null);
	await assert.rejects(() => errRes.rest.getReader().read(), /short boom/);

	// sendBody + receiveCounted roundtrip
	let settledCount = 0;
	const src = new ReadableStream({
		start(c) {
			c.enqueue(new Uint8Array([10, 20]));
			c.enqueue(new Uint8Array([30]));
			c.close();
		},
	});
	const portBody = sendBody(src, true, () => 123);
	assert.equal(isPortBody(portBody), true);
	const { body, encodedBytes } = receiveCounted(portBody, () => settledCount++);
	const got = [];
	const r = body.getReader();
	for (;;) {
		const { done, value } = await r.read();
		if (done) break;
		got.push(...value);
	}
	assert.deepEqual(got, [10, 20, 30]);
	assert.equal(encodedBytes(), 123);
	assert.equal(settledCount, 1);

	// cancel on receiver cancels sender upstream stream
	let upstreamCancelled = false;
	const slow = new ReadableStream({
		cancel() {
			upstreamCancelled = true;
		},
	});
	const slowPort = sendBody(slow, true);
	const slowRecv = receiveBody(slowPort);
	await slowRecv.cancel('stop');
	await new Promise((res) => setTimeout(res, 20));
	assert.equal(upstreamCancelled, true);
});

test('streamCredit parses INFO extensions, tracks relayCredit, and handles watchCredit pull cancel after await', async () => {
	const {
		STREAM_CREDIT,
		STREAM_LIMIT,
		namesStreamCredit,
		serverStreamLimit,
		relayCredit,
		StreamCreditWatch,
		watchCredit,
	} = await loadModule('src/transport/streamCredit.ts');

	const creditInfo = makeInfoPacket([[STREAM_CREDIT, new Uint8Array(0)]]);
	const limitBuf = new Uint8Array(4);
	new DataView(limitBuf.buffer).setUint32(0, 64, true);
	const limitInfo = makeInfoPacket([[STREAM_LIMIT, limitBuf]]);
	const zeroLimitBuf = new Uint8Array(4);
	const zeroLimitInfo = makeInfoPacket([[STREAM_LIMIT, zeroLimitBuf]]);
	const plainInfo = makeInfoPacket([]);

	assert.equal(namesStreamCredit(creditInfo), true);
	assert.equal(namesStreamCredit(plainInfo), false);
	assert.equal(
		namesStreamCredit(new Uint8Array([0x05, 1, 0, 0, 0, 2, 0])),
		false,
	);
	assert.equal(namesStreamCredit(new Uint8Array([0x05])), false);

	assert.equal(serverStreamLimit(limitInfo), 64);
	assert.equal(serverStreamLimit(zeroLimitInfo), null);
	assert.equal(serverStreamLimit(plainInfo), null);

	// StreamCreditWatch lifecycle
	const w1 = new StreamCreditWatch();
	w1.fromServer(creditInfo);
	w1.fromClient(creditInfo);
	assert.equal(w1.on, true);
	assert.equal(relayCredit.on, true);

	const w2 = new StreamCreditWatch();
	w2.fromServer(new Uint8Array([0x03, 0, 0, 0, 0])); // v1 CONTINUE
	assert.equal(w2.on, false);
	assert.equal(relayCredit.on, false);
	w2.end();
	assert.equal(relayCredit.on, true);
	w1.end();
	assert.equal(relayCredit.on, false);

	// watchCredit pull cancel after await
	let cancelled = false;
	const read = new ReadableStream({
		pull(controller) {
			return new Promise((resolve) => {
				setTimeout(() => {
					if (!cancelled) {
						controller.enqueue(creditInfo.buffer.slice(0));
						controller.close();
					}
					resolve();
				}, 10);
			});
		},
		cancel() {
			cancelled = true;
		},
	});
	const write = new WritableStream({});
	const watched = watchCredit(read, write);
	const r = watched.read.getReader();
	const pending = r.read();
	await r.cancel('stop');
	await pending;
	await new Promise((res) => setTimeout(res, 25));
	assert.equal(cancelled, true);
	assert.equal(relayCredit.on, false);
});

test('Http3Transport helpers compute blackholeDelay, format h3RequestHeaders, and delegate non-https', async () => {
	const {
		default: Http3Transport,
		blackholeDelay,
		h3RequestHeaders,
	} = await loadModule('src/transport/http3/Http3Transport.ts');

	assert.ok(blackholeDelay(0) > 0);
	assert.ok(blackholeDelay(500) > blackholeDelay(10));

	const postHeaders = h3RequestHeaders(
		'POST',
		[
			['$stomp$network', 'part-x'],
			['X-Custom', 'val'],
		],
		'application/json',
		new Uint8Array([1, 2, 3]),
	);
	const names = postHeaders.map(([n]) => n);
	assert.equal(names.includes('$stomp$network'), false);
	assert.ok(names.includes('x-custom'));
	assert.ok(names.includes('user-agent'));
	assert.ok(names.includes('content-type'));
	assert.deepEqual(
		postHeaders.find(([n]) => n === 'content-length'),
		['content-length', '3'],
	);

	// Bodyless POST gets content-length: 0, PATCH does not
	const emptyPost = h3RequestHeaders('POST', [], null, null);
	assert.deepEqual(
		emptyPost.find(([n]) => n === 'content-length'),
		['content-length', '0'],
	);
	const emptyPatch = h3RequestHeaders('PATCH', [], null, null);
	assert.equal(
		emptyPatch.find(([n]) => n === 'content-length'),
		undefined,
	);

	// Non-https request delegates directly to base transport
	let baseCalls = 0;
	const base = {
		ready: true,
		init: async () => {},
		async request() {
			baseCalls++;
			return { status: 200, statusText: 'OK', headers: [], body: null };
		},
		connect() {
			throw new Error('unused');
		},
	};
	const h3 = new Http3Transport(base, {});
	const info = h3.info();
	assert.equal(info.udpCarried, false);
	await h3.request(
		new URL('http://plain.example/'),
		'GET',
		null,
		[],
		undefined,
	);
	assert.equal(baseCalls, 1);
});
