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

test('lowerCompartmentScript direct source cache isolates allowSloppy and clears cleanly', async () => {
	const { lowerCompartmentScript, clearLowerCache } = await loadModule(
		'src/realm/compartmentLowerer.ts',
	);

	const src = 'var total = 1 + 2; function add(a) { return a + total; }\n';

	const sloppy1 = lowerCompartmentScript(src, { allowSloppy: true });
	const sloppy2 = lowerCompartmentScript(src, { allowSloppy: true });
	assert.equal(sloppy1.prelowered, true);
	assert.equal(sloppy1, sloppy2);

	const strict1 = lowerCompartmentScript(src, { allowSloppy: false });
	const strict2 = lowerCompartmentScript(src, { allowSloppy: false });
	assert.equal(strict1.prelowered, true);
	assert.equal(strict1, strict2);
	assert.ok(strict1.code.startsWith("'use strict';\n"));
	assert.equal(sloppy1.code.startsWith("'use strict';\n"), false);
	assert.equal(strict1.code, `'use strict';\n${sloppy1.code}`);

	// Distinct source strings never collide.
	const src2 = 'var total = 1 + 3; function add(a) { return a + total; }\n';
	const other = lowerCompartmentScript(src2, { allowSloppy: true });
	assert.notEqual(other.code, sloppy1.code);

	// Clearing cache drops both maps cleanly.
	if (typeof clearLowerCache === 'function') {
		clearLowerCache();
		const after = lowerCompartmentScript(src, { allowSloppy: true });
		assert.equal(after.code, sloppy1.code);
	}
});
