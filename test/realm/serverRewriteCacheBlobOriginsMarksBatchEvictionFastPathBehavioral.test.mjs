import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entry) {
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64');
	return import(url);
}

test('rewriteCache, blobOrigins, and cacheMarks use single-iterator 1/8 batch eviction', () => {
	const rc = readFileSync('src/server/rewriteCache.ts', 'utf8');
	assert.ok(!rc.includes('this.#partitionKeys.keys().next().value'));

	const bo = readFileSync('src/server/blobOrigins.ts', 'utf8');
	assert.ok(!bo.includes('parsedOrigins.keys().next().value'));

	const cm = readFileSync('src/server/cacheMarks.ts', 'utf8');
	assert.ok(!cm.includes('marks.keys().next().value'));
});

test('cacheMarkOf stays deterministic across >4096 site eviction churn', async () => {
	const cm = await loadModule('src/server/cacheMarks.ts');
	cm.useCacheSecret('0'.repeat(64));

	const m0 = cm.cacheMarkOf('https://s0.example');
	assert.equal(m0.length, 16);
	for (let i = 1; i < 4200; i++) {
		const m = cm.cacheMarkOf(`https://s${i}.example`);
		assert.equal(m.length, 16);
	}
	assert.equal(cm.cacheMarkOf('https://s0.example'), m0);
});
