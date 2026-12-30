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

test('ShardedTransport shards options, routes requests, handles pull cancel after await, and closes sockets', async () => {
	const { shardCount, shardedTransport } = await loadModule(
		'src/transport/ShardedTransport.ts',
	);

	assert.deepEqual(shardCount(1), { max: 1, start: 1 });
	assert.deepEqual(shardCount(99), { max: 16, start: 1 });
	assert.deepEqual(shardCount(0), { max: 1, start: 1 });
	assert.deepEqual(shardCount({ max: 4, start: 10 }), { max: 4, start: 4 });
	assert.deepEqual(shardCount({ max: 3, start: 2 }), { max: 3, start: 2 });
	const auto = shardCount(undefined);
	assert.ok(auto.max >= 1 && auto.max <= 16);
	assert.equal(auto.start, 1);

	const seen = [];
	let upstreamCancelled = false;
	let socketClosed = false;

	class LocalTransport {
		ready = false;
		fieldSupport = { httpVersion: true };
		constructor(opts) {
			this.opts = opts;
		}
		async init() {
			this.ready = true;
		}
		async request(url, method, body, headers) {
			seen.push({ url: url.href, method, headers });
			if (url.pathname === '/bytes') {
				return {
					status: 200,
					statusText: 'OK',
					headers: [],
					body: new Uint8Array([7, 8]),
					httpVersion: '1.1',
				};
			}
			if (url.pathname === '/slow') {
				let resolveRead;
				const stream = new ReadableStream({
					pull(controller) {
						return new Promise((resolve) => {
							resolveRead = () => {
								if (!upstreamCancelled) {
									controller.enqueue(new Uint8Array([1, 2]));
									controller.close();
								}
								resolve();
							};
							// Resolve asynchronously after caller has cancelled
							setTimeout(resolveRead, 10);
						});
					},
					cancel() {
						upstreamCancelled = true;
					},
				});
				return {
					status: 200,
					statusText: 'OK',
					headers: [],
					body: stream,
					httpVersion: '1.1',
				};
			}
			const stream = new ReadableStream({
				start(controller) {
					controller.enqueue(new Uint8Array([10, 20]));
					controller.enqueue(new Uint8Array([30]));
					controller.close();
				},
			});
			return {
				status: 200,
				statusText: 'OK',
				headers: [],
				body: stream,
				httpVersion: '2',
			};
		}
		connect(_url, _protocols, _headers, onopen, _onmessage, onclose) {
			onopen('chat', '');
			return [
				() => undefined,
				(code, reason) => {
					socketClosed = true;
					onclose(code, reason);
				},
			];
		}
	}

	const Sharded = shardedTransport(LocalTransport, {
		module: 'unused',
		count: 2,
		start: 1,
		script: 'unused.js',
	});
	const transport = new Sharded({ wisp: 'wss://relay.example/wisp/' });
	await transport.init();
	assert.equal(transport.ready, true);

	// Normal streamed response
	const res = await transport.request(
		new URL('https://example.com/stream'),
		'GET',
		null,
		[],
		undefined,
	);
	const got = [];
	const r1 = res.body.getReader();
	for (;;) {
		const { done, value } = await r1.read();
		if (done) break;
		got.push(...value);
	}
	assert.deepEqual(got, [10, 20, 30]);

	// Non-stream body passthrough
	const bytesRes = await transport.request(
		new URL('https://example.com/bytes'),
		'GET',
		null,
		[],
		undefined,
	);
	assert.deepEqual(bytesRes.body, new Uint8Array([7, 8]));

	// Cancel while pull() is awaiting upstream
	const slowRes = await transport.request(
		new URL('https://example.com/slow'),
		'GET',
		null,
		[],
		undefined,
	);
	const r2 = slowRes.body.getReader();
	const pending = r2.read();
	await r2.cancel('stop');
	await pending;
	await new Promise((r) => setTimeout(r, 25));
	assert.equal(upstreamCancelled, true);

	// WebSocket connect and close releases cleanly
	const closedEvents = [];
	const [, closeWs] = transport.connect(
		new URL('wss://example.com/ws'),
		[],
		[],
		() => {},
		() => {},
		(code, reason) => closedEvents.push([code, reason]),
		() => {},
	);
	await new Promise((r) => setTimeout(r, 10));
	closeWs(1000, 'bye');
	assert.equal(socketClosed, true);
	assert.deepEqual(closedEvents, [[1000, 'bye']]);
	assert.equal(seen.length, 3);
});

