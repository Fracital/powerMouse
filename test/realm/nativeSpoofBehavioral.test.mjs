import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import vm from 'node:vm';
import esbuild from 'esbuild';

async function loadNativeSpoof() {
	const result = await esbuild.build({
		stdin: {
			contents: `export * from './src/vdom/nativeSpoof.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/vdom/nativeSpoof.ts behavioral', () => {
	test('markNative, markNativePrototype, markNativeObject, and nativeToStringFor spoof names, lengths, and toStringTag', async () => {
		const {
			markNative,
			markNativePrototype,
			markNativeObject,
			nativeToStringFor,
		} = await loadNativeSpoof();

		function customFn(a, b) {
			return a + b;
		}
		assert.equal(nativeToStringFor(customFn), undefined);
		assert.equal(nativeToStringFor(42), undefined);
		markNative(customFn, 'fetch', 1);
		assert.equal(customFn.name, 'fetch');
		assert.equal(customFn.length, 1);
		assert.equal(
			nativeToStringFor(customFn),
			'function fetch() { [native code] }',
		);

		class FakeWidget {
			static create() {
				return new FakeWidget();
			}
			get size() {
				return 1;
			}
			open() {
				return true;
			}
		}
		markNativePrototype(FakeWidget, 'Widget');
		assert.equal(
			nativeToStringFor(FakeWidget),
			'function Widget() { [native code] }',
		);
		assert.equal(
			nativeToStringFor(FakeWidget.create),
			'function create() { [native code] }',
		);
		assert.equal(
			nativeToStringFor(FakeWidget.prototype.open),
			'function open() { [native code] }',
		);
		assert.equal(
			Object.prototype.toString.call(new FakeWidget()),
			'[object Widget]',
		);

		const getter = Object.getOwnPropertyDescriptor(
			FakeWidget.prototype,
			'size',
		).get;
		assert.equal(
			nativeToStringFor(getter),
			'function get size() { [native code] }',
		);

		const obj = { ping: () => 'pong' };
		markNativeObject(obj, 'Navigator');
		assert.equal(Object.prototype.toString.call(obj), '[object Navigator]');
		assert.equal(
			nativeToStringFor(obj.ping),
			'function ping() { [native code] }',
		);
	});

	test('installNativeToString hooks a vm context Function.prototype.toString without breaking normal functions', async () => {
		const { installNativeToString, markNative } = await loadNativeSpoof();
		const ctx = vm.createContext({});
		installNativeToString(ctx);

		const spoofed = vm.runInContext(
			'function greet() { return 1; } greet',
			ctx,
		);
		const plain = vm.runInContext(
			'function normal() { return 2; } normal',
			ctx,
		);
		markNative(spoofed, 'greet');

		assert.equal(spoofed.toString(), 'function greet() { [native code] }');
		assert.match(plain.toString(), /function normal\(\)/);
	});
});
