import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualOffscreenCanvas } from './src/vdom/mdnCanvasGraphics.ts';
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

test('VirtualOffscreenCanvas.convertToBlob rejects with InvalidStateError when width or height is 0', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();

	for (const [w, h] of [
		[0, 0],
		[0, 10],
		[10, 0],
	]) {
		const c = new VirtualOffscreenCanvas(w, h);
		await assert.rejects(() => c.convertToBlob({ type: 'image/png' }), {
			name: 'InvalidStateError',
		});
	}

	// Non-zero canvas still resolves to a valid image/png Blob.
	const ok = new VirtualOffscreenCanvas(4, 4);
	const blob = await ok.convertToBlob({ type: 'image/png' });
	assert.equal(blob.type, 'image/png');
	assert.ok(blob.size > 0);
});
