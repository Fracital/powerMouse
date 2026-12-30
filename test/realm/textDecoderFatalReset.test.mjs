import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-td-fatal-reset-'));
	const outfile = path.join(dir, 'mod.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(outfile).href);
	return { mod, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('VirtualTextDecoder resets pending state after fatal error when stream is false', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const decoder = new mod.VirtualTextDecoder('utf-8', { fatal: true });
		// Truncated multi-byte sequence queued in streaming mode
		assert.equal(
			decoder.decode(new Uint8Array([0xe2, 0x82]), { stream: true }),
			'',
		);
		// Flush without stream throws TypeError on incomplete sequence
		assert.throws(
			() => decoder.decode(new Uint8Array(0)),
			(err) => err instanceof TypeError,
		);
		// Next decode must start clean without stale pending bytes
		assert.equal(decoder.decode(new Uint8Array([0x41])), 'A');
	} finally {
		await cleanup();
	}
});
