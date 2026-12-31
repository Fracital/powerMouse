import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w546-beh-'));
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

test('VirtualTextDecoder handles split UTF-8 BOM, ignoreBOM, and odd UTF-16 trailing bytes', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		// Split UTF-8 BOM stripped when ignoreBOM is false.
		const dStrip = new mod.VirtualTextDecoder('utf-8');
		assert.equal(dStrip.decode(new Uint8Array([0xef]), { stream: true }), '');
		assert.equal(dStrip.decode(new Uint8Array([0xbb]), { stream: true }), '');
		assert.equal(
			dStrip.decode(new Uint8Array([0xbf, 0x41]), { stream: false }),
			'A',
		);

		// Split UTF-8 BOM preserved when ignoreBOM is true.
		const dKeep = new mod.VirtualTextDecoder('utf-8', { ignoreBOM: true });
		assert.equal(dKeep.decode(new Uint8Array([0xef]), { stream: true }), '');
		assert.equal(dKeep.decode(new Uint8Array([0xbb]), { stream: true }), '');
		assert.equal(
			dKeep.decode(new Uint8Array([0xbf, 0x41]), { stream: false }),
			'\ufeffA',
		);

		// UTF-16 odd trailing byte: U+FFFD when non-fatal, TypeError when fatal.
		const u16NonFatal = new mod.VirtualTextDecoder('utf-16le');
		assert.equal(
			u16NonFatal.decode(new Uint8Array([0x41, 0x00, 0x42])),
			'A\ufffd',
		);

		const u16Fatal = new mod.VirtualTextDecoder('utf-16le', { fatal: true });
		assert.throws(() => u16Fatal.decode(new Uint8Array([0x41])), TypeError);

		// UTF-16 ignoreBOM keeps leading U+FEFF.
		const u16KeepBom = new mod.VirtualTextDecoder('utf-16le', {
			ignoreBOM: true,
		});
		assert.equal(
			u16KeepBom.decode(new Uint8Array([0xff, 0xfe, 0x41, 0x00])),
			'\ufeffA',
		);
	} finally {
		await cleanup();
	}
});
