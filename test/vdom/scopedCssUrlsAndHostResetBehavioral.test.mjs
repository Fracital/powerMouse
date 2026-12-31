import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				buildHostResetCSS,
				rewriteCssUrls,
			} from './src/vdom/ScopedCSS.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { buildHostResetCSS, rewriteCssUrls } = mod;

describe('src/vdom/ScopedCSS.ts URL rewriting and buildHostResetCSS behavioral', () => {
	test('rewriteCssUrls resolves relative URLs, image-set entries, custom resolver, and preserves data/fragment', () => {
		assert.equal(rewriteCssUrls('1px solid #fff'), '1px solid #fff');
		assert.equal(
			rewriteCssUrls('url(../img/bg.png)', 'https://example.test/css/app.css'),
			'url("https://example.test/img/bg.png")',
		);
		assert.equal(
			rewriteCssUrls(
				'url(data:image/png;base64,AAAA)',
				'https://example.test/',
			),
			'url("data:image/png;base64,AAAA")',
		);
		assert.equal(
			rewriteCssUrls('url(#clip)', 'https://example.test/page'),
			'url("#clip")',
		);
		assert.equal(
			rewriteCssUrls(
				'image-set("a.png" 1x, url(b.png) 2x)',
				'https://example.test/dir/',
			),
			'image-set("https://example.test/dir/a.png" 1x, url("https://example.test/dir/b.png") 2x)',
		);
		assert.equal(
			rewriteCssUrls(
				'url(raw.svg)',
				'https://base.test/',
				(raw, base) => `${base}custom/${raw}`,
			),
			'url("https://base.test/custom/raw.svg")',
		);
	});

	test('buildHostResetCSS emits defaults and honors custom class names and colorScheme', () => {
		const def = buildHostResetCSS();
		assert.equal(def.includes('color-scheme: light;'), true);
		assert.equal(def.includes('.stomp-root-container'), true);
		assert.equal(def.includes('@layer stomp-reset {'), true);
		assert.equal(def.includes('.vdom-html'), true);
		assert.equal(def.includes('.vdom-body'), true);
		assert.equal(
			def.includes(
				':where([hidden]:not([hidden="until-found" i])) { display: none; }',
			),
			true,
		);

		const custom = buildHostResetCSS({
			rootClass: 'vp',
			htmlClass: 'h-cls',
			bodyClass: 'b-cls',
			colorScheme: 'dark',
		});
		assert.equal(custom.includes('color-scheme: dark;'), true);
		assert.equal(custom.includes('.vp-container'), true);
		assert.equal(custom.includes('.h-cls'), true);
		assert.equal(custom.includes('.b-cls'), true);
	});
});
