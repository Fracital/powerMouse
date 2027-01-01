import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWasmPolicy() {
	const out = await esbuild.build({
		entryPoints: [path.resolve('src/inject/dom/modules/WebAssemblyPolicy.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

const TINY_WASM = new Uint8Array([
	0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
]);

function makeProxyModule() {
	return {
		wrapFunction(fn, handler, mode) {
			if (mode === 'callable') {
				const wrapped = function (...args) {
					return handler(fn, this, args, new.target);
				};
				wrapped.prototype = fn.prototype;
				return wrapped;
			}
			return function (...args) {
				return handler(fn, this, args);
			};
		},
	};
}

test('WebAssemblyPolicyModule gates compile and Module while leaving instantiate and streaming untouched', async () => {
	const { default: WebAssemblyPolicyModule } = await loadWasmPolicy();
	const proxyModule = makeProxyModule();

	// Missing WebAssembly is a no-op.
	assert.doesNotThrow(() =>
		new WebAssemblyPolicyModule({
			global: { Promise },
			codeEval: () => null,
			getModule: () => proxyModule,
		}).apply(),
	);

	let blocked = true;
	const calls = [];
	const origInstantiate = () => 'inst-native';
	const origStreaming = () => 'stream-native';
	const wasm = {
		compile: async (bytes) => new WebAssembly.Module(bytes),
		Module: WebAssembly.Module,
		instantiate: origInstantiate,
		compileStreaming: origStreaming,
	};
	const client = {
		global: { Promise, WebAssembly: wasm },
		codeEval(kind, code) {
			calls.push({ kind, code });
			return blocked
				? { error: new WebAssembly.CompileError(`blocked:${kind}`) }
				: null;
		},
		getModule: () => proxyModule,
	};

	new WebAssemblyPolicyModule(client).apply();

	// instantiate and compileStreaming remain untouched.
	assert.equal(wasm.instantiate, origInstantiate);
	assert.equal(wasm.compileStreaming, origStreaming);

	// Blocked: compile rejects and Module throws synchronously.
	await assert.rejects(
		() => wasm.compile(TINY_WASM),
		(err) =>
			err instanceof WebAssembly.CompileError &&
			err.message === 'blocked:wasm-compile',
	);
	assert.throws(
		() => new wasm.Module(TINY_WASM),
		(err) =>
			err instanceof WebAssembly.CompileError &&
			err.message === 'blocked:wasm-module',
	);
	assert.deepEqual(calls, [
		{ kind: 'wasm-compile', code: '' },
		{ kind: 'wasm-module', code: '' },
	]);

	// Allowed: both compile and new Module succeed.
	blocked = false;
	const compiled = await wasm.compile(TINY_WASM);
	assert.ok(compiled instanceof WebAssembly.Module);
	const constructed = new wasm.Module(TINY_WASM);
	assert.ok(constructed instanceof WebAssembly.Module);

	// Callable (non-new) invocation forwards via Reflect.apply.
	assert.throws(() => wasm.Module(TINY_WASM), TypeError);
});