test('transparentHttp formats TLV/REQ_HEAD headers, matches domains, tracks ad sessions, and aborts already-aborted signals', async () => {
	const {
		default: TransparentHttpTransport,
		compileDomainMatcher,
		AdSessionTracker,
		encodeTlvFrame,
		encodeReqHead,
		parseRespHead,
		parseErrorFrame,
		TlvDecoder,
	} = await loadModule('src/transport/transparentHttp.ts');

	// Domain matcher
	const match = compileDomainMatcher([
		'Ads.Example.COM.',
		'*.track.example',
		'.sub.example',
	]);
	assert.equal(match('ads.example.com'), true);
	assert.equal(match('a.track.example'), true);
	assert.equal(match('track.example'), false);
	assert.equal(match('x.sub.example'), true);
	assert.equal(match('sub.example'), false);
	assert.equal(match('other.example'), false);

	// Ad session tracker
	const tracker = new AdSessionTracker('https://ad.example/click');
	assert.equal(tracker.active, true);
	assert.equal(tracker.matchesUrl('https://sub.ad.example/landing'), true);
	tracker.recordRedirect('https://landing.shop/item');
	assert.equal(tracker.checkUserNavigation('https://landing.shop/cart'), true);
	assert.equal(tracker.checkUserNavigation('https://unrelated.org/'), false);
	assert.equal(tracker.active, false);

	// Header formatting: forbidden chars (\0, \r, \n) and empty names are stripped
	assert.throws(
		() => encodeReqHead('', '/', [], 0),
		/method length out of range/,
	);
	const reqFrame = encodeReqHead(
		'GET',
		'/hello?a=1',
		[
			['X-Ok', 'yes'],
			['', 'empty-name'],
			['Bad\r\nName', 'v'],
			['X-Bad-Val', 'line1\nline2'],
			['X-Nul', 'a\0b'],
		],
		3,
	);
	assert.equal(reqFrame[0], 0x01); // TLV_REQ_HEAD
	const reqText = new TextDecoder().decode(reqFrame);
	assert.ok(reqText.includes('X-Ok'));
	assert.ok(reqText.includes('yes'));
	assert.ok(!reqText.includes('empty-name'));
	assert.ok(!reqText.includes('Bad'));
	assert.ok(!reqText.includes('X-Bad-Val'));
	assert.ok(!reqText.includes('X-Nul'));

	// TLV decoder handles split and coalesced frames
	const f1 = encodeTlvFrame(0x12, new Uint8Array([1, 2, 3]));
	const f2 = encodeTlvFrame(0x13);
	const combined = new Uint8Array(f1.length + f2.length);
	combined.set(f1, 0);
	combined.set(f2, f1.length);
	const dec = new TlvDecoder();
	assert.deepEqual(dec.push(combined.subarray(0, 4)), []);
	const decoded = dec.push(combined.subarray(4));
	assert.equal(decoded.length, 2);
	assert.equal(decoded[0].type, 0x12);
	assert.deepEqual(Array.from(decoded[0].payload), [1, 2, 3]);
	assert.equal(decoded[1].type, 0x13);
	assert.equal(decoded[1].payload.byteLength, 0);

	// parseRespHead and parseErrorFrame
	assert.throws(() => parseRespHead(new Uint8Array([1, 2])), /truncated/);
	const protoBytes = new TextEncoder().encode('h2');
	const hName = new TextEncoder().encode('content-type');
	const hVal = new TextEncoder().encode('text/plain');
	const respBuf = new Uint8Array(
		1 + 2 + 1 + protoBytes.length + 2 + 2 + hName.length + 2 + hVal.length,
	);
	const view = new DataView(respBuf.buffer);
	let off = 0;
	respBuf[off++] = 1;
	view.setUint16(off, 200, true);
	off += 2;
	respBuf[off++] = protoBytes.length;
	respBuf.set(protoBytes, off);
	off += protoBytes.length;
	view.setUint16(off, 1, true);
	off += 2;
	view.setUint16(off, hName.length, true);
	off += 2;
	respBuf.set(hName, off);
	off += hName.length;
	view.setUint16(off, hVal.length, true);
	off += 2;
	respBuf.set(hVal, off);
	const parsed = parseRespHead(respBuf);
	assert.equal(parsed.status, 200);
	assert.equal(parsed.proto, 'h2');
	assert.deepEqual(parsed.headers, [['content-type', 'text/plain']]);
	assert.deepEqual(parseErrorFrame(new Uint8Array([1])), {
		status: 502,
		message: 'protocol error',
	});

	// Already-aborted signal rejects immediately without calling base.request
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
	const transport = new TransparentHttpTransport(base, {
		wisp: 'wss://relay.example/wisp/',
		domains: ['ads.example'],
	});

	// Non-matching domain goes to base
	await transport.request(
		new URL('https://normal.example/'),
		'GET',
		null,
		[],
		undefined,
	);
	assert.equal(baseCalls, 1);

	// Matching domain with already-aborted signal throws abort reason directly
	const ac = new AbortController();
	ac.abort(new Error('already aborted'));
	await assert.rejects(
		() =>
			transport.request(
				new URL('https://ads.example/'),
				'GET',
				null,
				[],
				ac.signal,
			),
		/already aborted/,
	);
	assert.equal(baseCalls, 1);
	transport.close();
});

