import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadScopedCss() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { scopeCSS, clearScopedCSSCache } from './src/vdom/ScopedCSS.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('scopeCSS emitDecls ConsString accumulator and light-dark gate preserve declarations, !important, and light-dark media tracking', async () => {
	const { clearScopedCSSCache, scopeCSS } = await loadScopedCss();
	clearScopedCSSCache();

	const css = [
		'.card { color: red; background: rgb(1, 2, 3); padding: 8px !important; margin: calc(4px + 2px); }',
		'.empty {}',
		'.single { display: block; }',
		'.themed { color: light-dark(#000, #fff); }',
	].join('\n');

	const light = scopeCSS(css, {
		instanceId: 'inst1',
		mediaEnv: { colorScheme: 'light' },
	});
	assert.equal(light.hasMediaRules, true);
	assert.match(
		light.css,
		/color:\s*red;\s*background:\s*rgb\(1,\s*2,\s*3\);\s*padding:\s*8px !important;\s*margin:\s*calc\(4px \+ 2px\);/,
	);
	assert.match(light.css, /display:\s*block;/);
	assert.match(light.css, /light-dark\(#000,\s*#fff\)/);

	clearScopedCSSCache();
	const plain = scopeCSS(
		'.box { width: calc(10px + 2px); height: var(--h); }',
		{ instanceId: 'inst2' },
	);
	assert.equal(plain.hasMediaRules, false);
	assert.match(
		plain.css,
		/width:\s*calc\(10px \+ 2px\);\s*height:\s*var\(--h\);/,
	);
});
