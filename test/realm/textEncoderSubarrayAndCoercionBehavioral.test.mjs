import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w548-beh-'));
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

test('VirtualTextEncoder encodes 1/2/3/4-byte chars, replaces lone surrogates, and isolates subarray writes', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const enc = new mod.VirtualTextEncoder();
		assert.equal(enc.encoding, 'utf-8');
		assert.deepEqual(Array.from(enc.encode()), []);
		assert.deepEqual(Array.from(enc.encode(42)), [0x34, 0x32]);

		// Lone high and low surrogates encode as U+FFFD (EF BF BD).
		assert.deepEqual(Array.from(enc.encode('\ud800')), [0xef, 0xbf, 0xbd]);
		assert.deepEqual(Array.from(enc.encode('\udc00')), [0xef, 0xbf, 0xbd]);
		assert.deepEqual(
			Array.from(enc.encode('\ud800A')),
			[0xef, 0xbf, 0xbd, 0x41],
		);

		// Subarray destination with non-zero byteOffset leaves guard bytes intact.
		const backing = new Uint8Array(12).fill(0xaa);
		const dest = backing.subarray(2, 6);
		const r = enc.encodeInto('a\u00e9\u20ac', dest);
		assert.deepEqual(r, { read: 2, written: 3 });
		assert.deepEqual(Array.from(backing.slice(0, 2)), [0xaa, 0xaa]);
		assert.deepEqual(Array.from(backing.slice(2, 5)), [0x61, 0xc3, 0xa9]);
		assert.deepEqual(
			Array.from(backing.slice(5)),
			[0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa],
		);

		// Non-string source coerced and 4-byte emoji counts as 2 UTF-16 code units.
		const dst2 = new Uint8Array(5);
		assert.deepEqual(enc.encodeInto('\u{1f600}x', dst2), {
			read: 3,
			written: 5,
		});
		assert.deepEqual(Array.from(dst2), [0xf0, 0x9f, 0x98, 0x80, 0x78]);
	} finally {
		await cleanup();
	}
});
