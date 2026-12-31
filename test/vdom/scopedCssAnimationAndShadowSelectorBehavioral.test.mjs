import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				remapShadowRootSelector,
				rewriteAnimationValue,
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

const { remapShadowRootSelector, rewriteAnimationValue } = mod;

describe('src/vdom/ScopedCSS.ts animation rewrite and shadow selector remap behavioral', () => {
	test('rewriteAnimationValue maps comma-separated keyframe names while preserving easing functions and keywords', () => {
		const empty = new Map();
		assert.equal(rewriteAnimationValue('fade 1s ease', empty), 'fade 1s ease');

		const map = new Map([
			['fade', 'vdom_fade'],
			['slide', 'vdom_slide'],
		]);
		assert.equal(
			rewriteAnimationValue(
				'1s cubic-bezier(0.4, 0, 0.2, 1) infinite fade, 2s steps(4, end) "slide" both',
				map,
			),
			'1s cubic-bezier(0.4, 0, 0.2, 1) infinite vdom_fade, 2s steps(4, end) vdom_slide both',
		);
		assert.equal(
			rewriteAnimationValue('unknown 1s ease', map),
			'unknown 1s ease',
		);
	});

	test('remapShadowRootSelector keeps :host and ::slotted intact and remaps :host-context()', () => {
		assert.equal(
			remapShadowRootSelector(':host(.open) ::slotted(div)'),
			':host(.open) ::slotted(div)',
		);
		assert.equal(
			remapShadowRootSelector('html body [data-body="html"] .item'),
			'html body [data-body="html"] .item',
		);
		assert.equal(
			remapShadowRootSelector(':host-context(html.dark body) .item'),
			':host-context(div:where(.vdom-html).dark div:where(.vdom-body)) .item',
		);
		assert.equal(
			remapShadowRootSelector(':host-context([data-body="html"]) .item'),
			':host-context([data-body="html"]) .item',
		);
	});
});
