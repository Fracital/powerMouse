import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w495-beh-'));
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

test('VirtualTextDecoder validates labels/input and decodes UTF-8 BOM, windows-1252, and UTF-16', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.throws(() => new mod.VirtualTextDecoder('no-such-enc'), RangeError);
		assert.throws(() => new mod.VirtualTextDecoder('toString'), RangeError);

		const dec = new mod.VirtualTextDecoder('UTF-8', null);
		assert.equal(dec.encoding, 'utf-8');
		assert.equal(dec.fatal, false);
		assert.equal(dec.ignoreBOM, false);
		assert.equal(dec.decode(), '');
		assert.throws(() => dec.decode('not-bytes'), TypeError);

		const bomHello = new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]);
		assert.equal(dec.decode(bomHello), 'hi');
		const keepBom = new mod.VirtualTextDecoder('utf-8', { ignoreBOM: true });
		assert.equal(keepBom.decode(bomHello), '\ufeffhi');

		const fatalDec = new mod.VirtualTextDecoder('utf-8', { fatal: true });
		assert.throws(() => fatalDec.decode(new Uint8Array([0xff])), TypeError);

		const win = new mod.VirtualTextDecoder('windows-1252');
		assert.equal(win.decode(new Uint8Array([0x80, 0x41])), '\u20acA');

		const u16le = new mod.VirtualTextDecoder('utf-16le');
		assert.equal(u16le.decode(new Uint8Array([0x41]), { stream: true }), '');
		assert.equal(u16le.decode(new Uint8Array([0x00]), { stream: false }), 'A');

		const u16be = new mod.VirtualTextDecoder('utf-16be');
		assert.equal(u16be.decode(new Uint8Array([0x00, 0x42])), 'B');
	} finally {
		await cleanup();
	}
});
