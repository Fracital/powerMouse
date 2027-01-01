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
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('VirtualImageData throws DOMException IndexSizeError/InvalidStateError per spec', async () => {
	const { VirtualImageData } = await loadCanvasGraphics();

	assert.throws(
		() => new VirtualImageData(0, 3),
		(err) => err instanceof DOMException && err.name === 'IndexSizeError',
	);
	assert.throws(
		() => new VirtualImageData(new Uint8ClampedArray(5), 2),
		(err) => err instanceof DOMException && err.name === 'InvalidStateError',
	);
	assert.throws(
		() => new VirtualImageData(new Uint8ClampedArray(12), 2),
		(err) => err instanceof DOMException && err.name === 'IndexSizeError',
	);
	assert.throws(
		() => new VirtualImageData(new Uint8ClampedArray(16), 2, 3),
		(err) => err instanceof DOMException && err.name === 'IndexSizeError',
	);
});

test('all 13 Virtual* classes in mdnCanvasGraphics expose Symbol.toStringTag', async () => {
	const {
		VirtualDOMPointReadOnly,
		VirtualDOMPoint,
		VirtualDOMMatrixReadOnly,
		VirtualDOMMatrix,
		VirtualImageData,
		VirtualImageBitmap,
		VirtualPath2D,
		VirtualCanvasGradient,
		VirtualCanvasPattern,
		VirtualTextMetrics,
		VirtualCanvasRenderingContext2D,
		VirtualOffscreenCanvas,
		VirtualHTMLCanvasElement,
	} = await loadCanvasGraphics();

	const offscreen = new VirtualOffscreenCanvas(2, 2);
	const htmlCanvas = new VirtualHTMLCanvasElement(2, 2);
	const ctx = htmlCanvas.getContext('2d');

	const cases = [
		[new VirtualDOMPointReadOnly(), 'DOMPointReadOnly'],
		[new VirtualDOMPoint(), 'DOMPoint'],
		[new VirtualDOMMatrixReadOnly(), 'DOMMatrixReadOnly'],
		[new VirtualDOMMatrix(), 'DOMMatrix'],
		[new VirtualImageData(2, 2), 'ImageData'],
		[new VirtualImageBitmap(1, 1, new Uint8ClampedArray(4)), 'ImageBitmap'],
		[new VirtualPath2D(), 'Path2D'],
		[new VirtualCanvasGradient('linear', [0, 0, 1, 1]), 'CanvasGradient'],
		[new VirtualCanvasPattern(offscreen, 'repeat'), 'CanvasPattern'],
		[ctx.measureText('hi'), 'TextMetrics'],
		[ctx, 'CanvasRenderingContext2D'],
		[offscreen, 'OffscreenCanvas'],
		[htmlCanvas, 'HTMLCanvasElement'],
	];

	assert.equal(cases[9][0] instanceof VirtualTextMetrics, true);
	assert.equal(cases[10][0] instanceof VirtualCanvasRenderingContext2D, true);

	for (const [instance, tag] of cases) {
		assert.equal(instance[Symbol.toStringTag], tag);
		assert.equal(Object.prototype.toString.call(instance), `[object ${tag}]`);
	}
});
