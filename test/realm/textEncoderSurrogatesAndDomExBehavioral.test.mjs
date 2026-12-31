import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w482-beh-'));
	const out = path.join(dir, 'wp.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualTextEncoder encodeInto handles lone surrogates and multi-byte truncation', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const enc = new mod.VirtualTextEncoder();
		assert.equal(enc.encoding, 'utf-8');
		assert.deepEqual(Array.from(enc.encode()), []);

		// Lone high surrogate followed by ASCII, plus trailing high surrogate
		const dst1 = new Uint8Array(16);
		const r1 = enc.encodeInto('\ud800a\ud801', dst1);
		assert.equal(r1.read, 3);
		assert.equal(r1.written, 7);
		assert.deepEqual(
			Array.from(dst1.subarray(0, 7)),
			[0xef, 0xbf, 0xbd, 0x61, 0xef, 0xbf, 0xbd],
		);

		// Lone low surrogate -> U+FFFD
		const dst2 = new Uint8Array(8);
		const r2 = enc.encodeInto('\udc00', dst2);
		assert.equal(r2.read, 1);
		assert.equal(r2.written, 3);
		assert.deepEqual(Array.from(dst2.subarray(0, 3)), [0xef, 0xbf, 0xbd]);

		// Surrogate pair (4 bytes) stops cleanly when only 3 bytes remain
		const dst3 = new Uint8Array(3);
		const r3 = enc.encodeInto('\u{1f600}', dst3);
		assert.equal(r3.read, 0);
		assert.equal(r3.written, 0);

		// 2-byte + 3-byte + 4-byte sequence
		const dst4 = new Uint8Array(9);
		const r4 = enc.encodeInto('\u00e9\u20ac\u{1f600}', dst4);
		assert.equal(r4.read, 4);
		assert.equal(r4.written, 9);
		assert.deepEqual(
			Array.from(dst4),
			[0xc3, 0xa9, 0xe2, 0x82, 0xac, 0xf0, 0x9f, 0x98, 0x80],
		);
	} finally {
		await cleanup();
	}
});

test('VirtualDOMException maps legacy codes and guards prototype keys', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const def = new mod.VirtualDOMException();
		assert.equal(def.name, 'Error');
		assert.equal(def.message, '');
		assert.equal(def.code, 0);

		const nf = new mod.VirtualDOMException('missing', 'NotFoundError');
		assert.equal(nf.name, 'NotFoundError');
		assert.equal(nf.code, 8);

		const proto = new mod.VirtualDOMException('x', 'constructor');
		assert.equal(proto.code, 0);
	} finally {
		await cleanup();
	}
});
