import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadStreams() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w334-beh-'));
	const scOut = path.join(dir, 'sc.mjs');
	await build({
		entryPoints: ['src/realm/mdnStreamsCrypto.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: scOut,
		logLevel: 'silent',
	});
	const sc = await import(pathToFileURL(scOut).href);
	return { sc, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('VirtualReadableStream tee propagates pull errors to both branches', async () => {
	const { sc, cleanup } = await loadStreams();
	try {
		const stream = new sc.VirtualReadableStream({
			pull(controller) {
				controller.error(new Error('pull-fail'));
			},
		});
		const [b1, b2] = stream.tee();
		const r1 = b1.getReader();
		const r2 = b2.getReader();
		await assert.rejects(() => r1.read(), /pull-fail/);
		await assert.rejects(() => r2.read(), /pull-fail/);
	} finally {
		await cleanup();
	}
});

test('VirtualWritableStream writer close/abort/ready and locked checks', async () => {
	const { sc, cleanup } = await loadStreams();
	try {
		const written = [];
		let closed = false;
		const ws = new sc.VirtualWritableStream({
			write(chunk) {
				written.push(chunk);
			},
			close() {
				closed = true;
			},
		});
		const writer = ws.getWriter();
		assert.equal(ws.locked, true);
		assert.throws(() => ws.getWriter(), TypeError);
		await assert.rejects(() => ws.abort('nope'), TypeError);
		await writer.ready;
		await writer.write('a');
		await writer.write('b');
		await writer.close();
		assert.deepEqual(written, ['a', 'b']);
		assert.equal(closed, true);
		await assert.rejects(() => writer.write('c'), TypeError);
	} finally {
		await cleanup();
	}
});

test('VirtualSubtleCrypto SHA-1/256/384/512 digests and HMAC JWK/raw import/export round-trip', async () => {
	const { sc, cleanup } = await loadStreams();
	try {
		const subtle = new sc.VirtualSubtleCrypto();
		const data = new TextEncoder().encode('stomp-crypto-check');

		const expectedLengths = [
			['SHA-1', 20],
			['SHA-256', 32],
			['SHA-384', 48],
			['SHA-512', 64],
		];
		for (const [algo, len] of expectedLengths) {
			const digest = await subtle.digest(algo, data);
			assert.equal(digest.byteLength, len, `${algo} byteLength mismatch`);
		}

		const key = await subtle.generateKey(
			{ name: 'HMAC', hash: 'SHA-256' },
			true,
			['sign', 'verify'],
		);
		const jwk = await subtle.exportKey('jwk', key);
		assert.equal(jwk.kty, 'oct');
		assert.equal(typeof jwk.k, 'string');

		const imported = await subtle.importKey(
			'jwk',
			jwk,
			{ name: 'HMAC', hash: 'SHA-256' },
			true,
			['sign', 'verify'],
		);
		const sig = await subtle.sign('HMAC', key, data);
		assert.equal(await subtle.verify('HMAC', imported, sig, data), true);

		const rawA = new Uint8Array(await subtle.exportKey('raw', key));
		const rawB = new Uint8Array(await subtle.exportKey('raw', imported));
		assert.deepEqual(rawA, rawB);
	} finally {
		await cleanup();
	}
});
