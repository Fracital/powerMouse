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

describe('src/vdom/VirtualDOM.ts VirtualTokenList proxy traps and empty attribute behavioral', () => {
	test('classList proxy exposes indexed keys, read-only descriptors, and removes class attr when emptied', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');
		el.setAttribute('class', '  alpha   beta\tgamma  ');

		const list = el.classList;
		assert.equal(list.length, 3);
		assert.equal(list[0], 'alpha');
		assert.equal(list[2], 'gamma');
		assert.equal(list[3], undefined);
		assert.equal(0 in list, true);
		assert.equal(3 in list, false);

		assert.deepEqual(Object.getOwnPropertyDescriptor(list, '1'), {
			value: 'beta',
			writable: false,
			enumerable: true,
			configurable: true,
		});
		assert.equal(Object.getOwnPropertyDescriptor(list, '3'), undefined);
		assert.equal(Object.keys(list).includes('0'), true);
		assert.equal(Object.keys(list).includes('1'), true);
		assert.equal(Object.keys(list).includes('2'), true);
		assert.equal(Object.keys(list).includes('3'), false);

		assert.throws(
			() => list.add(''),
			(err) => err?.name === 'SyntaxError',
		);

		list.remove('alpha', 'beta', 'gamma');
		assert.equal(list.length, 0);
		assert.equal(el.hasAttribute('class'), false);
	});
});
