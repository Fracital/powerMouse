import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return await import(url);
}

test('StompVM.Script direct code cache hits with exact contentHash and isolates filename/mode/rewriter', async () => {
	const { Script, createContext } = await loadModule('src/realm/StompVM.ts');

	const code = 'var v = 20; v + 22;';
	const s1 = new Script(code, { filename: 'a.js', executionMode: 'native' });
	assert.equal(s1.cacheHit, false);

	const s2 = new Script(code, { filename: 'a.js', executionMode: 'native' });
	assert.equal(s2.cacheHit, true);
	assert.equal(s2.contentHash, s1.contentHash);

	// Different filename misses and produces a distinct contentHash.
	const sOtherFile = new Script(code, {
		filename: 'b.js',
		executionMode: 'native',
	});
	assert.equal(sOtherFile.cacheHit, false);
	assert.notEqual(sOtherFile.contentHash, s1.contentHash);

	// Different execution mode misses.
	const sTiered = new Script(code, {
		filename: 'a.js',
		executionMode: 'tiered',
	});
	assert.equal(sTiered.cacheHit, false);
	assert.notEqual(sTiered.contentHash, s1.contentHash);

	// Different rewriter misses.
	const sRewritten = new Script(code, {
		filename: 'a.js',
		executionMode: 'native',
		rewriter: (src) => src.replace('22', '100'),
	});
	assert.equal(sRewritten.cacheHit, false);
	assert.notEqual(sRewritten.contentHash, s1.contentHash);

	const ctx = createContext({});
	assert.equal(s2.runInContext(ctx), 42);
	assert.equal(sRewritten.runInContext(ctx), 120);
});
