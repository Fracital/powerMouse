import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { VirtualHTMLCanvasElement } from './src/vdom/mdnCanvasGraphics.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(url);
}

test('round lineCap stroke using Math.sqrt pointToSegmentDistance renders accurately', async () => {
	const { VirtualDocument, VirtualHTMLCanvasElement } = await loadModules();
	const doc = new VirtualDocument();
	const canvas = new VirtualHTMLCanvasElement(doc, 1);
	canvas.width = 40;
	canvas.height = 40;
	const ctx = canvas.getContext('2d');
	ctx.strokeStyle = '#ff0000';
	ctx.lineWidth = 6;
	ctx.lineCap = 'round';
	ctx.beginPath();
	ctx.moveTo(10, 20);
	ctx.lineTo(30, 20);
	ctx.stroke();

	// Center of line and rounded endcap pixel (x=8, y=20) are painted red.
	const center = ctx.getImageData(20, 20, 1, 1).data;
	assert.deepEqual([...center], [255, 0, 0, 255]);
	const cap = ctx.getImageData(8, 20, 1, 1).data;
	assert.deepEqual([...cap], [255, 0, 0, 255]);
	// Outside cap radius (x=4, y=20) stays transparent.
	const outside = ctx.getImageData(4, 20, 1, 1).data;
	assert.deepEqual([...outside], [0, 0, 0, 0]);
});
