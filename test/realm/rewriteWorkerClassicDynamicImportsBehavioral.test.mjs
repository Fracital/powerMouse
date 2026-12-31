import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w568-beh-'));
	const out = path.join(dir, 'idb.mjs');
	await build({
		entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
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

test('rewriteWorkerClassicDynamicImports rewrites code/template-expr imports and ignores comments/strings/regex', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const rw = (src) => mod.rewriteWorkerClassicDynamicImports(src, '__imp');

		assert.equal(rw(''), '');
		assert.equal(rw('const x = 1;'), 'const x = 1;');

		assert.equal(rw("import('./a.js')"), "__imp('./a.js')");
		assert.equal(
			rw("const p = `pre ${import('./b.js')} post import('./skip.js')`;"),
			"const p = `pre ${__imp('./b.js')} post import('./skip.js')`;",
		);

		// Comments, strings, regexes, member access, and import.meta stay untouched.
		const untouched = [
			"// import('./c.js')",
			"/* import('./c.js') */",
			`"import('./c.js')"`,
			`'import("./c.js")'`,
			"/import\\('.\\/c\\.js'\\)/g",
			"obj.import('./d.js')",
			'import.meta.url',
			"myimport('./e.js')",
		];
		for (const src of untouched) {
			assert.equal(rw(src), src, `should not rewrite: ${src}`);
		}
	} finally {
		await cleanup();
	}
});
