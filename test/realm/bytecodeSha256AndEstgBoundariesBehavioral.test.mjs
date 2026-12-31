import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w555-beh-'));
	const out = path.join(dir, 'bc.mjs');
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

test('sha256Bytes matches node:crypto across block padding boundaries and subarray views', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const lengths = [0, 1, 3, 55, 56, 63, 64, 65, 119, 120, 128, 255];
		for (const len of lengths) {
			const buf = new Uint8Array(len);
			for (let i = 0; i < len; i++) buf[i] = (i * 37 + 13) & 0xff;
			const expected = createHash('sha256').update(buf).digest();
			assert.deepEqual(mod.sha256Bytes(buf), new Uint8Array(expected));
		}

		// String input and non-zero byteOffset subarray view.
		const str = 'abc\u{1f600}';
		assert.deepEqual(
			mod.sha256Bytes(str),
			new Uint8Array(createHash('sha256').update(str, 'utf8').digest()),
		);

		const backing = new Uint8Array(80).fill(0x5a);
		const view = backing.subarray(7, 63); // 56 bytes (2-block tail)
		assert.deepEqual(
			mod.sha256Bytes(view),
			new Uint8Array(createHash('sha256').update(view).digest()),
		);
	} finally {
		await cleanup();
	}
});

test('serializeEstg and deserializeEstg validate source match, truncation, and integrity', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const src = 'var x = 10; var y = 32; x + y;';
		const compiled = mod.compileToBytecode(src, 'w555.js');
		assert.ok(compiled);
		const bytes = mod.serializeEstg(compiled);
		assert.ok(bytes instanceof Uint8Array);
		assert.ok(bytes.byteLength > 16);

		const restored = mod.deserializeEstg(bytes, src);
		assert.ok(restored);
		const engine = new mod.BytecodeEngine(restored, {
			executionMode: 'bytecode',
		});
		assert.equal(engine.execute(Object.create(null)), 42);

		// Wrong source, truncated buffer, and bit-flipped buffer must all reject.
		assert.equal(mod.deserializeEstg(bytes, 'var x = 1;'), null);
		assert.equal(
			mod.deserializeEstg(bytes.subarray(0, bytes.byteLength - 1), src),
			null,
		);
		const flipped = new Uint8Array(bytes);
		flipped[flipped.byteLength - 1] ^= 0x01;
		assert.equal(mod.deserializeEstg(flipped, src), null);
	} finally {
		await cleanup();
	}
});
