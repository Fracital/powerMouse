import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleCombined() {
	const entry = `
		export { boundedBody, HOLD_MAX } from './src/transport/boundedBody.ts';
		export { relayCredit } from './src/transport/streamCredit.ts';
	`;
	const result = await esbuild.build({
		stdin: { contents: entry, resolveDir: repoRoot, loader: 'ts' },
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`;
	return import(dataUrl);
}

async function readAll(stream) {
	const reader = stream.getReader();
	const out = [];
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		out.push(value);
	}
	return out;
}

test('boundedBody bypasses wrapped, credited, h2/h3, unknown-proto, and short bodies', async () => {
	const mod = await bundleCombined();
	const origOn = mod.relayCredit.on;
	try {
		const body = new ReadableStream();
		const other = new ReadableStream();

		// body !== response.body
		assert.equal(
			mod.boundedBody({ body, headers: [], httpVersion: '1.1' }, other),
			other,
		);

		// relayCredit.on = true
		mod.relayCredit.on = true;
		assert.equal(
			mod.boundedBody({ body, headers: [], httpVersion: '1.1' }, body),
			body,
		);
		mod.relayCredit.on = false;

		// h2, h3, and missing httpVersion
		for (const httpVersion of ['2', '3', undefined]) {
			assert.equal(
				mod.boundedBody({ body, headers: [], httpVersion }, body),
				body,
			);
		}

		// content-length <= HOLD_MAX
		assert.equal(
			mod.boundedBody(
				{
					body,
					headers: [['Content-Length', String(mod.HOLD_MAX)]],
					httpVersion: '1.1',
				},
				body,
			),
			body,
		);
	} finally {
		mod.relayCredit.on = origOn;
	}
});

test('boundedBody relays HTTP/1.1 chunks, propagates errors, cancels upstream, and resets at HOLD_MAX', async () => {
	const mod = await bundleCombined();
	mod.relayCredit.on = false;

	// Normal chunked HTTP/1.1 body.
	const stream1 = new ReadableStream({
		start(c) {
			c.enqueue(new Uint8Array([1, 2]));
			c.enqueue(new Uint8Array([3, 4, 5]));
			c.close();
		},
	});
	const wrapped1 = mod.boundedBody(
		{ body: stream1, headers: [], httpVersion: '1.1' },
		stream1,
	);
	assert.notEqual(wrapped1, stream1);
	const chunks = await readAll(wrapped1);
	assert.deepEqual(
		chunks.map((c) => Array.from(c)),
		[
			[1, 2],
			[3, 4, 5],
		],
	);

	// Source error propagates.
	const stream2 = new ReadableStream({
		start(c) {
			c.enqueue(new Uint8Array([9]));
			c.error(new Error('upstream failed'));
		},
	});
	const wrapped2 = mod.boundedBody(
		{
			body: stream2,
			headers: [['content-length', String(mod.HOLD_MAX + 1)]],
			httpVersion: '1.1',
		},
		stream2,
	);
	await assert.rejects(() => readAll(wrapped2), /upstream failed/);

	// Cancel forwards to upstream reader.
	let cancelledReason;
	const stream3 = new ReadableStream({
		cancel(reason) {
			cancelledReason = reason;
		},
	});
	const wrapped3 = mod.boundedBody(
		{ body: stream3, headers: [], httpVersion: '1.1' },
		stream3,
	);
	await wrapped3.getReader().cancel('user stop');
	assert.equal(cancelledReason, 'user stop');

	// Exceeding HOLD_MAX cancels upstream and fails reader with TypeError.
	let resetReason;
	const stream4 = new ReadableStream({
		start(c) {
			c.enqueue(new Uint8Array(mod.HOLD_MAX));
		},
		cancel(reason) {
			resetReason = reason;
		},
	});
	const wrapped4 = mod.boundedBody(
		{ body: stream4, headers: [], httpVersion: '1.1' },
		stream4,
	);
	await new Promise((r) => setImmediate(r));
	assert.equal(resetReason, 'the reader fell behind');
	await assert.rejects(
		() => readAll(wrapped4),
		(err) =>
			err instanceof TypeError && /fell too far behind/.test(err.message),
	);
});
