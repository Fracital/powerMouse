import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					markNative,
					markNativeObject,
					markNativePrototype,
					nativeToStringFor,
				} from './src/vdom/nativeSpoof.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('markNative updates name/length descriptors and nativeToStringFor output', async () => {
	const { markNative, nativeToStringFor } = await loadModule();
	const fn = function orig(a, b) {
		return a + b;
	};
	assert.equal(nativeToStringFor(fn), undefined);
	assert.equal(nativeToStringFor(123), undefined);

	const returned = markNative(fn, 'renamed', 1);
	assert.equal(returned, fn);
	assert.equal(fn.name, 'renamed');
	assert.equal(fn.length, 1);
	const nameDesc = Object.getOwnPropertyDescriptor(fn, 'name');
	assert.equal(nameDesc.enumerable, false);
	assert.equal(nameDesc.configurable, true);
	assert.equal(nativeToStringFor(fn), 'function renamed() { [native code] }');
});

test('markNativeObject sets toStringTag and marks methods, accessors, and symbols', async () => {
	const { markNativeObject, nativeToStringFor } = await loadModule();
	const obj = {
		doWork() {},
		get prop() {
			return 1;
		},
		set prop(_v) {},
		[Symbol.iterator]() {
			return { next: () => ({ done: true }) };
		},
	};
	markNativeObject(obj, 'FakeObj');
	assert.equal(obj[Symbol.toStringTag], 'FakeObj');
	assert.equal(
		nativeToStringFor(obj.doWork),
		'function doWork() { [native code] }',
	);
	const desc = Object.getOwnPropertyDescriptor(obj, 'prop');
	assert.equal(
		nativeToStringFor(desc.get),
		'function get prop() { [native code] }',
	);
	assert.equal(
		nativeToStringFor(desc.set),
		'function set prop() { [native code] }',
	);
	assert.equal(
		nativeToStringFor(obj[Symbol.iterator]),
		'function [Symbol.iterator]() { [native code] }',
	);

	markNativeObject(Object.prototype, 'ShouldNotTouch');
	assert.equal(Object.prototype[Symbol.toStringTag], undefined);
});

test('markNativePrototype marks static/inherited methods and stops at built-in prototypes', async () => {
	const { markNativePrototype, nativeToStringFor } = await loadModule();
	class BaseVirtual extends EventTarget {
		baseMethod() {}
	}
	class ChildVirtual extends BaseVirtual {
		static helper() {}
		childMethod() {}
	}
	markNativePrototype(ChildVirtual, 'ChildVirtual');
	assert.equal(
		nativeToStringFor(ChildVirtual),
		'function ChildVirtual() { [native code] }',
	);
	assert.equal(
		nativeToStringFor(ChildVirtual.helper),
		'function helper() { [native code] }',
	);
	assert.equal(ChildVirtual.prototype[Symbol.toStringTag], 'ChildVirtual');
	assert.equal(
		nativeToStringFor(ChildVirtual.prototype.childMethod),
		'function childMethod() { [native code] }',
	);
	assert.equal(
		nativeToStringFor(BaseVirtual.prototype.baseMethod),
		'function baseMethod() { [native code] }',
	);
	assert.equal(
		nativeToStringFor(EventTarget.prototype.addEventListener),
		undefined,
	);
});
