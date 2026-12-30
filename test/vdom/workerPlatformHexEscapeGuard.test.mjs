import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadReadJsStringLiteral() {
	const contents =
		fs.readFileSync('src/vdom/WorkerPlatformApis.ts', 'utf8') +
		'\nexport { readJsStringLiteral };\n';
	const result = await esbuild.build({
		stdin: {
			contents,
			resolveDir: 'src/vdom',
			sourcefile: 'WorkerPlatformApis.ts',
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	const mod = await import(url);
	return mod.readJsStringLiteral;
}

test('readJsStringLiteral validates ASCII hex digits in \\x and \\u escapes', async () => {
	const read = await loadReadJsStringLiteral();
	assert.equal(read("'\\x41'", 0)?.value, 'A');
	assert.equal(read("'\\x-1'", 0)?.value, 'x-1');
	assert.equal(read("'\\x1z'", 0)?.value, 'x1z');
	assert.equal(read("'\\u0041'", 0)?.value, 'A');
	assert.equal(read("'\\u-001'", 0)?.value, 'u-001');
	assert.equal(read("'\\u1zzz'", 0)?.value, 'u1zzz');
	assert.equal(read("'\\u{41}'", 0)?.value, 'A');
	assert.equal(read("'\\u{-1}'", 0)?.value, 'u{-1}');
	assert.equal(read("'\\u{1z}'", 0)?.value, 'u{1z}');
	assert.equal(read("'\\u{ 41}'", 0)?.value, 'u{ 41}');
	assert.equal(read("'\\u{110000}'", 0)?.value, 'u{110000}');
});
