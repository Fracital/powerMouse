import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadLowerer() {
	const entry = path.resolve('src/realm/compartmentLowerer.ts');
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('lowerCompartmentScript caches separately by allowSloppy and clears cleanly', async () => {
	const {
		lowerCompartmentScript,
		clearCompartmentLowerCache,
		getCompartmentLowerCacheSize,
	} = await loadLowerer();

	clearCompartmentLowerCache();
	assert.equal(getCompartmentLowerCacheSize(), 0);

	const src = 'const x = 1 + 2; x;';
	const r1 = lowerCompartmentScript(src, null);
	assert.equal(getCompartmentLowerCacheSize(), 1);
	const r2 = lowerCompartmentScript(src, { allowSloppy: false });
	assert.equal(getCompartmentLowerCacheSize(), 1);
	assert.equal(r1.code, r2.code);

	// allowSloppy: true uses a distinct cache key
	const r3 = lowerCompartmentScript(src, { allowSloppy: true });
	assert.equal(getCompartmentLowerCacheSize(), 2);
	assert.equal(typeof r3.code, 'string');

	clearCompartmentLowerCache();
	assert.equal(getCompartmentLowerCacheSize(), 0);
});

test('rewriteTypeofDocumentAll handles code, non-matching typeof, and literals', async () => {
	const { rewriteTypeofDocumentAll } = await loadLowerer();

	assert.equal(rewriteTypeofDocumentAll('typeof window'), 'typeof window');
	assert.equal(
		rewriteTypeofDocumentAll('const s = "typeof document.all";'),
		'const s = "typeof document.all";',
	);
	assert.equal(
		rewriteTypeofDocumentAll('// typeof document.all\nconst a = 1;'),
		'// typeof document.all\nconst a = 1;',
	);
	const rewritten = rewriteTypeofDocumentAll('const t = typeof document.all;');
	assert.notEqual(rewritten, 'const t = typeof document.all;');
	assert.equal(rewritten.startsWith('const t = '), true);
});
