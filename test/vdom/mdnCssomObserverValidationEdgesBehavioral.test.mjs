import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualFontFace,
				VirtualFontFaceSet,
				VirtualIntersectionObserver,
				VirtualMediaQueryList,
				VirtualResizeObserver,
			} from './src/vdom/mdnCssomObservers.ts';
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

const {
	VirtualFontFace,
	VirtualFontFaceSet,
	VirtualIntersectionObserver,
	VirtualMediaQueryList,
	VirtualResizeObserver,
} = mod;

describe('src/vdom/mdnCssomObservers.ts observer validation edge cases behavioral', () => {
	test('VirtualIntersectionObserver rejects unitless rootMargin and NaN threshold and expands 1/3-value rootMargin', () => {
		assert.throws(
			() => new VirtualIntersectionObserver(() => {}, { rootMargin: '0' }),
			{ name: 'SyntaxError' },
		);
		assert.throws(
			() => new VirtualIntersectionObserver(() => {}, { rootMargin: '10' }),
			{ name: 'SyntaxError' },
		);
		assert.throws(
			() =>
				new VirtualIntersectionObserver(() => {}, { threshold: [Number.NaN] }),
			RangeError,
		);

		const one = new VirtualIntersectionObserver(() => {}, {
			rootMargin: '10px',
		});
		assert.equal(one.rootMargin, '10px 10px 10px 10px');

		const three = new VirtualIntersectionObserver(() => {}, {
			rootMargin: '10px 20px 30px',
		});
		assert.equal(three.rootMargin, '10px 20px 30px 20px');
	});

	test('VirtualResizeObserver, VirtualFontFace/Set, and VirtualMediaQueryList edge defaults', async () => {
		const ro = new VirtualResizeObserver(() => {});
		ro.disconnect();

		const ff = new VirtualFontFace('Demo', 'url(/demo.woff2)', {
			style: 'normal',
			weight: '400',
			stretch: 'condensed',
			unicodeRange: 'U+0020-007F',
		});
		assert.equal(ff.stretch, 'condensed');
		assert.equal(ff.unicodeRange, 'U+0020-007F');
		assert.equal(ff.status, 'unloaded');

		const set = new VirtualFontFaceSet();
		set.add(ff);
		assert.equal(set.has(ff), true);
		assert.equal(set.size, 1);
		assert.equal((await ff.load()).status, 'loaded');
		assert.equal(set.delete(ff), true);
		assert.equal(set.size, 0);

		const mql = new VirtualMediaQueryList('(max-width: 500px)', {
			width: 400,
			height: 800,
			colorScheme: 'dark',
			mediaType: 'screen',
		});
		assert.equal(mql.media, '(max-width: 500px)');
		assert.equal(mql.matches, true);
	});
});
