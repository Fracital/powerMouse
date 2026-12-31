import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w530-beh-'));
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

test('virtualBtoa and virtualAtob handle full Latin1 round-trip, ASCII whitespace, and padding rules', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.equal(mod.virtualBtoa(''), '');
		assert.equal(mod.virtualBtoa('f'), 'Zg==');
		assert.equal(mod.virtualBtoa('fo'), 'Zm8=');
		assert.equal(mod.virtualBtoa('foo'), 'Zm9v');

		// Full 0..255 Latin1 byte range round-trips cleanly.
		let allBytes = '';
		for (let i = 0; i <= 0xff; i++) {
			allBytes += String.fromCharCode(i);
		}
		assert.equal(mod.virtualAtob(mod.virtualBtoa(allBytes)), allBytes);

		// Code unit > 0xff throws InvalidCharacterError.
		assert.throws(
			() => mod.virtualBtoa('ok\u0100'),
			(err) =>
				err instanceof mod.VirtualDOMException &&
				err.name === 'InvalidCharacterError',
		);

		// Strips SP, HTAB, LF, FF, CR and accepts unpadded mod-4 lengths 2 and 3.
		assert.equal(mod.virtualAtob(' \t\n\f\rZ\tg\n'), 'f');
		assert.equal(mod.virtualAtob('Zm8'), 'fo');
		assert.equal(mod.virtualAtob('Zm9v'), 'foo');

		// Rejects mod-4 length 1, internal '=', invalid ASCII, and non-ASCII.
		for (const bad of ['A', 'Zm=v', 'Zm==v', 'Zm!v', 'Zm\u0100v']) {
			assert.throws(
				() => mod.virtualAtob(bad),
				(err) =>
					err instanceof mod.VirtualDOMException &&
					err.name === 'InvalidCharacterError',
			);
		}
	} finally {
		await cleanup();
	}
});
