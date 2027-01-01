import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadMediaLoads() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					recordCrossedMedia,
					mediaCrossed,
					registerMediaLoads,
				} from './src/server/mediaLoads.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('mediaCrossed records crossed URLs in memory, strips hash, returns false on miss, and registers route', async () => {
	const { recordCrossedMedia, mediaCrossed, registerMediaLoads } =
		await loadMediaLoads();

	assert.equal(
		await mediaCrossed('https://proxy.example/r/missing.mp4'),
		false,
	);

	await recordCrossedMedia('https://proxy.example/r/video.mp4#t=10');
	assert.equal(await mediaCrossed('https://proxy.example/r/video.mp4'), true);
	assert.equal(
		await mediaCrossed('https://proxy.example/r/video.mp4#t=30'),
		true,
	);
	assert.equal(await mediaCrossed('https://proxy.example/r/other.mp4'), false);

	// Registering route binds /media/crossed
	const routes = new Map();
	registerMediaLoads({ routes });
	let handler;
	for (const [pat, fn] of routes) {
		if (pat instanceof RegExp && pat.test('/media/crossed')) handler = fn;
	}
	assert.equal(typeof handler, 'function');
	const hitRes = await handler(
		new Request('https://proxy.example/media/crossed', {
			method: 'POST',
			body: JSON.stringify(['https://proxy.example/r/video.mp4#end']),
		}),
	);
	assert.equal(await hitRes.json(), true);

	const missRes = await handler(
		new Request('https://proxy.example/media/crossed', {
			method: 'POST',
			body: JSON.stringify(['https://proxy.example/r/nope.mp4']),
		}),
	);
	assert.equal(await missRes.json(), false);
});
