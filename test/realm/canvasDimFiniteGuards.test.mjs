import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule() {
	const result = await build({
		entryPoints: ['src/vdom/mdnCanvasGraphics.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualOffscreenCanvas and VirtualHTMLCanvasElement guard NaN/Infinity/negative dimensions', async () => {
	const { VirtualOffscreenCanvas, VirtualHTMLCanvasElement } =
		await loadModule();

	const oc = new VirtualOffscreenCanvas(Number.NaN, Number.POSITIVE_INFINITY);
	assert.equal(oc.width, 0);
	assert.equal(oc.height, 0);
	assert.equal(oc.getPixelBuffer().byteLength, 0);

	oc.width = Number.POSITIVE_INFINITY;
	oc.height = -10;
	assert.equal(oc.width, 0);
	assert.equal(oc.height, 0);

	oc.width = 4.9;
	oc.height = 3.2;
	assert.equal(oc.width, 4);
	assert.equal(oc.height, 3);
	assert.equal(oc.getPixelBuffer().byteLength, 48);

	const hc = new VirtualHTMLCanvasElement(Number.POSITIVE_INFINITY, Number.NaN);
	assert.equal(hc.width, 0);
	assert.equal(hc.height, 0);
	assert.equal(hc.getPixelBuffer().byteLength, 0);

	hc.width = Number.POSITIVE_INFINITY;
	hc.height = Number.NEGATIVE_INFINITY;
	assert.equal(hc.width, 0);
	assert.equal(hc.height, 0);

	hc.width = 2;
	hc.height = 5;
	assert.equal(hc.getPixelBuffer().byteLength, 40);
});
