import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadBe() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w378-beh-'));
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

test('BytecodeEngine sha256Bytes matches empty NIST digest', async () => {
	const { mod, cleanup } = await loadBe();
	try {
		const digest = mod.sha256Bytes('');
		const hex = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join(
			'',
		);
		assert.equal(
			hex,
			'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
		);
	} finally {
		await cleanup();
	}
});

test('compileToBytecode, serializeEstg, deserializeEstg round-trip and corrupt guard', async () => {
	const { mod, cleanup } = await loadBe();
	try {
		const src =
			'function sum(n) { var s = 0; for (var i = 1; i <= n; i++) s += i; return s; } sum(10);';
		const compiled = mod.compileToBytecode(src);
		const bytes = mod.serializeEstg(compiled);
		assert.equal(bytes[0], mod.ESTG_MAGIC[0]);
		assert.equal(bytes[1], mod.ESTG_MAGIC[1]);
		assert.equal(bytes[2], mod.ESTG_MAGIC[2]);
		assert.equal(bytes[3], mod.ESTG_MAGIC[3]);

		const decoded = mod.deserializeEstg(bytes, src);
		assert.equal(typeof decoded, 'object');
		assert.ok(decoded !== null);

		const engine = new mod.BytecodeEngine(decoded);
		assert.equal(engine.execute(globalThis), 55);

		// source hash mismatch and truncated header return null
		assert.equal(mod.deserializeEstg(bytes, 'different'), null);
		assert.equal(mod.deserializeEstg(new Uint8Array(8), src), null);
	} finally {
		await cleanup();
	}
});
