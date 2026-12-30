import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadWp() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w358-beh-'));
	const out = path.join(dir, 'wp.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const wp = await import(pathToFileURL(out).href);
	return {
		wp,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualTextEncoder encode and encodeInto respect buffer capacity and surrogate pairs', async () => {
	const { wp, cleanup } = await loadWp();
	try {
		const enc = new wp.VirtualTextEncoder();
		assert.equal(enc.encoding, 'utf-8');
		const bytes = enc.encode('hi \u{1F600}');
		assert.deepEqual(Array.from(bytes), [104, 105, 32, 0xf0, 0x9f, 0x98, 0x80]);

		// encodeInto stops before splitting a 4-byte character
		const dest = new Uint8Array(5);
		const res = enc.encodeInto('hi \u{1F600}', dest);
		assert.equal(res.read, 3);
		assert.equal(res.written, 3);
		assert.deepEqual(Array.from(dest.subarray(0, 3)), [104, 105, 32]);
	} finally {
		await cleanup();
	}
});

test('VirtualTextDecoder handles split streaming UTF-8, BOM, and fatal reset', async () => {
	const { wp, cleanup } = await loadWp();
	try {
		const dec = new wp.VirtualTextDecoder('utf-8');
		const full = new Uint8Array([0xef, 0xbb, 0xbf, 0xf0, 0x9f, 0x98, 0x80]);
		const p1 = dec.decode(full.subarray(0, 5), { stream: true });
		const p2 = dec.decode(full.subarray(5), { stream: false });
		assert.equal(p1, '');
		assert.equal(p2, '\u{1F600}');

		const keepBom = new wp.VirtualTextDecoder('utf-8', { ignoreBOM: true });
		assert.equal(keepBom.decode(full).charCodeAt(0), 0xfeff);

		// fatal mode throws TypeError and resets pending state when !stream
		const fatal = new wp.VirtualTextDecoder('utf-8', { fatal: true });
		assert.throws(() => fatal.decode(new Uint8Array([0xff])), TypeError);
		assert.equal(fatal.decode(new Uint8Array([0x41])), 'A');
	} finally {
		await cleanup();
	}
});