test('socketPool enforces PER_GROUP bounds, urgency priority, cancel/raise, H2 pump, and WebSocketGate limits', async () => {
	const {
		SocketPool,
		QueuedCancel,
		WebSocketGate,
		PER_GROUP,
		endpointOf,
		fieldsOf,
		untilDone,
	} = await loadModule('src/transport/socketPool.ts');

	const url = new URL('https://pool.example/resource');
	const parsedFields = fieldsOf(url, [
		['$stomp$queue', '3 anonymous req-1 1000 image'],
		['$stomp$network', 'part-a'],
	]);
	assert.equal(parsedFields.origin, 'https://pool.example');
	assert.equal(parsedFields.urgency, 3);
	assert.equal(parsedFields.credentials, 'anonymous');
	assert.equal(parsedFields.id, 'req-1');
	assert.equal(parsedFields.asked, 1000);
	assert.equal(parsedFields.image, true);
	assert.equal(parsedFields.partition, 'part-a');

	// PER_GROUP bound and priority ordering
	const pool = new SocketPool();
	const held = [];
	for (let i = 0; i < PER_GROUP; i++) {
		held.push(await pool.hold(fieldsOf(url, [['$stomp$queue', `2 c h-${i}`]])));
	}

	const started = [];
	const low = pool
		.hold(fieldsOf(url, [['$stomp$queue', '5 c low 100']]))
		.then((h) => {
			started.push('low');
			return h;
		});
	const high = pool
		.hold(fieldsOf(url, [['$stomp$queue', '1 c high 200']]))
		.then((h) => {
			started.push('high');
			return h;
		});
	const raised = pool
		.hold(fieldsOf(url, [['$stomp$queue', '6 c raised 300']]))
		.then((h) => {
			started.push('raised');
			return h;
		});
	const cancelled = pool.hold(fieldsOf(url, [['$stomp$queue', '1 c drop 50']]));

	// Raise 'raised' to urgency 0 so it goes before 'high'
	pool.raise('raised', 0);
	// Cancel 'drop' while waiting
	pool.cancel('drop');
	await assert.rejects(() => cancelled, QueuedCancel);

	// Release 2 slots -> 'raised' then 'high' start
	held.shift().release();
	held.shift().release();
	const gotRaised = await raised;
	const gotHigh = await high;
	assert.deepEqual(started, ['raised', 'high']);

	// Learning HTTP/2 pumps 'low' immediately without waiting for remaining slots
	gotRaised.learn('2');
	const gotLow = await low;
	assert.deepEqual(started, ['raised', 'high', 'low']);
	assert.equal(gotLow.counted, false);

	gotHigh.release();
	gotLow.release();
	for (const h of held) h.release();

	// untilDone fires once on cancel
	let doneCount = 0;
	const slow = new ReadableStream({});
	const watched = untilDone(slow, () => {
		doneCount++;
	});
	const reader = watched.getReader();
	const p = reader.read();
	await reader.cancel('stop');
	await p;
	assert.equal(doneCount, 1);

	// WebSocketGate limit & endpoint handshake serialization
	assert.equal(endpointOf(new URL('wss://ws.example/chat')), 'ws.example:443');
	assert.equal(endpointOf(new URL('ws://ws.example/chat')), 'ws.example:80');

	const gate = new WebSocketGate(2);
	const wsUrl = new URL('wss://ws.example/s');
	const first = await gate.admit(wsUrl);
	assert.ok(first);

	let secondAdmitted = false;
	const secondPromise = gate.admit(wsUrl).then((pass) => {
		secondAdmitted = true;
		return pass;
	});
	await Promise.resolve();
	assert.equal(secondAdmitted, false);

	// At limit (2 open/opening), third fails immediately with null
	assert.equal(await gate.admit(new URL('wss://other.example/s')), null);

	// Calling connected() lets second handshake proceed
	first.connected();
	const second = await secondPromise;
	assert.ok(second);
	assert.equal(secondAdmitted, true);

	// Closing frees slot (idempotent)
	first.closed();
	first.closed();
	const third = await gate.admit(new URL('wss://other.example/s'));
	assert.ok(third);
	second.connected();
	second.closed();
	third.connected();
	third.closed();
});
