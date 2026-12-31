import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import vm from 'node:vm';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				installNativeToString,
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
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const {
	installNativeToString,
	markNative,
	markNativeObject,
	markNativePrototype,
	nativeToStringFor,
} = mod;

describe('src/vdom/nativeSpoof.ts VM context and prototype stop behavioral', () => {
	test('installNativeToString hooks VM Function.prototype.toString and throws VM TypeError on bad receiver', () => {
		const ctx = vm.createContext({});
		installNativeToString(ctx);

		const vmFn = vm.runInContext('function demo() { return 1; } demo', ctx);
		markNative(vmFn, 'demo', 2);
		assert.equal(vmFn.name, 'demo');
		assert.equal(vmFn.length, 2);
		assert.equal(
			vm.runInContext('Function.prototype.toString.call(demo)', ctx),
			'function demo() { [native code] }',
		);
		assert.equal(nativeToStringFor(vmFn), 'function demo() { [native code] }');
		assert.equal(
			nativeToStringFor(() => {}),
			undefined,
		);
		assert.equal(nativeToStringFor(123), undefined);

		// Calling VM Function.prototype.toString on a non-function throws the VM's TypeError.
		const isVmTypeError = vm.runInContext(
			`(() => {
				try {
					Function.prototype.toString.call({});
					return false;
				} catch (err) {
					return err instanceof TypeError;
				}
			})()`,
			ctx,
		);
		assert.equal(isVmTypeError, true);
	});

	test('markNativePrototype stops before built-in prototypes and marks symbol/accessor members', () => {
		const origEventMethod = function customEv() {};
		class BaseVirtual extends EventTarget {
			get baseProp() {
				return 1;
			}
			set baseProp(_v) {}
		}
		class SubVirtual extends BaseVirtual {
			static statFn() {}
			[Symbol.iterator]() {}
		}

		markNativePrototype(SubVirtual, 'SubVirtual');
		assert.equal(SubVirtual.prototype[Symbol.toStringTag], 'SubVirtual');
		assert.equal(
			nativeToStringFor(SubVirtual.statFn),
			'function statFn() { [native code] }',
		);
		assert.equal(
			nativeToStringFor(SubVirtual.prototype[Symbol.iterator]),
			'function [Symbol.iterator]() { [native code] }',
		);
		const baseDesc = Object.getOwnPropertyDescriptor(
			BaseVirtual.prototype,
			'baseProp',
		);
		assert.equal(
			nativeToStringFor(baseDesc.get),
			'function get baseProp() { [native code] }',
		);
		assert.equal(
			nativeToStringFor(baseDesc.set),
			'function set baseProp() { [native code] }',
		);

		// Built-in EventTarget.prototype must not have its methods marked.
		assert.equal(nativeToStringFor(origEventMethod), undefined);
		assert.equal(
			nativeToStringFor(EventTarget.prototype.addEventListener),
			undefined,
		);

		// markNativeObject ignores primitives and Object.prototype.
		markNativeObject(null, 'Bad');
		markNativeObject(Object.prototype, 'Bad');
		assert.equal(
			Object.prototype.hasOwnProperty.call(
				Object.prototype,
				Symbol.toStringTag,
			),
			false,
		);
	});
});
