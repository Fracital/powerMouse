import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModuleWithoutBuffer(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
	});
	const saved = globalThis.Buffer;
	globalThis.Buffer = undefined;
	try {
		return await import(
			`data:text/javascript;base64,${saved.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
		);
	} finally {
		globalThis.Buffer = saved;
	}
}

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

const { encodeBase64, decodeBase64 } =
	await loadModuleWithoutBuffer('src/base64.ts');
const { boundedBody, HOLD_MAX } = await loadModule(
	'src/transport/boundedBody.ts',
);
const { ownBuffer } = await loadModule('src/transport/packetBatch.ts');

describe('base64 pure-JS fallback paths (no Buffer)', () => {
	test('round-trips and matches Buffer across <=48B and >48B pairs paths', () => {
		const lengths = [
			0, 1, 2, 3, 4, 15, 47, 48, 49, 50, 51, 95, 96, 97, 512, 513, 514, 1000,
		];
		for (const len of lengths) {
			const input = new Uint8Array(len);
			for (let i = 0; i < len; i++) input[i] = (i * 73 + 19) & 0xff;
			const encoded = encodeBase64(input);
			const expected = Buffer.from(input).toString('base64');
			assert.equal(encoded, expected, `encode mismatch at length ${len}`);

			const decoded = decodeBase64(encoded);
			assert.deepEqual(
				Array.from(decoded),
				Array.from(input),
				`decode mismatch at length ${len}`,
			);
			if (len > 0) {
				const unpadded = encoded.replace(/=+$/, '');
				assert.deepEqual(
					Array.from(decodeBase64(unpadded)),
					Array.from(input),
					`unpadded decode mismatch at length ${len}`,
				);
			}
		}
	});
});

describe('transport boundedBody and ownBuffer basics', () => {
	test('boundedBody passes through short or h2/h3 streams and wraps unbounded http/1.1', async () => {
		const makeStream = (chunks) =>
			new ReadableStream({
				start(c) {
					for (const chunk of chunks) c.enqueue(chunk);
					c.close();
				},
			});

		const h2Body = makeStream([new Uint8Array([1, 2])]);
		assert.equal(
			boundedBody({ body: h2Body, headers: [], httpVersion: '2' }, h2Body),
			h2Body,
		);

		const shortBody = makeStream([new Uint8Array([3, 4])]);
		assert.equal(
			boundedBody(
				{
					body: shortBody,
					headers: [['Content-Length', String(HOLD_MAX)]],
					httpVersion: '1.1',
				},
				shortBody,
			),
			shortBody,
		);

		const c1 = new Uint8Array([10, 20, 30]);
		const c2 = new Uint8Array([40, 50]);
		const h1Body = makeStream([c1, c2]);
		const wrapped = boundedBody(
			{ body: h1Body, headers: [], httpVersion: '1.1' },
			h1Body,
		);
		assert.notEqual(wrapped, h1Body);
		const reader = wrapped.getReader();
		const got = [];
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			got.push(value);
		}
		assert.equal(got.length, 2);
		assert.equal(got[0], c1);
		assert.equal(got[1], c2);
	});

	test('ownBuffer avoids copying full views and slices sub-views', () => {
		const backing = new Uint8Array([1, 2, 3, 4]);
		assert.equal(ownBuffer(backing), backing.buffer);
		const sub = backing.subarray(1, 3);
		const copied = ownBuffer(sub);
		assert.notEqual(copied, backing.buffer);
		assert.deepEqual(Array.from(new Uint8Array(copied)), [2, 3]);
	});
});
