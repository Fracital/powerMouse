import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadWorldSource() {
	const outDir = join(
		tmpdir(),
		`stomp-ext-world-source-edges-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'worldSource.mjs');
	await esbuild.build({
		entryPoints: ['src/server/extensions/worldSource.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('server extensions worldSource: worldScript and worldModule edge cases', async () => {
	const { mod, cleanup } = await loadWorldSource();
	try {
		// Fast path without 'import'
		assert.equal(mod.worldScript('const x = 1;'), 'const x = 1;');

		// Dynamic import() rewritten; member/method/string/comment/template ignored
		const rewritten = mod.worldScript(`
			const a = import('./a.js');
			const b = obj.import('./b.js');
			const c = 'import("./c.js")';
			// import('./d.js')
			class C { import(x) { return x; } }
			const t = \`a\${import('./e.js')}b\`;
		`);
		assert.equal(rewritten.includes("$world$import('./a.js')"), true);
		assert.equal(rewritten.includes("obj.import('./b.js')"), true);
		assert.equal(rewritten.includes(`'import("./c.js")'`), true);
		assert.equal(rewritten.includes("// import('./d.js')"), true);
		assert.equal(rewritten.includes('class C { import(x) {'), true);
		assert.equal(rewritten.includes("$world$import('./e.js')"), true);

		// worldModule handles single-quoted escapes, string export names, re-exports, and import.meta
		const modOut = mod.worldModule(
			`
			import { x } from './a\\"b\\'c.js';
			export * from './all.js';
			export { y as "y z" } from './re.js';
			export const here = x + import.meta.url;
			`,
			'chrome-extension://ext/mod.js',
		);
		assert.equal(modOut.includes('y z'), true);
		assert.equal(modOut.includes('./all.js'), true);
		assert.equal(modOut.includes('./re.js'), true);
		assert.equal(modOut.includes('chrome-extension://ext/mod.js'), true);
	} finally {
		cleanup();
	}
});
