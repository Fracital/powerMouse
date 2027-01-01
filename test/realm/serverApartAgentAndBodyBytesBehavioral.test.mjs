import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadBundle(entrySource) {
	const result = await esbuild.build({
		stdin: {
			contents: entrySource,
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

test('apartAgent: validates token and origin, serves DIP page once, escapes script attr, tracks clients', async () => {
	const origLocation = globalThis.location;
	globalThis.location = { origin: 'https://proxy.example' };
	try {
		const mod = await loadBundle(`export * from './src/server/apartAgent.ts';`);
		assert.equal(mod.anyApartClient(), false);

		// bad token or cross-origin script URL is rejected
		mod.allowApartAgent('short', 'https://proxy.example/a.js');
		assert.equal(mod.apartAgentResponse('short'), null);

		const tok = 'apart_token_01234567';
		mod.allowApartAgent(tok, 'https://evil.example/a.js');
		assert.equal(mod.apartAgentResponse(tok), null);

		// valid registration serves once with DIP header and escaped attribute
		mod.allowApartAgent(tok, 'https://proxy.example/a.js?x=1&y="2"');
		const res = mod.apartAgentResponse(tok);
		assert.ok(res !== null);
		assert.equal(
			res.headers.get('document-isolation-policy'),
			'isolate-and-credentialless',
		);
		assert.equal(res.headers.get('cache-control'), 'no-store');
		const html = await res.text();
		assert.match(
			html,
			/src="https:\/\/proxy\.example\/a\.js\?x=1&#38;y=&#34;2&#34;"/,
		);
		// second use returns null
		assert.equal(mod.apartAgentResponse(tok), null);

		mod.rememberApartClient('client-a');
		assert.equal(mod.anyApartClient(), true);
		assert.equal(mod.apartClient('client-a'), true);
		assert.equal(mod.apartClient('client-b'), false);
		assert.equal(mod.apartClient(undefined), false);
	} finally {
		if (origLocation === undefined) delete globalThis.location;
		else globalThis.location = origLocation;
	}
});

test('BodyBytes: empty, single-chunk, multi-chunk read, and handOver', async () => {
	const { BodyBytes } = await loadBundle(
		`export * from './src/server/bodyBytes.ts';`,
	);

	// empty body
	const empty = await BodyBytes.read(new Response(null));
	assert.equal(empty.size, 0);
	assert.equal(empty.bytes.byteLength, 0);
	assert.equal(empty.handOver().byteLength, 0);

	// single chunk
	const single = new BodyBytes([new Uint8Array([1, 2, 3])]);
	assert.equal(single.size, 3);
	assert.deepEqual([...single.bytes], [1, 2, 3]);
	const copied = single.handOver();
	assert.deepEqual([...new Uint8Array(copied)], [1, 2, 3]);

	// multi-chunk Response stream
	const stream = new ReadableStream({
		start(c) {
			c.enqueue(new Uint8Array([10, 20]));
			c.enqueue(new Uint8Array([]));
			c.enqueue(new Uint8Array([30, 40, 50]));
			c.close();
		},
	});
	const multi = await BodyBytes.read(new Response(stream));
	assert.equal(multi.size, 5);
	assert.deepEqual([...multi.bytes], [10, 20, 30, 40, 50]);
	assert.deepEqual([...new Uint8Array(multi.handOver())], [10, 20, 30, 40, 50]);

	// non-Uint8Array chunk throws TypeError
	const badStream = new ReadableStream({
		start(c) {
			c.enqueue('not-bytes');
			c.close();
		},
	});
	await assert.rejects(
		() => BodyBytes.read(new Response(badStream)),
		TypeError,
	);
});
