import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as WebAssemblyPolicyModule } from './src/inject/dom/modules/WebAssemblyPolicy.ts';
				export { default as ViewTransitionModule } from './src/inject/dom/modules/ViewTransition.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		plugins: [
			{
				name: 'wasm-vt-stubs',
				setup(build) {
					const stubs = [
						[/inject\/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/Client$/, 'Client'],
						[/deferred$/, 'deferred'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							Client: `
								export default class DocumentClient {}
								export function addDocumentOpenListener() {}
							`,
							deferred: `
								export function deferred(name) {
									if (name === 'viewTransitionCall') {
										return (ctx) => (target, that, args) => ({
											delegated: true,
											inFrame: ctx.inFrame(that.defaultView),
											args,
											nativeRes: target.apply(that, args),
										});
									}
									throw new Error('unexpected deferred: ' + name);
								}
							`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
					});
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const proxyModule = {
	wrapFunction(native, wrap, mode) {
		if (mode === 'callable' || mode === true) {
			return new Proxy(native, {
				apply: (t, that, args) => wrap(t, that, args, undefined),
				construct: (t, args, newTarget) => wrap(t, undefined, args, newTarget),
			});
		}
		return function (...args) {
			return wrap(native, this, args);
		};
	},
};

test('WebAssemblyPolicyModule gates compile (reject) and Module (throw) while allowing permitted calls', async () => {
	const { WebAssemblyPolicyModule } = await loadModules();

	let allowed = true;
	const compileError = new Error('wasm blocked');
	const wasm = {
		compile: async (bytes) => ({ compiled: bytes }),
		Module: function FakeModule(bytes) {
			this.bytes = bytes;
		},
	};
	const client = {
		global: { WebAssembly: wasm, Promise },
		codeEval: () => (allowed ? null : { error: compileError }),
		getModule: () => proxyModule,
	};

	new WebAssemblyPolicyModule(client).apply();

	// Permitted calls succeed
	assert.deepEqual(await wasm.compile('b1'), { compiled: 'b1' });
	assert.equal(new wasm.Module('b2').bytes, 'b2');

	// Refused calls reject / throw the policy error
	allowed = false;
	await assert.rejects(
		() => wasm.compile('b3'),
		(e) => e === compileError,
	);
	assert.throws(
		() => new wasm.Module('b4'),
		(e) => e === compileError,
	);

	// Missing WebAssembly is a no-op
	new WebAssemblyPolicyModule({
		global: {},
		getModule: () => proxyModule,
	}).apply();
});

test('ViewTransitionModule skips cross-document transitions on pageswap in frames and ignores fake events', async () => {
	const { ViewTransitionModule } = await loadModules();

	let skipped = 0;
	class FakeViewTransition {
		skipTransition() {
			skipped++;
		}
	}
	class FakePageSwapEvent {
		constructor(transition) {
			this._vt = transition;
		}
		get viewTransition() {
			if (!(this instanceof FakePageSwapEvent))
				throw new TypeError('Illegal invocation');
			return this._vt;
		}
	}
	class FakeDocument {
		constructor(view) {
			this._view = view;
		}
		get defaultView() {
			return this._view;
		}
		get documentElement() {
			return null;
		}
		get body() {
			return null;
		}
		startViewTransition(cb) {
			return { cb };
		}
	}
	const listeners = [];
	const parentTop = {};
	const global = {
		Document: FakeDocument,
		ViewTransition: FakeViewTransition,
		PageSwapEvent: FakePageSwapEvent,
		CSSStyleDeclaration: { prototype: { getPropertyValue: () => '' } },
		getComputedStyle: () => ({ getPropertyValue: () => '' }),
		Promise,
		get top() {
			return parentTop;
		},
		addEventListener(type, fn, capture) {
			if (type === 'pageswap' && capture) listeners.push(fn);
		},
	};
	new ViewTransitionModule({ global, getModule: () => proxyModule }).apply();

	const doc = new FakeDocument(global);
	const res = doc.startViewTransition('cb');
	assert.equal(res.delegated, true);
	assert.equal(res.inFrame, true);

	assert.equal(listeners.length, 1);
	const onSwap = listeners[0];

	// Real PageSwapEvent in a frame skips the transition
	onSwap(new FakePageSwapEvent(new FakeViewTransition()));
	assert.equal(skipped, 1);

	// Synthetic non-PageSwapEvent is ignored without throwing
	onSwap({});
	assert.equal(skipped, 1);
});
