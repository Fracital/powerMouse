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

async function gzipBytes(text) {
	const cs = new CompressionStream('gzip');
	const writer = cs.writable.getWriter();
	await writer.write(new TextEncoder().encode(text));
	await writer.close();
	const reader = cs.readable.getReader();
	const chunks = [];
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
	}
	const out = new Uint8Array(chunks.reduce((s, c) => s + c.byteLength, 0));
	let off = 0;
	for (const c of chunks) {
		out.set(c, off);
		off += c.byteLength;
	}
	return out;
}

async function readAll(stream) {
	const reader = stream.getReader();
	const chunks = [];
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
	}
	const out = new Uint8Array(chunks.reduce((s, c) => s + c.byteLength, 0));
	let off = 0;
	for (const c of chunks) {
		out.set(c, off);
		off += c.byteLength;
	}
	return out;
}

test('serveTransport fits headers, decodes gzip Content-Range bodies, handles 1-byte body, and propagates cancel', async () => {
	const {
		default: serveTransport,
		fitHeaders,
		cookieText,
	} = await loadModule('src/transport/serveTransport.ts');
	const { RpcHelper } = await loadModule('src/transport/rpc.ts');
	const { TRANSPORT_RPC } = await loadModule('src/transport/messages.ts');
	const { receiveBody } = await loadModule('src/transport/bodyPort.ts');

	// cookieText: ASCII unchanged, UTF-8 byte string decoded
	assert.equal(cookieText('a=1'), 'a=1');
	assert.equal(cookieText('a=\xc3\xa9'), 'a=\u00e9');

	// fitHeaders with and without fieldSupport
	const raw = [
		['$stomp$queue', '1 credentialed id 10'],
		['$stomp$network', 'part-1'],
		['Accept-Encoding', 'gzip'],
		['Priority', 'u=1, i'],
		['Cookie', 'x=\xc3\xa9'],
		['X-Keep', 'ok'],
	];
	assert.deepEqual(fitHeaders({ fieldSupport: {} }, raw), [
		['Cookie', 'x=\u00e9'],
		['X-Keep', 'ok'],
	]);
	assert.deepEqual(
		fitHeaders(
			{
				fieldSupport: {
					partition: '$stomp$network',
					acceptEncoding: 'gzip, br',
					priority: true,
				},
			},
			raw,
		),
		[
			['$stomp$network', 'part-1'],
			['Accept-Encoding', 'gzip, br'],
			['Priority', 'u=1, i'],
			['Cookie', 'x=\u00e9'],
			['X-Keep', 'ok'],
		],
	);

	// Serve transport over MessageChannel to test decodeIfUndecodedGzip paths
	const gz = await gzipBytes('hello gzip range');
	let cancelled = false;
	const fakeTransport = {
		ready: true,
		fieldSupport: { httpVersion: true },
		async init() {},
		async request(url) {
			if (url.pathname === '/gz') {
				return {
					status: 200,
					statusText: 'OK',
					headers: [
						['content-encoding', 'gzip'],
						['content-range', 'bytes 0-10/11'],
					],
					httpVersion: '1.1',
					body: new ReadableStream({
						start(c) {
							// split right across the 2-byte gzip header magic
							c.enqueue(gz.subarray(0, 1));
							c.enqueue(gz.subarray(1));
							c.close();
						},
					}),
				};
			}
			if (url.pathname === '/one-byte') {
				return {
					status: 200,
					statusText: 'OK',
					headers: [
						['content-encoding', 'gzip'],
						['content-range', 'bytes 0-0/1'],
					],
					httpVersion: '1.1',
					body: new ReadableStream({
						start(c) {
							c.enqueue(new Uint8Array([0x1f]));
							c.close();
						},
					}),
				};
			}
			if (url.pathname === '/slow') {
				return {
					status: 200,
					statusText: 'OK',
					headers: [
						['content-encoding', 'gzip'],
						['content-range', 'bytes 0-10/11'],
					],
					httpVersion: '1.1',
					body: new ReadableStream({
						cancel() {
							cancelled = true;
						},
					}),
				};
			}
			return {
				status: 200,
				statusText: 'OK',
				headers: [
					['content-encoding', 'gzip'],
					['content-range', 'bytes 0-4/5'],
				],
				httpVersion: '1.1',
				body: new ReadableStream({
					start(c) {
						c.enqueue(new TextEncoder().encode('plain'));
						c.close();
					},
				}),
			};
		},
		connect() {
			throw new Error('unused');
		},
	};

	const ch = new MessageChannel();
	serveTransport(ch.port1, () => fakeTransport);
	const rpc = new RpcHelper(
		{
			ready: async () => {},
			waiting: async () => {},
			transportLog: async () => {},
		},
		TRANSPORT_RPC,
		(msg, transfer) => ch.port2.postMessage(msg, transfer),
	);
	ch.port2.onmessage = (e) => rpc.receive(e.data);

	const gzRes = await rpc.call('request', {
		remote: 'https://example.com/gz',
		method: 'GET',
		body: null,
		headers: [],
	});
	assert.equal(
		new TextDecoder().decode(await readAll(receiveBody(gzRes.body))),
		'hello gzip range',
	);

	const plainRes = await rpc.call('request', {
		remote: 'https://example.com/plain',
		method: 'GET',
		body: null,
		headers: [],
	});
	assert.equal(
		new TextDecoder().decode(await readAll(receiveBody(plainRes.body))),
		'plain',
	);

	// 1-byte response with gzip+content-range must not throw TypeError
	const oneRes = await rpc.call('request', {
		remote: 'https://example.com/one-byte',
		method: 'GET',
		body: null,
		headers: [],
	});
	assert.deepEqual(Array.from(await readAll(receiveBody(oneRes.body))), [0x1f]);

	// Cancel propagates to upstream stream
	const slowRes = await rpc.call('request', {
		remote: 'https://example.com/slow',
		method: 'GET',
		body: null,
		headers: [],
	});
	await receiveBody(slowRes.body).cancel('stop');
	await new Promise((r) => setTimeout(r, 25));
	assert.equal(cancelled, true);

	ch.port1.close();
	ch.port2.close();
});

