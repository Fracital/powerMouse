import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadWorldSource() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w1030-beh-'));
	const out = path.join(dir, 'worldSource.mjs');
	await build({
		entryPoints: ['src/server/extensions/worldSource.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return { dir, mod };
}

test('worldScript rewrites dynamic import() including comment gaps and skips non-call imports', async () => {
	const { dir, mod } = await loadWorldSource();
	try {
		const staticAndWords =
			'import x from "./a.js"; const css = "color: red !important"; const imported = 1;';
		assert.equal(mod.worldScript(staticAndWords), staticAndWords);

		assert.equal(
			mod.worldScript('const m = import("./mod.js");'),
			'const m = $world$import("./mod.js");',
		);
		assert.equal(
			mod.worldScript('const m = import /* c */ ("./mod.js");'),
			'const m = $world$import /* c */ ("./mod.js");',
		);
		assert.equal(
			mod.worldScript('const m = import // c\n("./mod.js");'),
			'const m = $world$import // c\n("./mod.js");',
		);
		// Method definition named import is not a dynamic import() call.
		assert.equal(
			mod.worldScript('const o = { import() { return 1; } };'),
			'const o = { import() { return 1; } };',
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('worldModule skips tokenization on important/imported/exported words and rewrites real modules', async () => {
	const { dir, mod } = await loadWorldSource();
	try {
		const plain =
			'const a = "!important"; const imported = 1; const exported = 2;';
		const plainOut = mod.worldModule(plain, 'ext://app/plain.js');
		assert.ok(plainOut.includes('i: [], b: [], r: []'));
		assert.ok(plainOut.includes(plain));
		assert.ok(plainOut.includes('//# sourceURL=ext://app/plain.js'));

		const real = 'import { foo } from "./dep.js"; export const bar = foo;';
		const realOut = mod.worldModule(real, 'ext://app/main.js');
		assert.ok(realOut.includes('"./dep.js"'));
		assert.ok(realOut.includes('bar'));
		assert.ok(realOut.includes('$world$export'));
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
