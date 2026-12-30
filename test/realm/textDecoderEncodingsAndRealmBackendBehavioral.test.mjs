import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModules() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w393-beh-'));
	const out = path.join(dir, 'combined.mjs');
	await build({
		stdin: {
			contents: `
				export * from './src/realm/mdnWebPlatform.ts';
				export { createRealmBackend } from './src/realm/StompRealm.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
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

test('VirtualTextDecoder handles windows-1252, utf-16le, and rejects unknown labels', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const win = new mod.VirtualTextDecoder('windows-1252');
		assert.equal(win.encoding, 'windows-1252');
		assert.equal(win.decode(new Uint8Array([0x41, 0x80])), 'A\u20ac');

		const u16 = new mod.VirtualTextDecoder('utf-16le');
		assert.equal(u16.encoding, 'utf-16le');
		assert.equal(u16.decode(new Uint8Array([0x48, 0x00, 0x69, 0x00])), 'Hi');

		assert.throws(
			() => new mod.VirtualTextDecoder('no-such-codec'),
			RangeError,
		);
	} finally {
		await cleanup();
	}
});

test('createRealmBackend evaluates isolated expressions and reports kind', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const backend = mod.createRealmBackend('auto');
		assert.equal(backend.mode, 'vm');
		assert.equal(backend.evalRaw('var a = 11; a * 3;'), 33);
		backend.dispose();
	} finally {
		await cleanup();
	}
});
