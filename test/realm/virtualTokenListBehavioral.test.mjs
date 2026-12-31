import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument, VirtualTokenList } from './src/vdom/VirtualDOM.ts';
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

const { VirtualDocument, VirtualTokenList } = mod;

describe('src/vdom/VirtualDOM.ts VirtualTokenList behavioral', () => {
	test('supports add/remove/toggle/replace and throws on empty or whitespace tokens', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');
		const list = new VirtualTokenList(el);

		assert.equal(list.length, 0);
		assert.equal(list.item(0), null);
		assert.equal(list.value, '');

		assert.throws(
			() => list.add(''),
			(err) => err?.name === 'SyntaxError',
		);
		assert.throws(
			() => list.add('bad token'),
			(err) => err?.name === 'InvalidCharacterError',
		);

		list.add('alpha', 'beta', 'alpha');
		assert.equal(list.length, 2);
		assert.equal(list.value, 'alpha beta');
		assert.equal(list.toString(), 'alpha beta');
		assert.equal(list.contains('beta'), true);
		assert.equal(list.item(1), 'beta');
		assert.equal(list.item(-1), null);

		assert.equal(list.toggle('beta'), false);
		assert.equal(list.contains('beta'), false);
		assert.equal(list.toggle('gamma', true), true);
		assert.equal(list.toggle('gamma', true), true);
		assert.equal(list.toggle('gamma', false), false);
		assert.equal(list.contains('gamma'), false);

		assert.equal(list.replace('missing', 'delta'), false);
		list.add('delta');
		assert.equal(list.replace('alpha', 'delta'), true);
		assert.deepEqual([...list], ['delta']);

		list.remove('delta');
		assert.equal(list.length, 0);
		assert.equal(el.hasAttribute('class'), false);
	});

	test('exposes Proxy index traps and iteration helpers', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');
		const list = new VirtualTokenList(el);
		list.value = '  one   two\tthree  ';

		assert.equal(list.length, 3);
		assert.equal(list[0], 'one');
		assert.equal(list[2], 'three');
		assert.equal(list[3], undefined);
		assert.equal(0 in list, true);
		assert.equal(3 in list, false);
		assert.deepEqual(Object.getOwnPropertyDescriptor(list, '1'), {
			value: 'two',
			writable: false,
			enumerable: true,
			configurable: true,
		});
		assert.equal(Object.getOwnPropertyDescriptor(list, '3'), undefined);
		assert.deepEqual(Array.from(list.keys()), [0, 1, 2]);
		assert.deepEqual(Array.from(list.values()), ['one', 'two', 'three']);
		assert.deepEqual(Array.from(list.entries()), [
			[0, 'one'],
			[1, 'two'],
			[2, 'three'],
		]);

		const seen = [];
		const ctx = { tag: 'x' };
		list.forEach(function (val, idx, self) {
			assert.equal(self, list);
			seen.push(`${this.tag}:${idx}:${val}`);
		}, ctx);
		assert.deepEqual(seen, ['x:0:one', 'x:1:two', 'x:2:three']);
	});
});
