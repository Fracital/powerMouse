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

test('RevivingTransport revives on wisp disconnect and honors abort', async () => {
	const {
		default: RevivingTransport,
		wispGone,
		connectionLost,
	} = await loadModule('src/transport/RevivingTransport.ts');

	assert.equal(wispGone(new Error('WsImplSocketClosed')), true);
	assert.equal(wispGone(new Error('normal HTTP error')), false);
	connectionLost(undefined);

	let made = 0;
	const okRes = {
		status: 200,
		statusText: 'OK',
		headers: [],
		body: new Uint8Array([42]),
	};
	const transport = new RevivingTransport(() => {
		const id = ++made;
		return {
			ready: true,
			init: async () => {},
			close: () => {},
			async request() {
				if (id === 1) throw new Error('WsImplSocketClosed');
				return okRes;
			},
			connect() {
				throw new Error('unused');
			},
		};
	});

	const res = await transport.request(
		new URL('https://example.com/'),
		'GET',
		null,
		[],
		undefined,
	);
	assert.equal(res, okRes);
	assert.ok(made >= 2);

	// Aborted signal during disconnect should reject without reviving
	const ac = new AbortController();
	let made2 = 0;
	const transport2 = new RevivingTransport(() => {
		made2++;
		return {
			ready: true,
			init: async () => {},
			close: () => {},
			async request() {
				ac.abort(new Error('cancelled'));
				throw new Error('WsImplSocketClosed');
			},
			connect() {
				throw new Error('unused');
			},
		};
	});
	await assert.rejects(() =>
		transport2.request(
			new URL('https://example.com/'),
			'GET',
			null,
			[],
			ac.signal,
		),
	);
	assert.equal(made2, 1);
});

test('boundedBody wraps http/1.1 unknown-length bodies, handles cancel, and propagates errors', async () => {
	const { boundedBody } = await loadModule('src/transport/boundedBody.ts');

	const makeResponse = (body) => ({
		status: 200,
		statusText: 'OK',
		headers: [],
		body,
		httpVersion: 'http/1.1',
	});

	const src = new ReadableStream({
		start(c) {
			c.enqueue(new Uint8Array([1, 2]));
			c.enqueue(new Uint8Array([3, 4]));
			c.close();
		},
	});
	const wrapped = boundedBody(makeResponse(src), src);
	assert.notEqual(wrapped, src);
	const reader = wrapped.getReader();
	const got = [];
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		got.push(...value);
	}
	assert.deepEqual(got, [1, 2, 3, 4]);

	// Cancel while waiting on pull
	let cancelled = false;
	const slow = new ReadableStream({
		cancel() {
			cancelled = true;
		},
	});
	const r2 = boundedBody(makeResponse(slow), slow).getReader();
	const pending = r2.read();
	await r2.cancel('stop');
	await pending;
	assert.equal(cancelled, true);

	// Propagate upstream error
	const boom = new Error('upstream boom');
	const failing = new ReadableStream({
		start(c) {
			c.error(boom);
		},
	});
	const r3 = boundedBody(makeResponse(failing), failing).getReader();
	await assert.rejects(() => r3.read(), /upstream boom/);
});

test('resumableBody passes through h2/h3 and small responses safely', async () => {
	const { resumableBody } = await loadModule('src/transport/resumableBody.ts');

	const src = new ReadableStream({
		start(c) {
			c.enqueue(new Uint8Array([10, 20]));
			c.enqueue(new Uint8Array([30]));
			c.close();
		},
	});
	const fakeTransport = {
		ready: true,
		init: async () => {},
		request: async () => {
			throw new Error('should not resume');
		},
		connect() {
			throw new Error('unused');
		},
	};
	const out = resumableBody(
		fakeTransport,
		new URL('https://example.com/file'),
		'GET',
		[],
		{
			status: 200,
			statusText: 'OK',
			headers: [],
			body: src,
			httpVersion: 'http/1.1',
		},
	);
	assert.equal(out, src);
	const reader = out.getReader();
	const got = [];
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		got.push(...value);
	}
	assert.deepEqual(got, [10, 20, 30]);
});