test('localNetwork validates loopback hosts, parses hosts files, merges precedence, and dispatches LoopbackRouter', async () => {
	const { isLoopbackHost, parseHostsFile, UnifiedHostsTable, LoopbackRouter } =
		await loadModule('src/transport/localNetwork.ts');

	assert.equal(isLoopbackHost('localhost'), true);
	assert.equal(isLoopbackHost('app.localhost.'), true);
	assert.equal(isLoopbackHost('127.0.0.1'), true);
	assert.equal(isLoopbackHost('127.99.1.2'), true);
	assert.equal(isLoopbackHost('[::1]'), true);
	assert.equal(isLoopbackHost('::ffff:127.0.0.1'), true);
	assert.equal(isLoopbackHost('128.0.0.1'), false);
	assert.equal(isLoopbackHost('example.com'), false);

	const parsed = parseHostsFile(
		'# comment\n127.0.0.1 Local.TEST  alias.test # inline\n::1 v6.test\n',
	);
	assert.deepEqual(parsed, [
		{ host: 'local.test', ip: '127.0.0.1' },
		{ host: 'alias.test', ip: '127.0.0.1' },
		{ host: 'v6.test', ip: '::1' },
	]);

	const table = new UnifiedHostsTable();
	assert.equal(table.version, 0);
	table.set('app.test', '10.0.0.1', 'os');
	table.set('app.test', '10.0.0.2', 'holywisp');
	assert.equal(table.resolve('app.test'), '10.0.0.2');
	table.set('app.test', '10.0.0.3', 'vibeos');
	assert.equal(table.resolve('app.test'), '10.0.0.3');
	table.set('__proto__', '127.0.0.1', 'vibeos');
	const rec = table.toRecord();
	assert.equal(Object.getPrototypeOf(rec), null);
	assert.equal(rec.__proto__, '127.0.0.1');
	assert.ok(table.version >= 4);

	const router = new LoopbackRouter();
	assert.throws(
		() => router.bind({ proto: 'http', ip: '127.0.0.1', port: 0 }),
		RangeError,
	);
	assert.throws(
		() => router.bind({ proto: 'http', ip: '127.0.0.1', port: 70000 }),
		RangeError,
	);
	const b1 = router.bind({
		proto: 'http',
		ip: '127.0.0.1',
		port: 8080,
		httpHandler: (req) => new Response(`host=${req.headers.Host}`),
	});
	assert.throws(
		() => router.bind({ proto: 'http', ip: '127.0.0.1', port: 8080 }),
		(err) => err.code === 'EADDRINUSE',
	);

	// Non-loopback rejected
	assert.equal(
		await router.dispatchHttp({
			url: 'http://example.com:8080/',
			method: 'GET',
			headers: {},
		}),
		null,
	);
	// Loopback dispatches and preserves Host header
	const res = await router.dispatchHttp({
		url: 'http://127.0.0.1:8080/hi',
		method: 'GET',
		headers: {},
	});
	assert.equal(await res.text(), 'host=127.0.0.1:8080');
	assert.equal(router.unlisten(b1.id), true);
	assert.equal(router.listListeners().length, 0);

	// reuseAddr allows two binds; exclusiveAddrUse blocks
	const r1 = router.bind({
		proto: 'tcp',
		ip: '127.0.0.1',
		port: 9000,
		reuseAddr: true,
	});
	const r2 = router.bind({
		proto: 'tcp',
		ip: '127.0.0.1',
		port: 9000,
		reuseAddr: true,
	});
	assert.throws(
		() =>
			router.bind({
				proto: 'tcp',
				ip: '127.0.0.1',
				port: 9000,
				exclusiveAddrUse: true,
			}),
		(err) => err.code === 'EADDRINUSE',
	);
	router.unlisten(r1.id);
	router.unlisten(r2.id);
});

