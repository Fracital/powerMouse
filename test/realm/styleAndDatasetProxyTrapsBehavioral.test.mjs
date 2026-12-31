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

describe('src/vdom/VirtualDOM.ts style and dataset proxy traps behavioral', () => {
	test('createStyleProxy caches bound methods, supports has-trap indices/properties, and clears on null/undefined', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');
		const style = el.style;

		// Bound methods are cached and remain bound when extracted.
		const setProp = style.setProperty;
		assert.equal(setProp, style.setProperty);
		assert.equal(setProp.name, 'setProperty');
		setProp('background-color', 'blue');
		assert.equal(style.backgroundColor, 'blue');

		// Null and undefined clear the property.
		style.backgroundColor = null;
		assert.equal(style.getPropertyValue('background-color'), '');
		style.color = 'red';
		style.color = undefined;
		assert.equal(style.color, '');

		// has trap handles known properties, in-range numeric indices, and rejects unknown/out-of-range.
		style.setProperty('display', 'flex');
		assert.equal('display' in style, true);
		assert.equal('backgroundColor' in style, true);
		assert.equal('0' in style, true);
		assert.equal('1' in style, false);
		assert.equal('definitelyNotACssProp' in style, false);
	});

	test('createDatasetProxy exposes DOMStringMap tag, live keys/descriptors, and rejects symbol writes', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');
		const ds = el.dataset;

		assert.equal(Object.prototype.toString.call(ds), '[object DOMStringMap]');
		assert.equal(typeof ds.hasOwnProperty, 'function');

		el.setAttribute('data-user-id', '42');
		ds.firstName = 'ada';
		assert.equal(ds.userId, '42');
		assert.equal(el.getAttribute('data-first-name'), 'ada');
		assert.deepEqual(Object.keys(ds), ['userId', 'firstName']);
		assert.deepEqual(Object.getOwnPropertyDescriptor(ds, 'userId'), {
			enumerable: true,
			configurable: true,
			writable: true,
			value: '42',
		});
		assert.equal(Object.getOwnPropertyDescriptor(ds, 'missing'), undefined);
		assert.equal('userId' in ds, true);
		assert.equal('missing' in ds, false);

		delete ds.userId;
		assert.equal(el.hasAttribute('data-user-id'), false);
		assert.equal(ds.userId, undefined);

		const sym = Symbol('x');
		assert.throws(() => {
			ds[sym] = '1';
		}, TypeError);
		assert.throws(() => {
			delete ds[sym];
		}, TypeError);
	});
});
