import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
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
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

function makeNatives(fetchImpl) {
	return {
		URL,
		fetch: fetchImpl,
		TypeError,
		Promise,
	};
}

test('ModuleLoader resolves URLs and constructs import.meta', async () => {
	const { ModuleLoader, useNatives } = await loadModules();
	useNatives(
		makeNatives(async () => {
			throw new Error('unexpected fetch');
		}),
	);

	const id = 'a'.repeat(32);
	const loader = new ModuleLoader(
		id,
		1,
		'/stomp/ch1/',
		() => [],
		() => null,
	);

	const base = `chrome-extension://${id}/dir/entry.js`;
	assert.equal(
		loader.resolve('./helper.js', base),
		`chrome-extension://${id}/dir/helper.js`,
	);
	assert.equal(
		loader.resolve('../shared/util.js', base),
		`chrome-extension://${id}/shared/util.js`,
	);

	const meta = loader.meta(base);
	assert.equal(Object.getPrototypeOf(meta), null);
	assert.equal(meta.url, base);
	assert.equal(meta.resolve('./x.js'), `chrome-extension://${id}/dir/x.js`);
});

test('ModuleLoader imports, links live bindings, re-exports, and caches records', async () => {
	const { ModuleLoader, useNatives } = await loadModules();
	const id = 'b'.repeat(32);
	const fetched = [];
	const files = new Map([
		[`/stomp/ch1/extcs/${id}/2/m/leaf.js`, 'leaf'],
		[`/stomp/ch1/extcs/${id}/2/m/reexp.js`, 'reexp'],
		[`/stomp/ch1/extcs/${id}/2/m/main.js`, 'main'],
	]);

	const descriptions = {
		leaf: {
			i: [],
			b: [],
			r: [],
			f: (env, meta, exports) =>
				async function* () {
					let count = env.start;
					exports({
						count: () => count,
						inc: () => () => {
							count += 1;
							return count;
						},
						default: () => 'leaf-default',
						url: () => meta.url,
					});
					yield;
					count += 10;
				},
		},
		reexp: {
			i: ['./leaf.js'],
			b: [],
			r: [
				[0, '*', null],
				[0, 'default', 'leafDefault'],
				[0, '*', 'leafNs'],
			],
			f: (_env, _meta, exports) =>
				async function* () {
					exports({ tag: () => 'reexp' });
					yield;
				},
		},
		main: {
			i: ['./reexp.js'],
			b: [
				[0, 'count', 'count'],
				[0, 'inc', 'inc'],
				[0, 'leafNs', 'leafNs'],
			],
			r: [],
			f: (_env, _meta, exports, scope) =>
				async function* () {
					exports({
						readCount: () => scope.count,
						bump: () => () => scope.inc(),
						nsTag: () => scope.leafNs[Symbol.toStringTag],
					});
					yield;
				},
		},
	};

	useNatives(
		makeNatives(async (url) => {
			fetched.push(url);
			const key = files.get(url);
			if (!key) return { ok: false, status: 404, text: async () => '' };
			return { ok: true, status: 200, text: async () => key };
		}),
	);

	const loader = new ModuleLoader(
		id,
		2,
		'/stomp/ch1/',
		() => [{ start: 5 }],
		(text) => descriptions[text],
	);

	const base = `chrome-extension://${id}/entry.js`;
	const ns = await loader.import('./main.js', base);
	assert.equal(ns[Symbol.toStringTag], 'Module');
	assert.equal(ns.nsTag, 'Module');
	assert.equal(ns.readCount, 15);
	assert.equal(ns.bump(), 16);
	assert.equal(ns.readCount, 16);

	const reexpNs = await loader.import('./reexp.js', base);
	assert.equal(reexpNs.tag, 'reexp');
	assert.equal(reexpNs.default, undefined);
	assert.equal(reexpNs.leafDefault, 'leaf-default');
	assert.equal(reexpNs.url, `chrome-extension://${id}/leaf.js`);
	assert.equal(reexpNs.count, 16);
	assert.equal(fetched.length, 3);
});

test('ModuleLoader handles cyclic imports and rejects missing or cross-extension modules', async () => {
	const { ModuleLoader, useNatives } = await loadModules();
	const id = 'c'.repeat(32);
	const otherId = 'd'.repeat(32);
	const order = [];

	const descriptions = {
		a: {
			i: ['./b.js'],
			b: [[0, 'fromB', 'fromB']],
			r: [],
			f: (_meta, exports, scope) =>
				async function* () {
					exports({ fromA: () => 'A', sawB: () => scope.fromB });
					yield;
					order.push('a');
				},
		},
		b: {
			i: ['./a.js'],
			b: [[0, 'fromA', 'fromA']],
			r: [],
			f: (_meta, exports, scope) =>
				async function* () {
					exports({ fromB: () => 'B', sawA: () => scope.fromA });
					yield;
					order.push('b');
				},
		},
	};

	useNatives(
		makeNatives(async (url) => {
			if (url.endsWith('/m/a.js'))
				return { ok: true, status: 200, text: async () => 'a' };
			if (url.endsWith('/m/b.js'))
				return { ok: true, status: 200, text: async () => 'b' };
			return { ok: false, status: 404, text: async () => '' };
		}),
	);

	const loader = new ModuleLoader(
		id,
		1,
		'/stomp/ch2/',
		() => [],
		(text) => descriptions[text],
	);

	const base = `chrome-extension://${id}/entry.js`;
	const a = await loader.import('./a.js', base);
	assert.equal(a.fromA, 'A');
	assert.equal(a.sawB, 'B');
	assert.deepEqual(order, ['b', 'a']);

	await assert.rejects(
		() => loader.import('./missing.js', base),
		/Failed to fetch dynamically imported module/,
	);
	await assert.rejects(
		() => loader.import(`chrome-extension://${otherId}/x.js`, base),
		/Failed to fetch dynamically imported module/,
	);
});
