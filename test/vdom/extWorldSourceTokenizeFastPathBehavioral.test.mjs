import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/server/extensions/worldSource.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('worldSource tokenize preserves exact tokens across templates, regexes, numbers, and punctuators', async () => {
	const { tokenize } = await loadModule();

	const src =
		'const re = /a\\/b[c/]/gi;\n' +
		'const s = `hi ${obj?.x ?? 1.5e-2} ok`;\n' +
		'a === b ? .5 : (c >>>= 1); // comment\n' +
		'/* block\ncomment */ const #p = 42;';
	const toks = tokenize(src);
	assert.deepEqual(
		toks.map((t) => [t.kind, t.text, t.line]),
		[
			['n', 'const', false],
			['n', 're', false],
			['p', '=', false],
			['o', '/a\\/b[c/]/gi', false],
			['p', ';', false],
			['n', 'const', true],
			['n', 's', false],
			['p', '=', false],
			['t', '`hi ${', false],
			['n', 'obj', false],
			['p', '?.', false],
			['n', 'x', false],
			['p', '??', false],
			['o', '1.5e-2', false],
			['t', '} ok`', false],
			['p', ';', false],
			['n', 'a', true],
			['p', '===', false],
			['n', 'b', false],
			['p', '?', false],
			['o', '.5', false],
			['p', ':', false],
			['p', '(', false],
			['n', 'c', false],
			['p', '>>>=', false],
			['o', '1', false],
			['p', ')', false],
			['p', ';', false],
			['n', 'const', true],
			['n', '#p', false],
			['p', '=', false],
			['o', '42', false],
			['p', ';', false],
		],
	);
	for (const t of toks) {
		assert.equal(src.slice(t.start, t.end), t.text);
	}
});
