import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadBe() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w379-beh-'));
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

function run(mod, src) {
	const compiled = mod.compileToBytecode(src);
	const engine = new mod.BytecodeEngine(compiled);
	return engine.execute(globalThis);
}

test('BytecodeEngine executes closures, recursion, and switch statements', async () => {
	const { mod, cleanup } = await loadBe();
	try {
		assert.equal(
			run(
				mod,
				'function makeAdder(a) { return function(b) { return a + b; }; } var add5 = makeAdder(5); add5(7);',
			),
			12,
		);
		assert.equal(
			run(
				mod,
				'function fib(n) { return n < 2 ? n : fib(n - 1) + fib(n - 2); } fib(7);',
			),
			13,
		);
		assert.equal(
			run(mod, 'var i = 0; var s = 0; while (i < 5) { i++; s += i; } s;'),
			15,
		);
		assert.equal(
			mod.compileToBytecode(
				'var k = 2; switch (k) { case 1: k = 10; break; default: k = 30; } k;',
			),
			null,
		);
	} finally {
		await cleanup();
	}
});

test('BytecodeEngine executes try/catch/finally, objects, and arrays', async () => {
	const { mod, cleanup } = await loadBe();
	try {
		assert.equal(
			run(
				mod,
				'var log = ""; try { log += "t"; throw "err"; } catch (e) { log += e; } finally { log += "f"; } log;',
			),
			'terrf',
		);
		assert.equal(
			run(
				mod,
				'var o = { a: 3, b: 4 }; var arr = [o.a, o.b]; arr[0] + arr[1];',
			),
			7,
		);
		assert.equal(run(mod, 'typeof 42;'), 'number');
	} finally {
		await cleanup();
	}
});
