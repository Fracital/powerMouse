import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w483-beh-'));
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

test('virtualBtoa and virtualAtob cover padding, whitespace, Latin1 bounds, and errors', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.equal(mod.virtualBtoa(''), '');
		assert.equal(mod.virtualBtoa('f'), 'Zg==');
		assert.equal(mod.virtualBtoa('fo'), 'Zm8=');
		assert.equal(mod.virtualBtoa('foo'), 'Zm9v');
		assert.equal(
			mod.virtualAtob(mod.virtualBtoa('\x00\x7f\xff')),
			'\x00\x7f\xff',
		);

		assert.throws(
			() => mod.virtualBtoa('\u0100'),
			(err) => err && err.name === 'InvalidCharacterError',
		);

		assert.equal(mod.virtualAtob(' Z\tg\n=\f=\r '), 'f');
		assert.equal(mod.virtualAtob('Zg'), 'f');
		assert.equal(mod.virtualAtob('Zm8'), 'fo');
		assert.equal(mod.virtualAtob('Zm9v'), 'foo');
		assert.equal(mod.virtualAtob(''), '');

		for (const bad of ['a', 'Zg=a', 'Zm=v', '!!!!']) {
			assert.throws(
				() => mod.virtualAtob(bad),
				(err) => err && err.name === 'InvalidCharacterError',
				`expected InvalidCharacterError for ${JSON.stringify(bad)}`,
			);
		}
	} finally {
		await cleanup();
	}
});