test('history clamps tellAcross bounds, reads clientView, and guards stopWindow/tellHardReload', async () => {
	const {
		tellAcross,
		clientView,
		stopWindow,
		tellHardReloads,
		tellHardReload,
		noteActivation,
	} = await loadModule('src/controller/history.ts');

	const fakeWin = {
		$client: {
			historyAcross: 5,
			url: { url: new URL('https://example.com/page') },
			historyActivation: {
				start: true,
				activated: () => false,
				token: 'tok-1',
			},
		},
	};

	tellAcross(fakeWin, '$client', Number.NaN);
	assert.equal(fakeWin.$client.historyAcross, 0);
	tellAcross(fakeWin, '$client', Number.POSITIVE_INFINITY);
	assert.equal(fakeWin.$client.historyAcross, 0);
	tellAcross(fakeWin, '$client', -3);
	assert.equal(fakeWin.$client.historyAcross, 0);
	tellAcross(fakeWin, '$client', 4.9);
	assert.equal(fakeWin.$client.historyAcross, 4);

	assert.deepEqual(clientView(fakeWin, '$client'), {
		origin: 'https://example.com',
		activatedAtStart: true,
		activated: false,
		token: 'tok-1',
	});
	assert.equal(clientView({}, '$client'), null);
	assert.equal(stopWindow(null), false);

	let toldUrl = null;
	tellHardReloads(async (url) => {
		toldUrl = url;
	});
	await tellHardReload('https://example.com/reload');
	assert.equal(toldUrl, 'https://example.com/reload');

	// Safe no-op without Navigation API
	noteActivation(null, 'tok-1');
});
