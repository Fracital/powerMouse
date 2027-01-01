import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualXMLHttpRequest, VirtualResponse } from './src/realm/mdnWebPlatform.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('VirtualXMLHttpRequest send called twice throws InvalidStateError and fires loadend once (E213)', async () => {
	const { VirtualXMLHttpRequest, VirtualResponse } = await loadModules();
	const xhr = new VirtualXMLHttpRequest({
		transport: async () => new VirtualResponse('done', { status: 200 }),
	});

	assert.equal(xhr.responseType, '');
	assert.equal(xhr.responseURL, '');

	let loadEndCount = 0;
	const finished = new Promise((resolve, reject) => {
		xhr.addEventListener('loadend', () => {
			loadEndCount++;
			resolve();
		});
		xhr.addEventListener('error', () => reject(new Error('unexpected error')));
	});

	xhr.open('GET', 'https://example.com/once');
	xhr.send();
	assert.throws(() => xhr.send(), { name: 'InvalidStateError' });

	await finished;
	assert.equal(loadEndCount, 1);
	assert.equal(xhr.readyState, 4);
	assert.equal(xhr.responseText, 'done');
});
