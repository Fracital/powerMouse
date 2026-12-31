import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `export { parseCssColor } from './src/vdom/mdnCanvasGraphics.ts';`,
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

const { parseCssColor } = mod;

describe('src/vdom/mdnCanvasGraphics.ts parseCssColor behavioral', () => {
	test('parses named colors, hex lengths 3/4/6/8, and rgb/rgba syntaxes', () => {
		assert.deepEqual(parseCssColor('  ReD  '), { r: 255, g: 0, b: 0, a: 1 });
		assert.deepEqual(parseCssColor('#0f8'), { r: 0, g: 255, b: 136, a: 1 });
		const hex4 = parseCssColor('#0f80');
		assert.equal(hex4.r, 0);
		assert.equal(hex4.g, 255);
		assert.equal(hex4.b, 136);
		assert.equal(hex4.a, 0);
		assert.deepEqual(parseCssColor('#112233'), { r: 17, g: 34, b: 51, a: 1 });
		const hex8 = parseCssColor('#112233ff');
		assert.deepEqual(hex8, { r: 17, g: 34, b: 51, a: 1 });

		assert.deepEqual(parseCssColor('rgb(10, 20, 30)'), {
			r: 10,
			g: 20,
			b: 30,
			a: 1,
		});
		assert.deepEqual(parseCssColor('rgba(10, 20, 30, 0.5)'), {
			r: 10,
			g: 20,
			b: 30,
			a: 0.5,
		});
		assert.deepEqual(parseCssColor('rgb(10 20 30 / 0.25)'), {
			r: 10,
			g: 20,
			b: 30,
			a: 0.25,
		});
	});

	test('returns null on empty, malformed hex, and invalid rgb inputs', () => {
		assert.equal(parseCssColor(''), null);
		assert.equal(parseCssColor('   '), null);
		assert.equal(parseCssColor('#12'), null);
		assert.equal(parseCssColor('#12345'), null);
		assert.equal(parseCssColor('#zzzzzz'), null);
		assert.equal(parseCssColor('rgb(1, 2)'), null);
		assert.equal(parseCssColor('rgb(1, 2, 3, 4, 5)'), null);
		assert.equal(parseCssColor('not-a-color'), null);
	});
});
