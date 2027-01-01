import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadLowerer() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/realm/compartmentLowerer.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('lowerCompartmentScript caches deterministically and respects allowSloppy option', async () => {
	const {
		clearCompartmentLowerCache,
		getCompartmentLowerCacheSize,
		lowerCompartmentScript,
		rewriteTypeofDocumentAll,
	} = await loadLowerer();

	clearCompartmentLowerCache();
	assert.equal(getCompartmentLowerCacheSize(), 0);

	const source = 'const a = foo + 1; var b = bar(a); b;';
	const first = lowerCompartmentScript(source, { allowSloppy: false });
	assert.equal(first.prelowered, true);
	assert.equal(getCompartmentLowerCacheSize(), 1);
	assert.match(first.code, /__vdom_env__/);
	assert.match(first.code, /__vdom_lex__/);

	// Repeated call hits cache and returns identical output
	const second = lowerCompartmentScript(source, { allowSloppy: false });
	assert.deepEqual(second, first);
	assert.equal(getCompartmentLowerCacheSize(), 1);

	// Different allowSloppy option produces a distinct cache entry
	const sloppy = lowerCompartmentScript(source, { allowSloppy: true });
	assert.equal(sloppy.prelowered, true);
	assert.equal(getCompartmentLowerCacheSize(), 2);

	// Distinct source produces a third cache entry
	const other = lowerCompartmentScript('let x = foo; x;', {
		allowSloppy: false,
	});
	assert.equal(other.prelowered, true);
	assert.equal(getCompartmentLowerCacheSize(), 3);

	clearCompartmentLowerCache();
	assert.equal(getCompartmentLowerCacheSize(), 0);

	// rewriteTypeofDocumentAll leaves normal code unchanged and rewrites typeof checks
	assert.equal(rewriteTypeofDocumentAll('const x = 1;'), 'const x = 1;');
	const rewritten = rewriteTypeofDocumentAll(
		'if (typeof document.all === "undefined") ok();',
	);
	assert.notEqual(rewritten, 'if (typeof document.all === "undefined") ok();');
});
