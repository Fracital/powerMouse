import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleModuleGraph() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { moduleGraph } from './src/inject/dom/moduleGraph.ts';
				export { __setFetch, fetchCalls } from './src/inject/dom/loadGrants';
				export { __setLink } from './src/inject/rewriter';
				export { minted } from './src/inject/dom/sealerNatives';
			`,
			resolveDir: repoRoot,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-modulegraph-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/\.\.\/routeURL$/ }, () => ({
						path: 'stub-ru',
						namespace: 'stub-ru',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-ru' }, () => ({
						contents: `export const proxyBlobURL = (u) => u;`,
						loader: 'js',
					}));
					build.onResolve({ filter: /^\.\.\/\.\.\/scriptRoutes$/ }, () => ({
						path: 'stub-sr',
						namespace: 'stub-sr',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-sr' }, () => ({
						contents: `export const BARE_SPECIFIER = /^[a-z@][\\w@./-]*$/i;`,
						loader: 'js',
					}));
					build.onResolve({ filter: /modules\/Unroute$/ }, () => ({
						path: 'stub-unroute',
						namespace: 'stub-unroute',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-unroute' }, () => ({
						contents: `export const scopePrefix = () => 'https://proxy.test/stomp/';`,
						loader: 'js',
					}));
					build.onResolve({ filter: /rewriter$/ }, () => ({
						path: 'stub-rw',
						namespace: 'stub-rw',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-rw' }, () => ({
						contents: `
							let _link = () => null;
							export function __setLink(fn) { _link = fn; }
							export function ask(fn) { return [null, fn({ link: (s) => _link(s) })]; }
						`,
						loader: 'js',
					}));
					build.onResolve({ filter: /loadGrants$/ }, () => ({
						path: 'stub-lg',
						namespace: 'stub-lg',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-lg' }, () => ({
						contents: `
							export const fetchCalls = [];
							let _impl = () => Promise.reject(new Error('no fetch'));
							export function __setFetch(fn) { _impl = fn; }
							export function loadFetch(_c, url, load) {
								fetchCalls.push({ url, load });
								return _impl(url, load);
							}
						`,
						loader: 'js',
					}));
					build.onResolve({ filter: /DOMHooks$/ }, () => ({
						path: 'stub-dh',
						namespace: 'stub-dh',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-dh' }, () => ({
						contents: `
							export const nativeElement = {
								setAttribute(k, v) { this._attrs[k] = v; },
							};
							export const nativeNode = {
								_text: '',
								get textContent() { return this._text; },
								set textContent(v) { this._text = v; },
								appendChild(el) { this._appended.push(el); },
								removeChild(el) { this._removed.push(el); },
								dispatchEvent(ev) { this._events.push(ev); },
							};
						`,
						loader: 'js',
					}));
					build.onResolve({ filter: /MutationObserver$/ }, () => ({
						path: 'stub-mo',
						namespace: 'stub-mo',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-mo' }, () => ({
						contents: `export const hiddenMutation = (fn) => fn();`,
						loader: 'js',
					}));
					build.onResolve({ filter: /sealerNatives$/ }, () => ({
						path: 'stub-sn',
						namespace: 'stub-sn',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-sn' }, () => ({
						contents: `
							export const minted = [];
							export const sealerNatives = {
								Blob,
								URL: {},
								createObjectURL(blob) {
									const id = 'blob:mod-' + minted.length;
									minted.push({ id, blob });
									return id;
								},
							};
						`,
						loader: 'js',
					}));
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

function makeClient() {
	const imported = [];
	const docEl = { _appended: [], _removed: [] };
	const client = {
		scope: '/stomp/',
		directory: '/stomp/k1/',
		names: { client: '__stomp' },
		importIn(url) {
			imported.push(url);
			return Promise.resolve({ ok: true });
		},
		global: {
			Promise,
			Event: class {
				constructor(type) {
					this.type = type;
				}
			},
			document: {
				documentElement: docEl,
				createElement(tag) {
					return { tag, _attrs: {}, _text: '' };
				},
				getElementsByTagName() {
					return [];
				},
			},
		},
	};
	return { client, imported, docEl };
}

test('moduleGraph fetches transitive imports, rewrites routes to blob copies, and caches', async () => {
	const mod = await bundleModuleGraph();
	const { client } = makeClient();
	const aUrl = 'https://proxy.test/stomp/k1/js:genericModule/a.js';
	const bUrl = 'https://proxy.test/stomp/k1/js:genericModule/b.js';

	mod.__setFetch((url) => {
		if (url === aUrl) {
			return Promise.resolve({
				ok: true,
				status: 200,
				headers: { get: () => 'text/javascript' },
				text: () => Promise.resolve(`import "${bUrl}";`),
			});
		}
		if (url === bUrl) {
			return Promise.resolve({
				ok: true,
				status: 200,
				headers: { get: () => 'application/javascript' },
				text: () => Promise.resolve('export const b = 1;'),
			});
		}
		return Promise.resolve({
			ok: false,
			status: 404,
			headers: { get: () => '' },
		});
	});

	const g = mod.moduleGraph(client);
	const aCopy = await g.load(aUrl);
	assert.equal(aCopy, 'blob:mod-1');
	const bText = await mod.minted[0].blob.text();
	const aText = await mod.minted[1].blob.text();
	assert.equal(bText, 'export const b = 1;');
	assert.equal(aText, 'import "blob:mod-0";');

	// Second load hits cache without re-fetching
	const before = mod.fetchCalls.length;
	assert.equal(await g.load(aUrl), aCopy);
	assert.equal(mod.fetchCalls.length, before);
});

test('moduleGraph links cycles when linker accepts and injects importmap when declined', async () => {
	// Case 1: linker accepts
	{
		const mod = await bundleModuleGraph();
		const { client } = makeClient();
		const aUrl = 'https://proxy.test/stomp/k1/js:genericModule/ca.js';
		const bUrl = 'https://proxy.test/stomp/k1/js:genericModule/cb.js';
		mod.__setFetch((url) =>
			Promise.resolve({
				ok: true,
				status: 200,
				headers: { get: () => 'text/javascript' },
				text: () =>
					Promise.resolve(
						url === aUrl ? `import "${bUrl}";` : `import "${aUrl}";`,
					),
			}),
		);
		mod.__setLink(() => 'MERGED\0WRAP_A:\x01\0WRAP_B:\x01');
		const g = mod.moduleGraph(client);
		await g.load(aUrl);
		assert.equal(await mod.minted[0].blob.text(), 'MERGED');
		assert.equal(await mod.minted[1].blob.text(), 'WRAP_A:blob:mod-0');
		assert.equal(await mod.minted[2].blob.text(), 'WRAP_B:blob:mod-0');
	}

	// Case 2: linker declines -> importmap appended & removed
	{
		const mod = await bundleModuleGraph();
		const { client, docEl } = makeClient();
		const aUrl = 'https://proxy.test/stomp/k1/js:genericModule/da.js';
		const bUrl = 'https://proxy.test/stomp/k1/js:genericModule/db.js';
		mod.__setFetch((url) =>
			Promise.resolve({
				ok: true,
				status: 200,
				headers: { get: () => 'text/javascript' },
				text: () =>
					Promise.resolve(
						url === aUrl ? `import "${bUrl}";` : `import "${aUrl}";`,
					),
			}),
		);
		mod.__setLink(() => null);
		const g = mod.moduleGraph(client);
		await g.load(aUrl);
		assert.equal(docEl._appended.length, 1);
		assert.equal(docEl._removed.length, 1);
		assert.equal(docEl._appended[0]._attrs.type, 'importmap');
		const mapJson = JSON.parse(docEl._appended[0]._text);
		assert.ok(mapJson.imports[aUrl]);
	}
});

test('moduleGraph rejects bad MIME, handles inline run/error, and delegates external import()', async () => {
	const mod = await bundleModuleGraph();
	const { client, imported } = makeClient();
	const badUrl = 'https://proxy.test/stomp/k1/js:genericModule/bad.js';
	mod.__setFetch(() =>
		Promise.resolve({
			ok: true,
			status: 200,
			headers: { get: () => 'text/plain' },
			text: () => Promise.resolve('nope'),
		}),
	);

	const g = mod.moduleGraph(client);
	await assert.rejects(() => g.load(badUrl), TypeError);

	// inline() stub & error event dispatch on failed import
	const scriptEl = { _events: [] };
	const stub = g.inline(`import "${badUrl}";`, scriptEl);
	assert.equal(stub, 'await __stomp.runModule(1);');
	await g.run(1);
	assert.equal(scriptEl._events.length, 1);
	assert.equal(scriptEl._events[0].type, 'error');
	assert.equal(imported.length, 0);

	// external specifier delegates to native()
	let nativeCalled = false;
	await g.import('https://external.test/mod.js', () => {
		nativeCalled = true;
		return Promise.resolve('ext');
	});
	assert.equal(nativeCalled, true);
});
