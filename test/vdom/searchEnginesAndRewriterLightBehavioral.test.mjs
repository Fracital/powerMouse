import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule(entryPoint) {
	const result = await build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('searchEngines resolves engines by id and SearchBuilder template and rejects unknowns', async () => {
	const { SEARCH_ENGINES, searchEngine } = await loadModule(
		'src/bootstrapper/searchEngines.ts',
	);

	assert.ok(SEARCH_ENGINES.length >= 5);
	for (const engine of SEARCH_ENGINES) {
		assert.equal(searchEngine(engine.id)?.id, engine.id);
		assert.ok(engine.search.includes('%s'));
		assert.ok(engine.suggest.includes('%s'));
	}

	assert.equal(
		searchEngine('https://search.brave.com/search?q=%s')?.id,
		'brave',
	);
	assert.equal(searchEngine('http://google.com/search?q=%s')?.id, 'google');
	assert.equal(
		searchEngine('https://www.google.com/search?q=%s')?.id,
		'google',
	);
	assert.equal(searchEngine('unknown-engine'), null);
	assert.equal(searchEngine('https://other.example/search?q=%s'), null);
	assert.equal(searchEngine(''), null);
});

test('SearchBuilder normalizes URLs, upgrades public hosts to https, and encodes search queries', async () => {
	const { default: SearchBuilder } = await loadModule(
		'src/bootstrapper/SearchBuilder.ts',
	);

	const builder = new SearchBuilder('https://search.example/q?text=%s');
	assert.equal(
		builder.query('https://example.com/a b'),
		'https://example.com/a%20b',
	);
	assert.equal(builder.query('example.com'), 'https://example.com/');
	assert.equal(builder.query('localhost:3000'), 'http://localhost:3000/');
	assert.equal(builder.query('127.0.0.1:8080/hi'), 'http://127.0.0.1:8080/hi');
	assert.equal(builder.query('[::1]:9000'), 'http://[::1]:9000/');
	assert.equal(
		builder.query('javascript:alert(1)'),
		'https://search.example/q?text=javascript%3Aalert(1)',
	);
	assert.equal(
		builder.query('hello world'),
		'https://search.example/q?text=hello%20world',
	);
	assert.equal(builder.query('   '), 'https://search.example/q?text=');
});

test('rewriterLight captures errors in run(), tracks stopped/needs, and falls back without wasm', async () => {
	const { library, run, stopped } = await loadModule('src/rewriterLight.ts');

	// run() captures thrown Error and returns fallback
	assert.equal(
		run(() => {
			throw new Error('boom-light');
		}, 'fallback'),
		'fallback',
	);
	assert.equal(
		run(() => 'ok', 'fallback'),
		'ok',
	);

	const lib = library({});
	assert.equal(lib.error(), '');
	assert.equal(lib.needs(), false);
	assert.equal(lib.suffixList(), '');
	assert.equal(lib.domain('sub.example.com'), null);
	assert.equal(lib.publicSuffix('sub.example.com'), null);

	// After stopped() with no wasm module loaded, needs() flips true
	stopped();
	assert.equal(lib.needs(), true);

	// Running another call clears needs() and error(); css() returns null without a CSS module
	assert.equal(lib.count(0), 0);
	assert.equal(lib.error(), '');
	assert.equal(lib.css('', 'body{color:red}', 'stylesheet'), null);
});
