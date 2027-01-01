import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadFunctionModule() {
	const built = await esbuild.build({
		entryPoints: ['src/inject/modules/Function.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
		plugins: [
			{
				name: 'fn-stubs',
				setup(build) {
					build.onResolve(
						{ filter: /^\.\.\/(rewriter|trusted|Client|Module)$/ },
						(args) => ({ path: args.path, namespace: 'stub' }),
					);
					build.onResolve({ filter: /^\.\/Proxy$/ }, (args) => ({
						path: args.path,
						namespace: 'stub',
					}));
					build.onResolve(
						{ filter: /^\.\.\/\.\.\/functionSource$/ },
						(args) => ({
							path: args.path,
							namespace: 'stub',
						}),
					);
					build.onLoad({ filter: /rewriter$/, namespace: 'stub' }, () => ({
						contents: 'export const modifyJS = (code) => code;',
						loader: 'js',
					}));
					build.onLoad({ filter: /trusted$/, namespace: 'stub' }, () => ({
						contents:
							'export const trustedFunction = (v) => v; export const trustedScript = (v) => v;',
						loader: 'js',
					}));
					build.onLoad(
						{ filter: /functionSource$/, namespace: 'stub' },
						() => ({
							contents: 'export const keepFunction = () => {};',
							loader: 'js',
						}),
					);
					build.onLoad({ filter: /Module$/, namespace: 'stub' }, () => ({
						contents:
							'export default class Module { constructor(client) { this.client = client; } }',
						loader: 'js',
					}));
					build.onLoad({ filter: /Client$/, namespace: 'stub' }, () => ({
						contents: 'export default class Client {}',
						loader: 'js',
					}));
					build.onLoad({ filter: /Proxy$/, namespace: 'stub' }, () => ({
						contents: 'export default class ProxyModule {}',
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('FunctionModule uses ES262 ToString so Symbol params or body throw TypeError before compilation', async () => {
	const { default: FunctionModule } = await loadFunctionModule();
	let trustedCalls = 0;
	let codeEvalCalls = 0;
	const wrappedCtors = new Map();
	const proxyModule = {
		functionStrings: new WeakMap(),
		wrapFunction(ctor, handler) {
			const fn = function (...args) {
				return handler(ctor, this, args, new.target);
			};
			wrappedCtors.set(ctor, fn);
			return fn;
		},
	};
	const fakeGlobal = {
		Function,
		eval: (code) => (0, eval)(code),
		Object,
		WeakMap,
	};
	const client = {
		global: fakeGlobal,
		config: {},
		getModule: () => proxyModule,
		trustedValue: (value) => {
			trustedCalls++;
			return value;
		},
		codeEval: () => {
			codeEvalCalls++;
			return null;
		},
		codeBaseURL: () => 'https://example.test/',
		noteCodeSample: () => {},
	};

	const mod = new FunctionModule(client);
	mod.apply();
	const ProxiedFunction = wrappedCtors.get(Function);
	assert.ok(ProxiedFunction, 'expected Function constructor to be wrapped');

	// Symbol body throws TypeError before Trusted Types / CSP / modifyJS.
	assert.throws(
		() => new ProxiedFunction(Symbol('body')),
		(err) => err instanceof TypeError && /Symbol/.test(err.message),
	);
	// Symbol param throws TypeError before Trusted Types / CSP / modifyJS.
	assert.throws(
		() => new ProxiedFunction(Symbol('param'), 'return 1'),
		(err) => err instanceof TypeError && /Symbol/.test(err.message),
	);
	assert.equal(trustedCalls, 0);
	assert.equal(codeEvalCalls, 0);

	// Normal string args and custom toString objects still compile properly.
	const sum = new ProxiedFunction(
		'a',
		{ toString: () => 'b' },
		'return a + b;',
	);
	assert.equal(sum(2, 3), 5);
	assert.equal(trustedCalls, 1);
	assert.equal(codeEvalCalls, 1);
});
