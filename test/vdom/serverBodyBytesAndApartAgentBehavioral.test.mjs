import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { BodyBytes } = await loadModule('src/server/bodyBytes.ts');

describe('server/bodyBytes BodyBytes retry safety', () => {
	test('single-chunk sub-view copies on handOver() and keeps body.bytes intact', () => {
		const backing = new Uint8Array([9, 10, 20, 30, 9]);
		const single = backing.subarray(1, 4);
		const body = new BodyBytes([single]);
		assert.equal(body.size, 3);
		const transferred = body.handOver();
		assert.notEqual(transferred, backing.buffer);
		assert.deepEqual(Array.from(new Uint8Array(transferred)), [10, 20, 30]);
		// Simulating postMessage transfer detaching the handed-over buffer:
		structuredClone(transferred, { transfer: [transferred] });
		assert.equal(transferred.byteLength, 0);
		assert.deepEqual(Array.from(body.bytes), [10, 20, 30]);
	});

	test('multi-chunk transfers own buffer and rejoins chunks after detach', () => {
		const body = new BodyBytes([
			new Uint8Array([1, 2]),
			new Uint8Array(0),
			new Uint8Array([3, 4, 5]),
		]);
		assert.equal(body.size, 5);
		const buf = body.handOver();
		assert.equal(buf, body.bytes.buffer);
		structuredClone(buf, { transfer: [buf] });
		assert.equal(buf.byteLength, 0);
		assert.deepEqual(Array.from(body.bytes), [1, 2, 3, 4, 5]);
	});

	test('BodyBytes.read() reads streamed Response and handles empty body', async () => {
		const empty = await BodyBytes.read(new Response(null));
		assert.equal(empty.size, 0);
		assert.equal(empty.handOver().byteLength, 0);

		const res = new Response(
			new ReadableStream({
				start(c) {
					c.enqueue(new Uint8Array([65, 66]));
					c.enqueue(new Uint8Array([67]));
					c.close();
				},
			}),
		);
		const read = await BodyBytes.read(res);
		assert.equal(read.size, 3);
		assert.deepEqual(Array.from(read.bytes), [65, 66, 67]);
	});
});

describe('server/apartAgent token gating and response headers', () => {
	test('accepts valid same-origin token once, escapes attributes, and tracks clients', async () => {
		const prevLocation = globalThis.location;
		globalThis.location = { origin: 'https://proxy.example' };
		try {
			const mod = await loadModule('src/server/apartAgent.ts');
			const tok = 'Abcdefgh_01234567';
			mod.allowApartAgent('short', 'https://proxy.example/a.js');
			assert.equal(mod.apartAgentResponse('short'), null);
			mod.allowApartAgent(tok, 'https://other.example/a.js');
			assert.equal(mod.apartAgentResponse(tok), null);

			mod.allowApartAgent(tok, 'https://proxy.example/a.js?x=1&y="2"');
			const res = mod.apartAgentResponse(tok);
			assert.ok(res);
			assert.equal(
				res.headers.get('document-isolation-policy'),
				'isolate-and-credentialless',
			);
			const html = await res.text();
			assert.ok(
				html.includes('https://proxy.example/a.js?x=1&#38;y=&#34;2&#34;'),
			);
			// One-shot token: second read returns null
			assert.equal(mod.apartAgentResponse(tok), null);

			assert.equal(mod.anyApartClient(), false);
			mod.rememberApartClient('client-1');
			assert.equal(mod.anyApartClient(), true);
			assert.equal(mod.apartClient('client-1'), true);
			assert.equal(mod.apartClient('client-2'), false);
		} finally {
			globalThis.location = prevLocation;
		}
	});
});
