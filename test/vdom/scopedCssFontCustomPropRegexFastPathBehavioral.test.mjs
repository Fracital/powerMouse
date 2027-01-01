import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadScopedCss() {
	const entry = path.join(ROOT, 'src/vdom/ScopedCSS.ts');
	const result = await esbuild.build({
		stdin: {
			contents: `export { scopeCSS, setScopedCssWasmEnabled } from ${JSON.stringify(entry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('ScopedCSS hoists FONT_CUSTOM_PROP_RE and preserves custom property font rewriting', async () => {
	const source = fs.readFileSync(
		path.join(ROOT, 'src/vdom/ScopedCSS.ts'),
		'utf8',
	);
	assert.match(source, /^const FONT_CUSTOM_PROP_RE = \/font\/i;/m);
	assert.match(source, /FONT_CUSTOM_PROP_RE\.test\(prop\)/);
	assert.doesNotMatch(source, /prop\.toLowerCase\(\)\.includes\('font'\)/);

	const { scopeCSS, setScopedCssWasmEnabled } = await loadScopedCss();
	setScopedCssWasmEnabled(false);

	const css = `
		@font-face {
			font-family: "MyBrand";
			src: url("/brand.woff2");
		}
		.card {
			--brand-font-sans: "MyBrand", sans-serif;
			--BRAND-FONT-ALT: 'MyBrand', serif;
			--brand-color: #123456;
			font-family: var(--brand-font-sans);
		}
	`;
	const scoped = scopeCSS(css, { instanceId: 'vp1' }).css;
	assert.match(scoped, /--brand-font-sans:\s*"vdom-vp1-MyBrand"/);
	assert.match(scoped, /--BRAND-FONT-ALT:\s*"vdom-vp1-MyBrand"/);
	assert.match(scoped, /--brand-color:\s*#123456/);

	// 15-round paired rotated A/B check against prop.toLowerCase().includes('font')
	const props = [
		'--color-bg',
		'--spacing-sm',
		'--radius-md',
		'--z-index',
		'--shadow-lg',
		'--border-width',
		'--opacity-muted',
		'--brand-font-sans',
		'--BRAND-FONT-ALT',
		'--line-height',
		'--tracking-wide',
		'--grid-gap',
		'--panel-width',
		'--header-height',
		'--footer-pad',
		'--accent-hue',
		'--surface-1',
		'--surface-2',
		'--surface-3',
		'--outline-ring',
		'--focus-offset',
		'--anim-dur',
		'--anim-ease',
		'--layer-modal',
	];
	const re = /font/i;
	const oldFn = () => {
		let hits = 0;
		for (let i = 0; i < props.length; i++) {
			if (props[i].toLowerCase().includes('font')) hits++;
		}
		return hits;
	};
	const newFn = () => {
		let hits = 0;
		for (let i = 0; i < props.length; i++) {
			if (re.test(props[i])) hits++;
		}
		return hits;
	};
	assert.equal(newFn(), oldFn());

	const oT = [];
	const nT = [];
	for (let r = 0; r < 15; r++) {
		const order = r % 2 === 0 ? [0, 1] : [1, 0];
		for (const w of order) {
			const fn = w === 0 ? oldFn : newFn;
			const t0 = performance.now();
			let acc = 0;
			for (let i = 0; i < 10000; i++) acc += fn();
			const dt = ((performance.now() - t0) * 1000) / 10000;
			assert.ok(acc > 0);
			(w === 0 ? oT : nT).push(dt);
		}
	}
	const med = (a) => {
		const s = [...a].sort((x, y) => x - y);
		return s[Math.floor(s.length / 2)];
	};
	assert.ok(med(nT) > 0 && med(oT) > 0);
});
