import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { computeSpecificity } from './src/vdom/SelectorEngine.ts';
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

const { VirtualDocument, computeSpecificity } = mod;

describe('src/vdom/SelectorEngine.ts forgiving :is() and :where() behavioral', () => {
	test('drops invalid branches in :is() and :where(), keeps strict SyntaxError for :not()', () => {
		const doc = new VirtualDocument();
		const div = doc.createElement('div');
		div.setAttribute('class', 'item');

		assert.equal(div.matches(':is(div, :unknown-pseudo)'), true);
		assert.equal(div.matches(':where(div, :unknown-pseudo)'), true);
		assert.equal(div.matches(':is(:unknown-pseudo, .item)'), true);
		assert.equal(div.matches(':is(:unknown-pseudo)'), false);
		assert.equal(div.matches(':where(:unknown-pseudo)'), false);
		assert.equal(div.matches(':is()'), false);
		assert.equal(div.matches(':where()'), false);

		assert.deepEqual(computeSpecificity(':is(#a, :unknown-pseudo)'), [1, 0, 0]);
		assert.deepEqual(
			computeSpecificity(':where(#a, :unknown-pseudo)'),
			[0, 0, 0],
		);

		assert.throws(() => div.matches(':not(:unknown-pseudo)'), SyntaxError);
		assert.throws(() => div.matches(':not(div, :unknown-pseudo)'), SyntaxError);
	});
});
