import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const built = esbuild.buildSync({
	entryPoints: [path.resolve('src/vdom/ScopedCSS.ts')],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { scopeCSS, setScopedCssWasmEnabled } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('scopeCSS URL_OR_ESC_RE guard skips resolver on non-URL funcs while rewriting all URL forms', () => {
	setScopedCssWasmEnabled(false);
	const seen = [];
	const css = [
		'.a { color: rgb(1, 2, 3); width: calc(100% - 8px); background: var(--tw-bg, rgba(0,0,0,0.1)); }',
		'.b { background-image: url("plain.png"); }',
		'.c { background-image: image-set("imgset.png" 1x); }',
		'.d { background-image: -webkit-image-set("wk.png" 1x); }',
		'.e { background-image: \\75 rl("esc.png"); }',
	].join('\n');

	const res = scopeCSS(css, {
		instanceId: 'g1',
		baseUrl: 'https://example.test/css/app.css',
		namespaceCustomProps: true,
		resolveUrl: (u) => {
			seen.push(u);
			return `https://proxy.test/${u}`;
		},
	});

	assert.deepEqual(seen, ['plain.png', 'imgset.png', 'wk.png', 'esc.png']);
	assert.ok(res.css.includes('var(--vdom-g1-tw-bg, rgba(0,0,0,0.1))'));
	assert.ok(res.css.includes('https://proxy.test/plain.png'));
	assert.ok(res.css.includes('https://proxy.test/imgset.png'));
	assert.ok(res.css.includes('https://proxy.test/wk.png'));
	assert.ok(res.css.includes('https://proxy.test/esc.png'));
});
