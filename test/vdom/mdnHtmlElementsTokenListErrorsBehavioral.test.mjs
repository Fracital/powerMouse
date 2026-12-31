import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualAttributeTokenList } from './src/vdom/mdnHtmlElements.ts';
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

const { VirtualAttributeTokenList, VirtualDocument } = mod;

describe('src/vdom/mdnHtmlElements.ts VirtualAttributeTokenList errors and replace dedup behavioral', () => {
	test('throws SyntaxError on empty token and InvalidCharacterError on ASCII whitespace', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('link');
		const list = new VirtualAttributeTokenList(el, 'rel');

		assert.throws(() => list.add(''), { name: 'SyntaxError' });
		assert.throws(() => list.remove(''), { name: 'SyntaxError' });
		assert.throws(() => list.toggle(''), { name: 'SyntaxError' });
		assert.throws(() => list.replace('', 'b'), { name: 'SyntaxError' });
		assert.throws(() => list.replace('a', ''), { name: 'SyntaxError' });

		assert.throws(() => list.add('a b'), { name: 'InvalidCharacterError' });
		assert.throws(() => list.remove('a\tb'), { name: 'InvalidCharacterError' });
		assert.throws(() => list.toggle('a\nb'), { name: 'InvalidCharacterError' });
		assert.throws(() => list.replace('a', 'b c'), {
			name: 'InvalidCharacterError',
		});
		assert.throws(() => list.replace('a\rb', 'c'), {
			name: 'InvalidCharacterError',
		});
	});

	test('replace deduplicates when newToken already exists', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('link');
		const list = new VirtualAttributeTokenList(el, 'rel');

		list.add('a', 'b', 'c');
		assert.equal(list.replace('a', 'b'), true);
		assert.equal(list.value, 'b c');
		assert.equal(list.length, 2);
		assert.equal(list.replace('missing', 'd'), false);
	});
});
