import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w600-beh-'));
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

test('VirtualURLSearchParams treats null init identically to undefined and empty string', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const fromNull = new mod.VirtualURLSearchParams(null);
		const fromUndef = new mod.VirtualURLSearchParams(undefined);
		const fromEmpty = new mod.VirtualURLSearchParams('');
		const nativeFromNull = new URLSearchParams(null);

		assert.equal(fromNull.toString(), nativeFromNull.toString());
		assert.equal(fromNull.toString(), '');
		assert.equal(fromUndef.toString(), '');
		assert.equal(fromEmpty.toString(), '');
		assert.equal(fromNull.size, 0);
	} finally {
		await cleanup();
	}
});
