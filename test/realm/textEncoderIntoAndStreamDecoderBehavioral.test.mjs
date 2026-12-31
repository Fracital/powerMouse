import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w428-beh-'));
	const out = path.join(dir, 'web.mjs');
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

test('VirtualTextEncoder encodeInto respects buffer capacity and surrogate pairs', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const enc = new mod.VirtualTextEncoder();
		assert.equal(enc.encoding, 'utf-8');

		const full = enc.encode('a\u00e9\u20ac\u{1f600}');
		assert.equal(full.byteLength, 1 + 2 + 3 + 4);

		// Capacity 3 fits 'a' (1 byte) + e-acute (2 bytes), not euro (3 bytes).
		const small = new Uint8Array(3);
		const r1 = enc.encodeInto('a\u00e9\u20ac', small);
		assert.deepEqual(r1, { read: 2, written: 3 });

		// Capacity 5 fits 'a' (1) + cannot fit 4-byte emoji without splitting.
		const tiny = new Uint8Array(4);
		const r2 = enc.encodeInto('a\u{1f600}', tiny);
		assert.deepEqual(r2, { read: 1, written: 1 });
	} finally {
		await cleanup();
	}
});

test('VirtualTextDecoder handles fatal, streaming split UTF-8, and BOM options', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const strict = new mod.VirtualTextDecoder('utf-8', { fatal: true });
		assert.throws(() => strict.decode(new Uint8Array([0xff, 0xfe])), TypeError);

		const bomDefault = new mod.VirtualTextDecoder('utf-8');
		const withBom = new Uint8Array([0xef, 0xbb, 0xbf, 0x6f, 0x6b]);
		assert.equal(bomDefault.decode(withBom), 'ok');

		const bomKept = new mod.VirtualTextDecoder('utf-8', { ignoreBOM: true });
		assert.equal(bomKept.decode(withBom), '\ufeffok');

		const streamDec = new mod.VirtualTextDecoder('utf-8');
		const emoji = new mod.VirtualTextEncoder().encode('\u{1f600}');
		const p1 = streamDec.decode(emoji.subarray(0, 2), { stream: true });
		const p2 = streamDec.decode(emoji.subarray(2), { stream: false });
		assert.equal(p1 + p2, '\u{1f600}');
	} finally {
		await cleanup();
	}
});
