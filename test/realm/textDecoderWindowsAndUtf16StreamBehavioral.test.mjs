import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w545-beh-'));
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

test('VirtualTextDecoder decodes windows-1252, streams UTF-16LE/BE across byte splits, and resets on error', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.throws(() => new mod.VirtualTextDecoder('toString'), RangeError);
		assert.throws(() => new mod.VirtualTextDecoder('bogus'), RangeError);

		const w1252 = new mod.VirtualTextDecoder('  WINDOWS-1252  ', null);
		assert.equal(w1252.encoding, 'windows-1252');
		assert.equal(w1252.decode(new Uint8Array([0x80, 0x41]), null), '\u20acA');
		assert.throws(() => w1252.decode('not-bytes'), TypeError);

		// UTF-16LE split across an odd byte boundary.
		const u16le = new mod.VirtualTextDecoder('utf-16le');
		assert.equal(u16le.decode(new Uint8Array([0x41]), { stream: true }), '');
		assert.equal(
			u16le.decode(new Uint8Array([0x00, 0x42]), { stream: true }),
			'A',
		);
		assert.equal(u16le.decode(new Uint8Array([0x00]), { stream: false }), 'B');

		// UTF-16BE with BOM stripping.
		const u16be = new mod.VirtualTextDecoder('utf-16be');
		assert.equal(
			u16be.decode(new Uint8Array([0xfe, 0xff, 0x00, 0x48, 0x00, 0x69])),
			'Hi',
		);

		// Pending bytes are cleared after a non-streaming fatal error.
		const fatal = new mod.VirtualTextDecoder('utf-8', { fatal: true });
		assert.equal(fatal.decode(new Uint8Array([0xc3]), { stream: true }), '');
		assert.throws(() => fatal.decode(new Uint8Array([0x28])), TypeError);
		assert.equal(fatal.decode(new Uint8Array([0x41])), 'A');
	} finally {
		await cleanup();
	}
});
