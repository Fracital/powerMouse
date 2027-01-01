import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const rwSrc = fs.readFileSync('src/direct/rewriteWorker.ts', 'utf8');
	const res1 = await esbuild.build({
		stdin: {
			contents: `${rwSrc}\nexport { parseAskedSpecifier, buildDirectCfg };\n`,
			resolveDir: 'src/direct',
			sourcefile: 'rewriteWorker.ts',
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const res2 = await esbuild.build({
		stdin: {
			contents: `export { DirectCache } from './src/direct/cache.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const rwMod = await import(
		'data:text/javascript;base64,' +
			Buffer.from(res1.outputFiles[0].text).toString('base64')
	);
	const cacheMod = await import(
		'data:text/javascript;base64,' +
			Buffer.from(res2.outputFiles[0].text).toString('base64')
	);
	return { ...rwMod, ...cacheMod };
}

function makeEntry(url, size) {
	return {
		url,
		status: 200,
		statusText: 'OK',
		contentType: 'application/javascript',
		headers: {},
		bytes: new Uint8Array(size),
		size,
		expiresAt: 0,
	};
}

test('parseAskedSpecifier and buildDirectCfg format direct rewriter config and imports', async () => {
	const { parseAskedSpecifier, buildDirectCfg } = await loadModules();

	assert.equal(parseAskedSpecifier('6:static./mod.js'), './mod.js');
	assert.equal(
		parseAskedSpecifier('7:dynamichttps://cdn.example/a.js'),
		'https://cdn.example/a.js',
	);
	assert.equal(parseAskedSpecifier('./plain.js'), './plain.js');
	assert.equal(parseAskedSpecifier('bad:./x.js'), 'bad:./x.js');

	const cfgDefault = buildDirectCfg('$s$d');
	assert.match(cfgDefault, /^api\t\$s\$d\n/);
	assert.match(cfgDefault, /pass\.imports\t0\n/);
	assert.match(cfgDefault, /pass\.functionMarks\t0\n/);

	const cfgImports = buildDirectCfg('$s$d', true);
	assert.match(cfgImports, /pass\.imports\t1\n/);
});

test('DirectCache enforces LRU refresh, set eviction, and addBytes budget eviction', async () => {
	const { DirectCache } = await loadModules();
	const cache = new DirectCache(100, 60_000);

	cache.set('https://a.example/1.js', makeEntry('https://a.example/1.js', 40));
	cache.set('https://a.example/2.js', makeEntry('https://a.example/2.js', 40));
	assert.equal(cache.stats().bytesCached, 80);
	assert.equal(cache.stats().entries, 2);

	// Touch 1.js so 2.js becomes oldest
	assert.ok(cache.get('https://a.example/1.js'));
	assert.equal(cache.stats().hits, 1);

	// Inserting 3.js (40B) evicts 2.js (oldest), keeping 1.js + 3.js (80B)
	cache.set('https://a.example/3.js', makeEntry('https://a.example/3.js', 40));
	assert.equal(cache.get('https://a.example/2.js'), undefined);
	assert.ok(cache.get('https://a.example/1.js'));
	assert.ok(cache.get('https://a.example/3.js'));

	// addBytes pushes total past 100B, evicting oldest (1.js)
	cache.addBytes('https://a.example/3.js', 30);
	assert.equal(cache.get('https://a.example/1.js'), undefined);
	assert.ok(cache.get('https://a.example/3.js'));
	assert.equal(cache.stats().bytesCached, 70);
	assert.equal(cache.stats().entries, 1);

	// Oversized entries (> maxBytes / 2) are skipped
	cache.set(
		'https://a.example/big.js',
		makeEntry('https://a.example/big.js', 60),
	);
	assert.equal(cache.get('https://a.example/big.js'), undefined);
});
