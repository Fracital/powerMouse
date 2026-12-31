import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRewritesHelpers() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/server/rewrites.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('rewrites getMime and withRefreshMeta handle parameters, casing, and HTML escaping', async () => {
	const { getMime, withRefreshMeta } = await loadRewritesHelpers();

	assert.equal(getMime('Text/JavaScript; charset=utf-8'), 'text/javascript');
	assert.equal(getMime('  application/javascript  '), 'application/javascript');
	assert.equal(getMime(''), '');

	const html = withRefreshMeta(
		'<!doctype html><html></html>',
		'0;url=https://a.example/?x=1&y="2"<script>',
	);
	assert.ok(
		html.includes(
			'content="0;url=https://a.example/?x=1&amp;y=&quot;2&quot;&lt;script>"',
		),
	);
	assert.ok(html.startsWith('<!doctype html><meta http-equiv="refresh"'));
});

test('rewrites.ts has no dangling REFRESH_LT_RE or mimeTypeOf references', () => {
	const source = fs.readFileSync(
		path.resolve('src/server/rewrites.ts'),
		'utf8',
	);
	assert.equal(/\bREFRESH_LT_RE\b/.test(source), false);
	assert.equal(/\bmimeTypeOf\b/.test(source), false);
});
