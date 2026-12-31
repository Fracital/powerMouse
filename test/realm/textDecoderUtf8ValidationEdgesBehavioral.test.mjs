import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w547-beh-'));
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

test('VirtualTextDecoder rejects overlong, surrogate, and >U+10FFFF UTF-8 sequences and streams valid prefixes', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const nonFatal = new mod.VirtualTextDecoder('utf-8');
		const fatal = new mod.VirtualTextDecoder('utf-8', { fatal: true });

		const invalidSequences = [
			[0xc0, 0xaf], // overlong 2-byte
			[0xe0, 0x80, 0xaf], // overlong 3-byte
			[0xed, 0xa0, 0x80], // UTF-16 surrogate U+D800
			[0xf0, 0x80, 0x80, 0xaf], // overlong 4-byte
			[0xf4, 0x90, 0x80, 0x80], // > U+10FFFF
		];

		for (const seq of invalidSequences) {
			const bytes = new Uint8Array(seq);
			assert.throws(() => fatal.decode(bytes), TypeError);
			assert.ok(nonFatal.decode(bytes).includes('\ufffd'));
		}

		// Valid 4-byte emoji split across streaming chunks decodes cleanly.
		assert.equal(
			nonFatal.decode(new Uint8Array([0xf0, 0x9f]), { stream: true }),
			'',
		);
		assert.equal(
			nonFatal.decode(new Uint8Array([0x98, 0x80]), { stream: false }),
			'\u{1f600}',
		);

		// Invalid truncated prefix emits U+FFFD immediately even with stream: true.
		assert.ok(
			nonFatal
				.decode(new Uint8Array([0xe0, 0x80]), { stream: true })
				.includes('\ufffd'),
		);
		assert.equal(
			nonFatal.decode(new Uint8Array([0x41]), { stream: false }),
			'A',
		);
	} finally {
		await cleanup();
	}
});
