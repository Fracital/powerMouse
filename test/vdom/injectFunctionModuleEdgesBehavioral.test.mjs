import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadFunctionModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { default as FunctionModule } from './src/inject/modules/Function.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		plugins: [
			{
				name: 'fn-mod-stubs',
				setup(build) {
					const stubs = [
						[/functionSource$/, 'functionSource'],
						[/Client$/, 'Client'],
						[/Module$/, 'Module'],
						[/rewriter$/, 'rewriter'],
						[/trusted$/, 'trusted'],
						[/\.\/Proxy$/, 'Proxy'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							functionSource: `export const keepFunction = () => {};`,
							Client: `export default class Client {}`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							rewriter: `export const modifyJS = (code) => code;`,
							trusted: `
								export const trustedFunction = (v) => v;
								export const trustedScript = (v) => v;
							`,
							Proxy: `export default class ProxyModule {}`,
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

test('FunctionModule enforces Trusted Types, CSP codeEval, records functionStrings, and preserves newTarget prototype', async () => {
	const { FunctionModule } = await loadFunctionModule();
	const functionStrings = new WeakMap();
	const proxyModule = {
		functionStrings,
		wrapFunction: (target, handler) =>
			function (...args) {
				return handler(target, this, args, new.target);
			},
	};
	let trustedResult = 'ok';
	let cspRefusal = null;
	const globalObj = {
		Function,
		eval: (code) => eval(code),
	};
	const client = {
		global: globalObj,
		config: {},
		codeBaseURL: () => 'https://app.example/',
		noteCodeSample: () => {},
		trustedValue: (wrapped) => (trustedResult === null ? null : wrapped),
		codeEval: () => cspRefusal,
		getModule: () => proxyModule,
	};
	new FunctionModule(client).apply();

	// 0-arg call uses native Function directly.
	const empty = globalObj.Function();
	assert.equal(typeof empty, 'function');
	assert.equal(empty(), undefined);

	// Trusted Types refusal returns undefined without compiling.
	trustedResult = null;
	assert.equal(globalObj.Function('return 1'), undefined);

	// CSP codeEval refusal throws its error when present, else returns undefined.
	trustedResult = 'ok';
	const evalErr = new EvalError('blocked by CSP');
	cspRefusal = { error: evalErr };
	assert.throws(
		() => globalObj.Function('return 1'),
		(e) => e === evalErr,
	);
	cspRefusal = {};
	assert.equal(globalObj.Function('return 1'), undefined);

	// Allowed call compiles, executes, and records original source in functionStrings.
	cspRefusal = null;
	const add = globalObj.Function('a', 'b', 'return a + b;');
	assert.equal(add(2, 5), 7);
	assert.equal(
		functionStrings.get(add),
		'function anonymous(a,b\n) {\nreturn a + b;\n}',
	);

	// Subclass newTarget preserves its prototype on the created function.
	class SubFn extends Function {}
	const sub = Reflect.construct(globalObj.Function, ['return 9'], SubFn);
	assert.equal(sub(), 9);
	assert.equal(Object.getPrototypeOf(sub), SubFn.prototype);
});
