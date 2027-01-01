import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadHasAsciiCharset() {
	const src = fs.readFileSync('src/server/charset.ts', 'utf8');
	const start = src.indexOf('function hasAsciiCharset(');
	const end = src.indexOf('/** the label the HTML parser');
	assert.ok(start !== -1 && end > start);
	const snippet = `export ${src.slice(start, end)}`;
	const result = await esbuild.build({
		stdin: {
			contents: snippet,
			loader: 'ts',
			resolveDir: process.cwd(),
		},
		bundle: false,
		format: 'esm',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return (await import(url)).hasAsciiCharset;
}

test('hasAsciiCharset matches case-insensitively and respects end bound', async () => {
	const hasAsciiCharset = await loadHasAsciiCharset();
	const enc = new TextEncoder();

	const samples = [
		['', 0, false],
		['charse', 6, false],
		['charset', 7, true],
		['CHARSET', 7, true],
		['ChArSeT', 7, true],
		['<meta cHaRsEt="utf-8">', 22, true],
		['<meta cHaRsEt="utf-8">', 12, false],
		['ccccharset', 10, true],
		['CCCCHARSET', 10, true],
		['<html>' + 'a'.repeat(1024) + 'charset</html>', 1024, false],
		['<html>' + 'a'.repeat(1024) + 'charset</html>', 1044, true],
	];
	for (const [text, end, expected] of samples) {
		const bytes = enc.encode(text);
		assert.equal(hasAsciiCharset(bytes, end), expected, `${text} (${end})`);
	}
});
