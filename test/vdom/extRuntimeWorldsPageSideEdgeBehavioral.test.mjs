import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { useNatives, masking } from './src/extensions/runtime/natives.ts';
				export { pageSide } from './src/extensions/runtime/worlds.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
		plugins: [
			{
				name: 'stub-world-source',
				setup(build) {
					build.onResolve({ filter: /^extensions-world:source$/ }, () => ({
						path: 'extensions-world:source',
						namespace: 'virtual',
					}));
					build.onLoad({ filter: /.*/, namespace: 'virtual' }, () => ({
						contents: 'export default "";',
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();
const masked = [];
mod.useNatives({
	Reflect: globalThis.Reflect,
	Error: globalThis.Error,
	defineProperty: Object.defineProperty,
	getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
	setPrototypeOf: Object.setPrototypeOf,
});
mod.masking.native = (fn, name) => masked.push([fn, name]);

test('pageSide callback wraps name/length/this, access checks Number.prototype, and protos falls back to Error.prototype', () => {
	let accessName = '';
	const side = mod.pageSide(
		globalThis,
		{ localName: () => 'div' },
		() => accessName,
	);

	assert.equal(side.access(), undefined);
	assert.equal(side.protos.Window, globalThis.Error.prototype);

	const apiKey = '__stompTestAccessKey__';
	const fakeApi = { get2: () => 1 };
	Object.defineProperty(Number.prototype, apiKey, {
		value: fakeApi,
		configurable: true,
	});
	try {
		accessName = apiKey;
		assert.equal(side.access(), fakeApi);
	} finally {
		delete Number.prototype[apiKey];
	}

	function sample(a, b) {
		return [this.tag, a, b];
	}
	const wrapped = side.natives.callback(sample);
	assert.equal(wrapped.name, 'sample');
	assert.equal(wrapped.length, 2);
	assert.deepEqual(wrapped.call({ tag: 'ok' }, 1, 2), ['ok', 1, 2]);
	assert.equal(masked[0][1], 'sample');

	class Box {
		constructor(v) {
			this.v = v;
		}
	}
	const b = side.reflect.construct(Box, [7]);
	assert.equal(b.v, 7);
	assert.ok(b instanceof Box);
});
