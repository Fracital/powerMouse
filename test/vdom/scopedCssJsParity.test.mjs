import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

test('ScopedCSS JS fallback matches scopedCss.wasm on all 8 parity cases', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'stomp-scoped-css-parity-'));
	const out = join(dir, 'bundle.mjs');
	const cwd = process.cwd();
	try {
		await build({
			stdin: {
				contents: `export { scopeCSS, setScopedCssWasmEnabled } from ${JSON.stringify(join(cwd, 'src/vdom/ScopedCSS.ts'))};`,
				resolveDir: cwd,
				loader: 'ts',
			},
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: out,
		});
		const mod = await import(pathToFileURL(out).href);
		mod.setScopedCssWasmEnabled(false);

		const cases = [
			[
				'sel_nth_of_html',
				'li:nth-child(2n+1 of html) { color: red; }',
				'li:nth-child(2n+1 of div:where(.vdom-html)) { color: red; }',
			],
			[
				'sel_nth_of_root',
				'li:nth-child(odd of :root) { color: blue; }',
				'li:nth-child(odd of .vdom-html) { color: blue; }',
			],
			[
				'kf_quoted_space',
				'@keyframes "fade in" { from { opacity: 0; } } .x { animation: "fade in" 1s; }',
				'@keyframes "vdom-p-fade in" { from { opacity: 0; } }\n.x { animation: "vdom-p-fade in" 1s; }',
			],
			[
				'kf_quoted_comma',
				'@keyframes "a,b" { from { opacity: 0; } } .x { animation: "a,b" 1s; }',
				'@keyframes "vdom-p-a,b" { from { opacity: 0; } }\n.x { animation: "vdom-p-a,b" 1s; }',
			],
			[
				'kf_quoted_paren',
				'@keyframes "c(d)" { from { opacity: 0; } } .x { animation: "c(d)" 1s; }',
				'@keyframes "vdom-p-c(d)" { from { opacity: 0; } }\n.x { animation: "vdom-p-c(d)" 1s; }',
			],
			[
				'kf_escaped_space',
				'@keyframes fade\\ in { from { opacity: 0; } } .x { animation: fade\\ in 1s; }',
				'@keyframes vdom-p-fade\\ in { from { opacity: 0; } }\n.x { animation: vdom-p-fade\\ in 1s; }',
			],
			[
				'ff_shorthand',
				'@font-face { font-family: "My Font"; src: url(f.woff2) format("woff2"); } .x { font: 400 16px/1.5 "My Font", serif; }',
				'@font-face { font-family: "vdom-p-My Font"; src: url("https://example.com/f.woff2") format("woff2"); }\n.x { font: 400 16px/1.5 "vdom-p-My Font", serif; }',
			],
			[
				'theme_no_prelude',
				'@theme { --color-brand: #f0a; } .b { color: var(--color-brand); }',
				'@theme { --color-brand: #f0a; }\n.b { color: var(--color-brand); }',
			],
		];
		for (const [name, css, expected] of cases) {
			const got = mod.scopeCSS(css, {
				instanceId: 'p',
				baseUrl: 'https://example.com/',
			}).css;
			assert.equal(got, expected, name);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
