import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCanvasGraphics() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/mdnCanvasGraphics.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('VirtualHTMLCanvasElement manages dimensions, 2d context caching, unsupported context null, and resize clear', async () => {
	const { VirtualHTMLCanvasElement } = await loadCanvasGraphics();
	const canvas = new VirtualHTMLCanvasElement();

	assert.equal(canvas.width, 300);
	assert.equal(canvas.height, 150);
	canvas.width = 16;
	canvas.height = 16;

	const ctx1 = canvas.getContext('2d');
	const ctx2 = canvas.getContext('2d');
	assert.ok(ctx1);
	assert.equal(ctx1, ctx2);
	assert.equal(canvas.getContext('nonexistent-ctx'), null);

	ctx1.fillStyle = '#ff0000';
	ctx1.fillRect(0, 0, 16, 16);
	assert.deepEqual([...ctx1.getImageData(2, 2, 1, 1).data], [255, 0, 0, 255]);

	// Reassigning width resets the backing bitmap.
	canvas.width = 16;
	assert.deepEqual([...ctx1.getImageData(2, 2, 1, 1).data], [0, 0, 0, 0]);
});

test('VirtualHTMLCanvasElement toDataURL and toBlob encode valid PNG output', async () => {
	const { VirtualHTMLCanvasElement } = await loadCanvasGraphics();
	const canvas = new VirtualHTMLCanvasElement();
	canvas.width = 4;
	canvas.height = 4;

	const url = canvas.toDataURL('image/png');
	assert.ok(url.startsWith('data:image/png;base64,'));

	const blob = await new Promise((resolve) =>
		canvas.toBlob(resolve, 'image/png'),
	);
	assert.ok(blob);
	assert.equal(blob.type, 'image/png');
	assert.ok(blob.size > 8);
});
