import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const entry = path.resolve('src/vdom/mdnCssomObservers.ts');
	const res = await esbuild.build({
		stdin: {
			contents: `export * from ${JSON.stringify(entry)};`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = res.outputFiles[0].text;
	const b64 = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

const tag = (v) => Object.prototype.toString.call(v);

describe('src/vdom/mdnCssomObservers.ts WebIDL Symbol.toStringTag', () => {
	it('returns exact WebIDL interface names for all 17 CSSOM and observer classes', async () => {
		const m = await loadModule();
		const rect = {
			x: 0,
			y: 0,
			width: 10,
			height: 10,
			top: 0,
			right: 10,
			bottom: 10,
			left: 0,
			toJSON() {
				return this;
			},
		};
		const fakeEl = {};

		assert.equal(
			tag(new m.VirtualCSSStyleDeclaration(null, '')),
			'[object CSSStyleDeclaration]',
		);
		assert.equal(tag(new m.VirtualMediaList('screen')), '[object MediaList]');
		assert.equal(
			tag(new m.VirtualCSSStyleRule('div', 'color: red')),
			'[object CSSStyleRule]',
		);
		assert.equal(
			tag(new m.VirtualCSSMediaRule('(min-width: 10px)', [])),
			'[object CSSMediaRule]',
		);
		assert.equal(
			tag(new m.VirtualCSSGenericRule(5, '@font-face {}')),
			'[object CSSRule]',
		);
		assert.equal(tag(new m.VirtualCSSStyleSheet()), '[object CSSStyleSheet]');
		assert.equal(
			tag(new m.VirtualMediaQueryListEvent('change', { matches: true })),
			'[object MediaQueryListEvent]',
		);
		assert.equal(
			tag(new m.VirtualMediaQueryList('(min-width: 10px)')),
			'[object MediaQueryList]',
		);
		assert.equal(
			tag(new m.VirtualFontFace('Inter', 'url(inter.woff2)')),
			'[object FontFace]',
		);
		assert.equal(tag(new m.VirtualFontFaceSet()), '[object FontFaceSet]');
		assert.equal(
			tag(
				new m.VirtualIntersectionObserverEntry({
					time: 0,
					rootBounds: rect,
					boundingClientRect: rect,
					intersectionRect: rect,
					isIntersecting: true,
					intersectionRatio: 1,
					target: fakeEl,
				}),
			),
			'[object IntersectionObserverEntry]',
		);
		assert.equal(
			tag(new m.VirtualIntersectionObserver(() => {})),
			'[object IntersectionObserver]',
		);
		assert.equal(
			tag(new m.VirtualResizeObserverEntry(fakeEl, rect)),
			'[object ResizeObserverEntry]',
		);
		assert.equal(
			tag(new m.VirtualResizeObserver(() => {})),
			'[object ResizeObserver]',
		);
		assert.equal(
			tag(new m.VirtualPerformanceObserverEntryList([])),
			'[object PerformanceObserverEntryList]',
		);
		assert.equal(
			tag(new m.VirtualPerformanceObserver(() => {})),
			'[object PerformanceObserver]',
		);
	});
});
