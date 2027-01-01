import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();
const enc = (s) => new TextEncoder().encode(s);

async function loadModule(rel) {
	const entry = path.join(ROOT, rel);
	const result = await esbuild.build({
		stdin: {
			contents: `export * from ${JSON.stringify(entry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('src/server/charset.ts sniffCharset handles abrupt empty comments and --!> close (E2645)', async () => {
	const { sniffCharset } = await loadModule('src/server/charset.ts');

	assert.equal(
		sniffCharset(enc('<!--><meta charset="shift_jis"><!-->'), null),
		'shift_jis',
	);
	assert.equal(
		sniffCharset(enc('<!---><meta charset="windows-1252">'), null),
		'windows-1252',
	);
	assert.equal(
		sniffCharset(enc('<!--x--!><meta charset="euc-jp">'), null),
		'euc-jp',
	);
	assert.equal(
		sniffCharset(enc('<!-- a --!><meta charset="iso-8859-1"><!-- b -->'), null),
		'iso-8859-1',
	);
	// Normal comment still hides commented-out meta charset
	assert.equal(
		sniffCharset(enc('<!-- <meta charset="shift_jis"> -->'), null),
		null,
	);
});

test('src/server/orb.ts orbSniff handles abrupt empty comments and --!> close (E2645)', async () => {
	const { orbSniff } = await loadModule('src/server/orb.ts');
	const htmlHeaders = new Headers({ 'content-type': 'text/html' });

	assert.equal(
		orbSniff(htmlHeaders, 200, enc('<!--><html><body>hi</body></html>')),
		true,
	);
	assert.equal(
		orbSniff(htmlHeaders, 200, enc('<!---><html><body>hi</body></html>')),
		true,
	);
	assert.equal(
		orbSniff(htmlHeaders, 200, enc('<!--x--!><html><body>hi</body></html>')),
		true,
	);
	assert.equal(
		orbSniff(
			htmlHeaders,
			200,
			enc('<!-- a --!><html><body>hi</body></html><!-- b -->'),
		),
		true,
	);
	// Unclosed comment before HTML stays non-sniffed
	assert.equal(
		orbSniff(htmlHeaders, 200, enc('<!-- <html><body>hi</body></html>')),
		false,
	);
});
