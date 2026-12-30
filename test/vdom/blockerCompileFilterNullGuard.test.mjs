import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let mod;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-blocker-compile-filter-'));
	const out = join(tempDir, 'procedural.mjs');
	await esbuild.build({
		entryPoints: [resolve('src/blocker/procedural.ts')],
		outfile: out,
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		target: 'es2022',
	});
	mod = await import(pathToFileURL(out).href);
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('compileFilter returns null for JSON null, primitives, and missing selector', () => {
	assert.equal(mod.compileFilter('null'), null);
	assert.equal(mod.compileFilter('123'), null);
	assert.equal(mod.compileFilter('"str"'), null);
	assert.equal(mod.compileFilter('true'), null);
	assert.equal(mod.compileFilter('{}'), null);
	assert.equal(mod.compileFilter('not json'), null);
});
