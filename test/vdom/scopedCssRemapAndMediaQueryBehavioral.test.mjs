import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadScopedCSS() {
	const built = await esbuild.build({
		stdin: {
			contents: `export {
				evaluateMediaQuery,
				scopeCSS,
			} from './src/vdom/ScopedCSS.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('scopeCSS remaps :root, html body > div, and namespaces @keyframes', async () => {
	const { scopeCSS } = await loadScopedCSS();
	const css = `
		:root { --accent: #f00; }
		html body > div { color: var(--accent); animation: spin 1s linear; }
		@keyframes spin { from { opacity: 0; } to { opacity: 1; } }
	`;
	const res = scopeCSS(css, { sheetId: 's1', instanceId: 'i1' });
	assert.ok(
		res.css.includes('.vdom-html'),
		`expected .vdom-html in ${res.css}`,
	);
	assert.ok(
		res.css.includes('div:where(.vdom-html)') &&
			res.css.includes('div:where(.vdom-body)'),
		`expected html/body scoping in ${res.css}`,
	);
	assert.ok(
		res.css.includes('@keyframes vdom-i1-spin'),
		`expected namespaced keyframes in ${res.css}`,
	);
	assert.ok(
		res.css.includes('vdom-i1-spin 1s linear'),
		`expected namespaced animation reference in ${res.css}`,
	);
});

test('evaluateMediaQuery evaluates min-width queries against viewport dimensions', async () => {
	const { evaluateMediaQuery } = await loadScopedCSS();
	const vp = { width: 200, height: 200 };
	assert.equal(evaluateMediaQuery('(min-width: 100px)', vp), true);
	assert.equal(evaluateMediaQuery('(min-width: 300px)', vp), false);
});
