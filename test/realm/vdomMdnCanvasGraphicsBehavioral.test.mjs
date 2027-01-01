import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

function loadCanvas() {
	const res = esbuild.buildSync({
		entryPoints: [path.join(ROOT, 'src/vdom/mdnCanvasGraphics.ts')],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	const fn = new Function(
		'exports',
		'require',
		'module',
		res.outputFiles[0].text,
	);
	fn(mod.exports, require, mod);
	return mod.exports;
}

const api = loadCanvas();

test('mdnCanvasGraphics parses CSS colors, transforms points with DOMMatrix, and constructs ImageData', () => {
	assert.deepEqual(api.parseCssColor('#f08'), { r: 255, g: 0, b: 136, a: 1 });
	assert.deepEqual(api.parseCssColor('#112233'), { r: 17, g: 34, b: 51, a: 1 });
	assert.deepEqual(api.parseCssColor('rgba(10, 20, 30, 0.5)'), {
		r: 10,
		g: 20,
		b: 30,
		a: 0.5,
	});
	assert.deepEqual(api.parseCssColor('red'), { r: 255, g: 0, b: 0, a: 1 });
	assert.equal(api.parseCssColor('not-a-color'), null);

	const m = new api.VirtualDOMMatrix().translateSelf(10, 20).scaleSelf(2, 3);
	const p = m.transformPoint(new api.VirtualDOMPoint(3, 4));
	assert.equal(p.x, 16);
	assert.equal(p.y, 32);

	const img = new api.VirtualImageData(4, 3);
	assert.equal(img.width, 4);
	assert.equal(img.height, 3);
	assert.equal(img.data.length, 48);
});

test('VirtualHTMLCanvasElement 2D context draws pixels and encodeRgbaToPng emits valid PNG signature', () => {
	const canvas = new api.VirtualHTMLCanvasElement(4, 4);
	const ctx = canvas.getContext('2d');
	assert.ok(ctx instanceof api.VirtualCanvasRenderingContext2D);

	ctx.fillStyle = '#00ff80';
	ctx.fillRect(1, 1, 2, 2);

	const inside = ctx.getImageData(1, 1, 1, 1).data;
	assert.deepEqual(Array.from(inside), [0, 255, 128, 255]);
	const outside = ctx.getImageData(0, 0, 1, 1).data;
	assert.deepEqual(Array.from(outside), [0, 0, 0, 0]);

	const all = ctx.getImageData(0, 0, 4, 4).data;
	const png = api.encodeRgbaToPng(4, 4, all);
	assert.deepEqual(
		Array.from(png.slice(0, 8)),
		[137, 80, 78, 71, 13, 10, 26, 10],
	);
});
