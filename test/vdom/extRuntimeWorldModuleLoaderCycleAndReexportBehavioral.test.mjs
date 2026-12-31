import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { ModuleLoader } from './src/extensions/runtime/world/modules.ts';
				export { useNatives } from './src/extensions/runtime/natives.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();
const EXT_ID = 'a'.repeat(32);

test('ModuleLoader resolves cyclic imports with live bindings and omits default from star re-export', async () => {
	const modules = {
		'/a.js': {
			i: ['./b.js'],
			b: [[0, 'getB', 'getB']],
			r: [],
			f: (_meta, exports, scope) =>
				async function* () {
					let value = 10;
					exports({
						a: () => value,
						readB: () => scope.getB,
						default: () => 'ignored-default',
					});
					yield;
					value = 42;
				},
		},
		'/b.js': {
			i: ['./a.js'],
			b: [[0, 'a', 'a']],
			r: [],
			f: (_meta, exports, scope) =>
				async function* () {
					exports({
						getB: () => scope.a + 1,
					});
					yield;
				},
		},
		'/barrel.js': {
			i: ['./a.js'],
			b: [],
			r: [[0, '*', null]],
			f: () =>
				async function* () {
					yield;
				},
		},
	};

	mod.useNatives({
		URL,
		TypeError,
		Promise,
		fetch: async (route) => {
			const match = Object.keys(modules).find((k) => route.endsWith(k));
			if (!match) return { ok: false, status: 404, text: async () => '' };
			return { ok: true, text: async () => match };
		},
	});

	const loader = new mod.ModuleLoader(
		EXT_ID,
		1,
		'/stomp/ch/',
		() => [],
		(key) => modules[key],
	);

	const nsA = await loader.import('./a.js', `chrome-extension://${EXT_ID}/`);
	assert.equal(nsA[Symbol.toStringTag], 'Module');
	assert.equal(nsA.a, 42);
	assert.equal(nsA.readB, 43);

	const barrel = await loader.import(
		'./barrel.js',
		`chrome-extension://${EXT_ID}/`,
	);
	assert.equal(barrel.a, 42);
	assert.equal('default' in barrel, false);

	await assert.rejects(
		() => loader.import('./missing.js', `chrome-extension://${EXT_ID}/`),
		/Failed to fetch dynamically imported module/,
	);
});
