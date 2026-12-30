import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadResumableRuntime() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/ResumableRuntime.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('buildViewportRequestHeaders guards NaN and non-finite viewport dimensions', async () => {
	const mod = await loadResumableRuntime();
	const headers = Object.fromEntries(
		mod.buildViewportRequestHeaders({
			width: Number.NaN,
			height: Number.POSITIVE_INFINITY,
			dpr: Number.NaN,
			screenWidth: Number.NaN,
			screenHeight: 800,
		}),
	);
	const vp = Object.values(headers).find(
		(v) => v.includes('x') && v.includes('dpr='),
	);
	assert.ok(vp, 'viewport header present');
	assert.doesNotMatch(vp, /NaN|Infinity/);
	assert.doesNotMatch(vp, /;sw=/);
	assert.match(vp, /dpr=1$/);
});
