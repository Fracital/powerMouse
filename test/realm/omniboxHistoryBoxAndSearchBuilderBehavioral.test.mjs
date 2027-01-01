import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);

async function loadModule(entryPoint) {
	const res = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', res.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('omnibox visitHistory skips non-http, merges titles, evicts past cap, and forgets canonically', async () => {
	const { visitHistory } = await loadModule('src/omnibox/history.ts');
	const mem = new Map();
	const store = {
		getItem: (k) => mem.get(k) ?? null,
		setItem: (k, v) => mem.set(k, v),
		removeItem: (k) => mem.delete(k),
	};
	const h = visitHistory({ cap: 3, store });

	h.record('t1', { url: 'javascript:void(0)', title: 'Ignored' }, 1);
	assert.equal(h.visits().length, 0);

	h.record('t1', { url: 'https://example.com/a', title: 'Old A' }, 10);
	h.record('t1', { url: 'https://example.com/a', title: 'New A' }, 20);
	assert.equal(h.visits().length, 1);
	assert.equal(h.visits()[0].title, 'New A');

	h.record('t1', { url: 'https://example.com/b', title: 'B' }, 30);
	h.record('t1', { url: 'https://example.com/c', title: 'C' }, 40);
	h.record('t1', { url: 'https://example.com/d', title: 'D' }, 50);
	assert.equal(h.visits().length, 3);

	h.forget('https://EXAMPLE.COM/c');
	assert.equal(
		h.visits().some((e) => e.url.includes('/c')),
		false,
	);

	h.clear();
	assert.equal(h.visits().length, 0);
});

test('omnibox completionRows builds typed completion items', async () => {
	const { completionRows } = await loadModule('src/omnibox/box.ts');
	const rows = completionRows(['rust lang', 'rustup'], (t) => `search:${t}`);
	assert.equal(rows.length, 2);
	assert.equal(rows[0].kind, 'completion');
	assert.equal(rows[0].title, 'rust lang');
	assert.equal(rows[0].url, 'search:rust lang');
	assert.equal(rows[1].title, 'rustup');
	assert.ok(rows[0].score > rows[1].score);
});

test('SearchBuilder and searchEngine resolve URLs, local hosts, search queries, and engine templates', async () => {
	const SearchBuilder = (await loadModule('src/bootstrapper/SearchBuilder.ts'))
		.default;
	const { searchEngine } = await loadModule(
		'src/bootstrapper/searchEngines.ts',
	);

	const duck = searchEngine('duckduckgo');
	assert.ok(duck !== null);
	assert.equal(searchEngine('nonexistent-engine'), null);

	const sb = new SearchBuilder('https://search.example/?q=%s');
	assert.equal(sb.query('example.com'), 'https://example.com/');
	assert.equal(sb.query('localhost:8080'), 'http://localhost:8080/');
	assert.equal(sb.query('app.local'), 'http://app.local/');
	assert.equal(sb.query('127.0.0.1:3000'), 'http://127.0.0.1:3000/');
	assert.equal(sb.query('1.5'), 'https://search.example/?q=1.5');
	assert.equal(
		sb.query('hello world'),
		'https://search.example/?q=hello%20world',
	);
	assert.equal(
		sb.query('javascript:alert(1)'),
		'https://search.example/?q=javascript%3Aalert(1)',
	);
});
