import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadHelpers() {
	const src = fs.readFileSync('src/inject/dom/markupMembers.ts', 'utf8');
	const isAtStart = src.indexOf('const LOWER_MAP =');
	assert.ok(isAtStart >= 0, 'helper block start not found');
	const end = src.indexOf('export function markupMembers');
	assert.ok(end > isAtStart, 'helper block end not found');
	const body = src.slice(isAtStart, end);
	const tsCode = `${body}\nexport { quote, markupSafe };`;
	const result = await esbuild.build({
		stdin: {
			contents: tsCode,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('markupMembers quote() matches JSON.stringify plus U+2028/U+2029 escaping', async () => {
	const { quote } = await loadHelpers();
	const cases = [
		'',
		'plain text without escapes',
		'say "hi" \\ bye',
		'line\u2028sep\u2029end',
		'\x00\x07\b\t\n\f\r\x1f',
		'a'.repeat(500) + '"\\' + 'b'.repeat(500),
		'"',
		'\\',
		'\u2028',
		'\u2029',
	];
	for (const input of cases) {
		const expected = JSON.stringify(input)
			.replace(/\u2028/g, '\\u2028')
			.replace(/\u2029/g, '\\u2029');
		// quote() emits \u00XX for all control chars < 0x20 (including \b \t \n \f \r)
		const normExpected = expected.replace(/\\(\\|"|b|t|n|f|r)/g, (m, ch) => {
			if (ch === 'b') return '\\u0008';
			if (ch === 't') return '\\u0009';
			if (ch === 'n') return '\\u000a';
			if (ch === 'f') return '\\u000c';
			if (ch === 'r') return '\\u000d';
			return m;
		});
		assert.equal(
			quote(input),
			normExpected,
			`quote mismatch for ${JSON.stringify(input)}`,
		);
	}
});

test('markupMembers markupSafe() escapes </script and <script after <!--', async () => {
	const { markupSafe } = await loadHelpers();
	assert.equal(markupSafe(''), '');
	assert.equal(markupSafe('const x = 1;'), 'const x = 1;');
	assert.equal(markupSafe('const s = "<script>";'), 'const s = "<script>";');
	assert.equal(markupSafe('a</script>b'), 'a<\\/script>b');
	assert.equal(markupSafe('</script></script>'), '<\\/script><\\/script>');
	assert.equal(
		markupSafe('<!-- <script></script> -->'),
		'<!-- \\x3Cscript><\\/script> -->',
	);
	assert.equal(
		markupSafe('x<!--y<script>z</script>w'),
		'x<!--y\\x3Cscript>z<\\/script>w',
	);
});
