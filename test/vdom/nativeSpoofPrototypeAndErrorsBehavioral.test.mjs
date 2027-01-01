import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadNativeSpoof() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/nativeSpoof.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { installNativeToString, markNativePrototype } = await loadNativeSpoof();

describe('vdom/nativeSpoof installNativeToString and markNativePrototype', () => {
	test('spoofs ctor, method, getter, setter, toString.toString, Symbol.toStringTag, and throws on non-function this', () => {
		class FakeEl {
			static create() {
				return new FakeEl();
			}
			get val() {
				return 1;
			}
			set val(_v) {}
			click() {}
		}

		installNativeToString(globalThis);
		markNativePrototype(FakeEl, 'FakeEl');

		assert.equal(FakeEl.toString(), 'function FakeEl() { [native code] }');
		assert.equal(
			FakeEl.create.toString(),
			'function create() { [native code] }',
		);
		assert.equal(
			FakeEl.prototype.click.toString(),
			'function click() { [native code] }',
		);
		const valDesc = Object.getOwnPropertyDescriptor(FakeEl.prototype, 'val');
		assert.ok(valDesc?.get && valDesc?.set);
		assert.equal(
			valDesc.get.toString(),
			'function get val() { [native code] }',
		);
		assert.equal(
			valDesc.set.toString(),
			'function set val() { [native code] }',
		);
		assert.equal(
			Function.prototype.toString.toString(),
			'function toString() { [native code] }',
		);
		assert.equal(
			Object.prototype.toString.call(new FakeEl()),
			'[object FakeEl]',
		);
		assert.throws(
			() => Function.prototype.toString.call({}),
			(err) => err instanceof TypeError,
		);
	});
});
