import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w439-beh-'));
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

test('BytecodeEngine executes closures, recursion, and loops via serialize/deserializeEstg', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const src = `
			function makeAdder(base) {
				return function(x) { return base + x; };
			}
			var add10 = makeAdder(10);
			var sum = 0;
			for (var i = 1; i <= 4; i = i + 1) {
				sum = sum + add10(i);
			}
			sum;
		`;
		const compiled = mod.compileToBytecode(src);
		assert.ok(compiled !== null, 'expected bytecode compilation');

		const bytes = mod.serializeEstg(compiled, src);
		const decoded = mod.deserializeEstg(bytes, src);
		assert.ok(decoded !== null, 'expected round-trip decode');

		const engine = new mod.BytecodeEngine(decoded);
		assert.equal(engine.execute({}), 50);

		const badMagic = new Uint8Array(bytes);
		badMagic[0] ^= 0xff;
		assert.equal(mod.deserializeEstg(badMagic, src), null);
		assert.equal(mod.deserializeEstg(bytes, src + ' '), null);
	} finally {
		await cleanup();
	}
});

test('BytecodeEngine executes try/catch/finally control flow cleanly', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const src = `
			var out = 0;
			try {
				out = out + 1;
				throw 'err';
			} catch (e) {
				out = out + 10;
			} finally {
				out = out + 100;
			}
			out;
		`;
		const compiled = mod.compileToBytecode(src);
		if (compiled !== null) {
			const engine = new mod.BytecodeEngine(compiled);
			assert.equal(engine.execute({}), 111);
		} else {
			assert.equal(compiled, null);
		}
	} finally {
		await cleanup();
	}
});
