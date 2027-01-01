import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadScopedCss() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { scopeCSS } from './src/vdom/ScopedCSS.ts';`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('scopeCSS: emitRules ConsString preserves multi-rule, keyframes light-dark, media, and hoisted font-face output', async () => {
	const { scopeCSS } = await loadScopedCss();

	const css = [
		'.a { color: red; }',
		'@keyframes plain { from { opacity: 0; } to { opacity: 1; } }',
		'@media (min-width: 600px) { .b { display: block; } }',
		'@font-face { font-family: "MyFont"; src: url("https://cdn.example/f.woff2") format("woff2"); }',
		'@supports (display: grid) { .c { display: grid; } }',
	].join('\n');

	const res = scopeCSS(css, {
		instanceId: 's1',
		hoistFontFaces: true,
	});
	assert.equal(res.hasMediaRules, true);
	assert.match(res.fontFacesCss, /@font-face/);
	assert.equal(res.css.includes('@font-face'), false);
	const lines = res.css.split('\n');
	assert.ok(lines.length >= 4);
	assert.match(res.css, /@keyframes/);
	assert.match(res.css, /@media/);
	assert.match(res.css, /@supports/);

	// light-dark() inside @keyframes sets hasMediaRules=true
	const kfOnly = scopeCSS(
		'@keyframes glow { from { color: light-dark(black, white); } to { color: red; } }',
		{ instanceId: 's2' },
	);
	assert.equal(kfOnly.hasMediaRules, true);

	// plain @keyframes leaves hasMediaRules=false
	const plainKf = scopeCSS(
		'@keyframes fade { from { opacity: 0; } to { opacity: 1; } }',
		{ instanceId: 's3' },
	);
	assert.equal(plainKf.hasMediaRules, false);
});
