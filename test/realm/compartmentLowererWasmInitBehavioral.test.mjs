import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w454-beh-'));
	const out = path.join(dir, 'lowerer.mjs');
	await build({
		entryPoints: ['src/realm/compartmentLowerer.ts'],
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

test('initCompartmentLowererWasm accepts Uint8Array slice, ArrayBuffer, and WebAssembly.Module', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const raw = await readFile('src/wasm/lowerer.wasm');
		const padded = new Uint8Array(raw.byteLength + 16);
		padded.set(raw, 8);
		const view = padded.subarray(8, 8 + raw.byteLength);

		mod.initCompartmentLowererWasm(view);
		assert.equal(mod.isCompartmentLowererWasmReady(), true);

		const exactBuf = raw.buffer.slice(
			raw.byteOffset,
			raw.byteOffset + raw.byteLength,
		);
		mod.initCompartmentLowererWasm(exactBuf);
		assert.equal(mod.isCompartmentLowererWasmReady(), true);

		const compiled = new WebAssembly.Module(exactBuf);
		mod.initCompartmentLowererWasm(compiled);
		assert.equal(mod.isCompartmentLowererWasmReady(), true);

		mod.clearCompartmentLowerCache();
		assert.equal(mod.getCompartmentLowerCacheSize(), 0);

		const res1 = mod.lowerCompartmentScript('const x = 20 + 22; x;');
		assert.equal(typeof res1.code, 'string');
		assert.ok(res1.code.length > 0);
		assert.equal(mod.getCompartmentLowerCacheSize(), 1);

		const res2 = mod.lowerCompartmentScript('const x = 20 + 22; x;');
		assert.equal(res2.code, res1.code);
		assert.equal(mod.getCompartmentLowerCacheSize(), 1);

		mod.clearCompartmentLowerCache();
		assert.equal(mod.getCompartmentLowerCacheSize(), 0);
	} finally {
		await cleanup();
	}
});
