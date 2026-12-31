import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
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

const { VirtualDocument } = mod;

describe('src/vdom/VirtualDOM.ts CSS declaration splitting, !important, and geometry parsing behavioral', () => {
	test('style.cssText preserves semicolons in quotes/parens and parses !important accurately', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');
		el.style.cssText =
			'content: "a;b;c"; --esc: "x\\";y"; background-image: url(data:image/svg+xml;utf8,<svg></svg>); color: red !IMPORTANT ; --tag: ok !imp';

		assert.equal(el.style.getPropertyValue('content'), '"a;b;c"');
		assert.equal(el.style.getPropertyValue('--esc'), '"x\\";y"');
		assert.equal(
			el.style.getPropertyValue('background-image'),
			'url(data:image/svg+xml;utf8,<svg></svg>)',
		);
		assert.equal(el.style.getPropertyValue('color'), 'red');
		assert.equal(el.style.getPropertyPriority('color'), 'important');
		assert.equal(el.style.getPropertyValue('--tag'), 'ok !imp');
		assert.equal(el.style.getPropertyPriority('--tag'), '');
	});

	test('same-tick inline geometry and image attribute dimensions handle valid, negative, and invalid inputs', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');

		el.style.width = '120px';
		el.style.height = '40.5';
		el.style.left = '-15px';
		el.style.top = '0';
		let rect = el.getBoundingClientRect();
		assert.equal(rect.width, 120);
		assert.equal(rect.height, 40.5);
		assert.equal(rect.left, -15);
		assert.equal(rect.top, 0);

		// Width/height clamp negatives to 0; invalid units leave geometry unset.
		el.style.width = '-20px';
		el.style.height = '50%';
		rect = el.getBoundingClientRect();
		assert.equal(rect.width, 0);
		assert.equal(rect.height, 0);

		for (const bad of ['px', '-', 'auto', '12..3px']) {
			el.style.left = bad;
			assert.equal(el._inlineGeom?.left, undefined);
		}

		// parseAttrDimension truncates positive floats and ignores negative/blank/non-finite strings.
		const img = doc.createElement('img');
		img.setAttribute('width', '42.9');
		img.setAttribute('height', '19.1');
		assert.equal(img.getBoundingClientRect().width, 42);
		assert.equal(img.getBoundingClientRect().height, 19);

		img.setAttribute('width', '-5');
		assert.equal(img.getBoundingClientRect().width, 0);
		img.setAttribute('width', '   ');
		assert.equal(img.getBoundingClientRect().width, 0);
		img.setAttribute('width', 'Infinity');
		assert.equal(img.getBoundingClientRect().width, 0);
	});
});
