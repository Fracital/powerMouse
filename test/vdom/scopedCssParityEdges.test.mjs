import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const cssBundlePath = `${outDir}scoped-css-parity-edges-bundle.mjs`;

await esbuild.build({
	entryPoints: [`${root}src/vdom/ScopedCSS.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: cssBundlePath,
	logLevel: 'silent',
});

const { initScopedCssWasm, scopeCSS, setScopedCssWasmEnabled } = await import(
	pathToFileURL(cssBundlePath).href
);

const wasmReady = initScopedCssWasm(
	readFileSync(`${root}src/wasm/scopedCss.wasm`),
);
assert.equal(wasmReady, true, 'scopedCss.wasm should initialize cleanly');

const baseOpts = {
	instanceId: 'vp1',
	baseUrl: 'https://example.com/app/style.css',
	viewport: {
		width: 1280,
		height: 720,
		dpr: 2,
		colorScheme: 'dark',
		reducedMotion: false,
	},
	rewriteUrl: (u) => `https://proxy.test/${u}`,
};

function runBoth(css) {
	setScopedCssWasmEnabled(true);
	const wasm = scopeCSS(css, baseOpts);
	setScopedCssWasmEnabled(false);
	const js = scopeCSS(css, baseOpts);
	setScopedCssWasmEnabled(true);
	return { wasm, js };
}

function runWasm(css) {
	setScopedCssWasmEnabled(true);
	return scopeCSS(css, baseOpts);
}

describe('scopedCss.wasm vs ScopedCSS.ts edge-case parity', () => {
	const parityCases = [
		['tailwind layer order', '@layer theme, base, components, utilities;'],
		[
			'tailwind arbitrary calc selector',
			'@layer utilities { .w-\\[calc\\(100\\%-1rem\\)\\] { width: calc(100% - 1rem); } }',
		],
		[
			'postcss nested :has/:is/:where with html and body',
			'.card { &:has(> :is(html, :where(body))) { color: red; } }',
		],
		['nested @starting-style', '.dialog { @starting-style { opacity: 0; } }'],
		[
			'@supports with and/not/or and escaped selector()',
			'@supports (display: grid) and (not (display: masonry) or selector(:has(> .a\\:b))) { .g { display: grid; } }',
		],
		[
			'@media comma with print',
			'@media print, (min-width: 800px) { .a { color: black; } }',
		],
		['@media empty prelude', '@media { .a { color: green; } }'],
		[
			'@media range comparison true',
			'@media (width >= 600px) { .a { display: block; } }',
		],
		[
			'@media range comparison false',
			'@media (width < 600px) { .a { display: none; } }',
		],
		[
			'url() with unescaped spaces',
			'.a { background: url(images/my file.png); }',
		],
		[
			'url() with quoted spaces',
			'.a { background: url("images/my file.png"); }',
		],
		[
			'url() with quoted parentheses',
			'.a { background: url("images/a(1).png"); }',
		],
		[
			'url() with data:image/svg+xml',
			'.a { background: url("data:image/svg+xml,%3Csvg%3E%3C/svg%3E"); }',
		],
		['url() with fragment identifier', '.a { filter: url(#blur-filter); }'],
		[
			'custom property with escaped colon',
			':root { --foo\\:bar: 1; } .a { z-index: var(--foo\\:bar); }',
		],
	];

	for (const [name, css] of parityCases) {
		test(`WASM and JS match: ${name}`, () => {
			const { wasm, js } = runBoth(css);
			assert.deepEqual(wasm, js);
		});
	}

	test('scopedCss.wasm handles nth-child(... of html/:root)', () => {
		// In this detached worktree, ScopedCSS.ts lacks the origin/master 0c604fee
		// fix for "of html" / "of :root", so assert the wasm output directly.
		const ofHtml = runWasm('li:nth-child(2n+1 of html) { color: red; }');
		assert.equal(
			ofHtml.css,
			'li:nth-child(2n+1 of div:where(.vdom-html)) { color: red; }',
		);
		const ofRoot = runWasm('li:nth-child(odd of :root) { color: blue; }');
		assert.equal(
			ofRoot.css,
			'li:nth-child(odd of .vdom-html) { color: blue; }',
		);
	});

	test('scopedCss.wasm emits single space for @theme and preserves quoted keyframes', () => {
		// W60 and W49 fixes live in rust/scoped_css; assert wasm output directly.
		const theme = runWasm('@theme { --color-brand: #0055ff; }');
		assert.equal(theme.css, '@theme { --color-brand: #0055ff; }');

		const kf = runWasm(
			'@keyframes "fade in" { from { opacity: 0; } to { opacity: 1; } } .a { animation: "fade in" 1s ease; }',
		);
		assert.equal(
			kf.css,
			'@keyframes "vdom-vp1-fade in" { from { opacity: 0; } to { opacity: 1; } }\n.a { animation: "vdom-vp1-fade in" 1s ease; }',
		);
	});
});
