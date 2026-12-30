import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadGraphicsMedia() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/WorkerGraphicsMediaApis.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualServiceWorkerContainer.register reads options.scope getter once', async () => {
	const mod = await loadGraphicsMedia();
	const container = new mod.VirtualServiceWorkerContainer(
		'https://example.com',
		() => 'https://example.com/',
	);
	let scopeReads = 0;
	const reg = await container.register(
		'/sw.js',
		Object.defineProperties(
			{},
			{
				scope: {
					enumerable: true,
					get() {
						scopeReads++;
						return '/app/';
					},
				},
			},
		),
	);
	assert.equal(reg.scope, 'https://example.com/app/');
	assert.equal(scopeReads, 1);
});
