import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

async function loadReflectionCode() {
	const result = await esbuild.build({
		entryPoints: [path.join(root, 'src/inject/modules/Reflection.ts')],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stubs',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/Client$/ }, () => ({
						path: 'client-stub',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\/Access$/ }, () => ({
						path: 'access-stub',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\/Proxy$/ }, () => ({
						path: 'proxy-stub',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						if (args.path === 'client-stub') {
							return {
								contents: 'export default class Client {}',
								loader: 'js',
							};
						}
						if (args.path === 'access-stub') {
							return {
								contents: 'export const accessHolders = new WeakSet();',
								loader: 'js',
							};
						}
						return {
							contents: 'export default class ProxyModule {}',
							loader: 'js',
						};
					});
				},
			},
		],
	});
	return result.outputFiles[0].text;
}

test('Object.assign hook applies ES262 ToObject to target when a source is window-like', async () => {
	const code = await loadReflectionCode();
	const ctx = vm.createContext({});
	const run = vm.runInContext(
		`
		const module = { exports: {} };
		(function(module, exports) { ${code} })(module, module.exports);
		const ReflectionModule = module.exports.default;

		const fakeGlobal = globalThis;
		fakeGlobal.window = fakeGlobal;
		fakeGlobal.self = fakeGlobal;
		fakeGlobal.top = fakeGlobal;
		fakeGlobal.parent = fakeGlobal;
		fakeGlobal.frames = fakeGlobal;
		fakeGlobal.document = { nodeType: 9 };
		fakeGlobal.location = { href: 'https://example.test/' };
		fakeGlobal.foo = 42;
		fakeGlobal.extra = 'ok';

		const proxyStub = {
			wrapFunction: (fn, handler) =>
				function (...args) {
					return handler(fn, this, args);
				},
		};
		const client = {
			global: fakeGlobal,
			names: {
				access: '$s$a',
				client: '$s$c',
				globalProxy: '$s$g',
				globalName: '$s$n',
			},
			accessApi: {
				get: (value) => value,
				set2: (target, key, operate, value) => operate(target, key, value),
			},
			windowArrays: { keys: [] },
			globalKeyAfter: new Map(),
			getModule: () => proxyStub,
		};

		const reflection = new ReflectionModule(client);
		reflection.apply();

		const numTarget = Object.assign(1, fakeGlobal);
		const strTarget = Object.assign('hi', fakeGlobal);
		const boolTarget = Object.assign(true, fakeGlobal);
		let nullThrew = false;
		let undefThrew = false;
		try { Object.assign(null, fakeGlobal); } catch (e) { nullThrew = e instanceof TypeError; }
		try { Object.assign(undefined, fakeGlobal); } catch (e) { undefThrew = e instanceof TypeError; }
		const obj = { keep: true };
		const out = Object.assign(obj, fakeGlobal);

		({
			numIsObj: typeof numTarget === 'object' && numTarget instanceof Number,
			numVal: numTarget.valueOf(),
			numFoo: numTarget.foo,
			numExtra: numTarget.extra,
			strIsObj: typeof strTarget === 'object' && strTarget instanceof String,
			strVal: strTarget.valueOf(),
			strFoo: strTarget.foo,
			boolIsObj: typeof boolTarget === 'object' && boolTarget instanceof Boolean,
			boolVal: boolTarget.valueOf(),
			boolFoo: boolTarget.foo,
			nullThrew,
			undefThrew,
			sameObj: out === obj,
			objKeep: out.keep,
			objFoo: out.foo,
		});
		`,
		ctx,
	);

	assert.equal(run.numIsObj, true);
	assert.equal(run.numVal, 1);
	assert.equal(run.numFoo, 42);
	assert.equal(run.numExtra, 'ok');
	assert.equal(run.strIsObj, true);
	assert.equal(run.strVal, 'hi');
	assert.equal(run.strFoo, 42);
	assert.equal(run.boolIsObj, true);
	assert.equal(run.boolVal, true);
	assert.equal(run.boolFoo, 42);
	assert.equal(run.nullThrew, true);
	assert.equal(run.undefThrew, true);
	assert.equal(run.sameObj, true);
	assert.equal(run.objKeep, true);
	assert.equal(run.objFoo, 42);
});
