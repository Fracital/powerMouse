import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

test('VirtualResponse.redirect coerces status once and validates finite redirect code', async () => {
	const out = await esbuild.build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`
	);
	let calls = 0;
	const statusObj = {
		valueOf() {
			calls++;
			return 200;
		},
	};
	assert.throws(
		() => mod.VirtualResponse.redirect('https://example.test/', statusObj),
		RangeError,
	);
	assert.equal(calls, 1);
	assert.throws(
		() => mod.VirtualResponse.redirect('https://example.test/', NaN),
		RangeError,
	);
	const res = mod.VirtualResponse.redirect('https://example.test/', '307');
	assert.equal(res.status, 307);
});
