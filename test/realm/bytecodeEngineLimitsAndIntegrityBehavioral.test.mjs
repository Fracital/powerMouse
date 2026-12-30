import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadBe() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w380-beh-'));
	const out = path.join(dir, 'be.mjs');
	await build({
		entryPoints: ['src/realm/BytecodeEngine.ts'],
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

test('BytecodeEngine enforces maxInstructions limit on infinite loop', async () => {
	const { mod, cleanup } = await loadBe();
	try {
		const compiled = mod.compileToBytecode('var i = 0; while (true) { i++; }');
		const engine = new mod.BytecodeEngine(compiled, { maxInstructions: 500 });
		assert.throws(() => engine.execute(globalThis));
	} finally {
		await cleanup();
	}
});

test('deserializeEstg rejects flipped magic, version, flags, and payload bytes', async () => {
	const { mod, cleanup } = await loadBe();
	try {
		const src = 'var a = 10; var b = 32; a + b;';
		const compiled = mod.compileToBytecode(src);
		const bytes = mod.serializeEstg(compiled);

		// sanity check valid round-trip
		assert.ok(mod.deserializeEstg(bytes, src) !== null);

		// flip magic
		const badMagic = bytes.slice();
		badMagic[0] ^= 0x01;
		assert.equal(mod.deserializeEstg(badMagic, src), null);

		// flip version
		const badVer = bytes.slice();
		badVer[4] ^= 0x01;
		assert.equal(mod.deserializeEstg(badVer, src), null);

		// flip unknown flag bit
		const badFlag = bytes.slice();
		badFlag[11] = 0x80;
		assert.equal(mod.deserializeEstg(badFlag, src), null);

		// flip payload byte (fails payload checksum)
		const badPayload = bytes.slice();
		badPayload[badPayload.length - 1] ^= 0xff;
		assert.equal(mod.deserializeEstg(badPayload, src), null);
	} finally {
		await cleanup();
	}
});
