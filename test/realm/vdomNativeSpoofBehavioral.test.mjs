import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import esbuild from 'esbuild';

async function loadNativeSpoof() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/nativeSpoof.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('markNative, nativeToStringFor, markNativePrototype, and installNativeToString work inside a vm context', async () => {
	const {
		markNative,
		markNativePrototype,
		markNativeObject,
		nativeToStringFor,
		installNativeToString,
	} = await loadNativeSpoof();

	const ctx = vm.createContext({});
	installNativeToString(ctx);
	const fnToString = vm.runInContext('Function.prototype.toString', ctx);

	function customFn(a, b) {
		return a + b;
	}
	function regularFn() {
		return 1;
	}
	markNative(customFn, 'renamed', 2);
	assert.equal(customFn.name, 'renamed');
	assert.equal(customFn.length, 2);
	assert.equal(
		fnToString.call(customFn),
		'function renamed() { [native code] }',
	);
	assert.equal(
		nativeToStringFor(customFn),
		'function renamed() { [native code] }',
	);
	assert.equal(nativeToStringFor(regularFn), undefined);
	assert.equal(fnToString.call(regularFn).includes('[native code]'), false);

	class Foo {
		static helper() {}
		method() {}
		get prop() {
			return 42;
		}
		set prop(_v) {}
	}
	markNativePrototype(Foo, 'Foo');
	const inst = new Foo();
	assert.equal(Object.prototype.toString.call(inst), '[object Foo]');
	assert.equal(fnToString.call(Foo), 'function Foo() { [native code] }');
	assert.equal(
		fnToString.call(Foo.helper),
		'function helper() { [native code] }',
	);
	assert.equal(
		fnToString.call(Foo.prototype.method),
		'function method() { [native code] }',
	);
	const desc = Object.getOwnPropertyDescriptor(Foo.prototype, 'prop');
	assert.equal(
		fnToString.call(desc.get),
		'function get prop() { [native code] }',
	);
	assert.equal(
		fnToString.call(desc.set),
		'function set prop() { [native code] }',
	);

	const obj = {
		ping() {},
	};
	markNativeObject(obj, 'PingApi');
	assert.equal(Object.prototype.toString.call(obj), '[object PingApi]');
	assert.equal(fnToString.call(obj.ping), 'function ping() { [native code] }');

	assert.throws(
		() => fnToString.call(123),
		(err) => err && err.name === 'TypeError',
	);
});
