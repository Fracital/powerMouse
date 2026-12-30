import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}mdn-canvas-graphics-bundle.mjs`;

await esbuild.build({
	entryPoints: [`${root}src/vdom/mdnCanvasGraphics.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const mod = await import(pathToFileURL(bundlePath).href);
const {
	VirtualDOMPointReadOnly,
	VirtualDOMPoint,
	VirtualDOMMatrixReadOnly,
	VirtualDOMMatrix,
	VirtualImageData,
	VirtualPath2D,
	VirtualCanvasRenderingContext2D,
	VirtualHTMLCanvasElement,
	VirtualOffscreenCanvas,
	VirtualImageBitmap,
} = mod;

function pixelAt(ctx, x, y) {
	const img = ctx.getImageData(x, y, 1, 1);
	return Array.from(img.data);
}

function approxEqual(actual, expected, eps = 1e-6) {
	assert.ok(
		Math.abs(actual - expected) <= eps,
		`expected ${actual} to be within ${eps} of ${expected}`,
	);
}

describe('VirtualDOMPointReadOnly and VirtualDOMPoint', () => {
	test('defaults, fromPoint, toJSON, and matrixTransform', () => {
		const p0 = new VirtualDOMPointReadOnly();
		assert.deepEqual(p0.toJSON(), { x: 0, y: 0, z: 0, w: 1 });

		const p1 = VirtualDOMPointReadOnly.fromPoint({ x: 3, y: 4 });
		assert.equal(p1.x, 3);
		assert.equal(p1.y, 4);
		assert.equal(p1.z, 0);
		assert.equal(p1.w, 1);

		const m = new VirtualDOMMatrix().translate(10, 20).scale(2, 3);
		const transformed = p1.matrixTransform(m);
		assert.ok(transformed instanceof VirtualDOMPoint);
		approxEqual(transformed.x, 16);
		approxEqual(transformed.y, 32);

		const mutable = VirtualDOMPoint.fromPoint({ x: 1, y: 2, z: 3, w: 1 });
		mutable.x = 7;
		mutable.y = 8;
		mutable.z = 9;
		mutable.w = 2;
		assert.deepEqual(mutable.toJSON(), { x: 7, y: 8, z: 9, w: 2 });
	});
});

describe('VirtualDOMMatrixReadOnly and VirtualDOMMatrix', () => {
	test('identity, translate, scale, rotate, multiply, and inverse', () => {
		const id = new VirtualDOMMatrixReadOnly();
		assert.equal(id.is2D, true);
		assert.equal(id.isIdentity, true);
		assert.equal(id.a, 1);
		assert.equal(id.d, 1);
		assert.equal(id.m44, 1);

		const t = id.translate(5, -3);
		assert.equal(id.isIdentity, true);
		assert.equal(t.isIdentity, false);
		assert.equal(t.e, 5);
		assert.equal(t.f, -3);

		const rot90 = new VirtualDOMMatrix().rotate(90);
		const pt = rot90.transformPoint({ x: 10, y: 0 });
		approxEqual(pt.x, 0);
		approxEqual(pt.y, 10);

		const composed = new VirtualDOMMatrix()
			.translate(10, 5)
			.rotate(90)
			.scale(2, 4);
		const inv = composed.inverse();
		const prod = composed.multiply(inv);
		approxEqual(prod.a, 1);
		approxEqual(prod.b, 0);
		approxEqual(prod.c, 0);
		approxEqual(prod.d, 1);
		approxEqual(prod.e, 0);
		approxEqual(prod.f, 0);
	});

	test('mutable Self methods, fromMatrix, 3D ops, and singular inverse', () => {
		const m = VirtualDOMMatrix.fromMatrix({
			a: 1,
			b: 0,
			c: 0,
			d: 1,
			e: 2,
			f: 3,
		});
		m.translateSelf(4, 5).scaleSelf(2, 3).rotateSelf(90);
		const json = m.toJSON();
		assert.equal(json.e, 6);
		assert.equal(json.f, 8);
		assert.equal(json.is2D, true);

		const m3d = new VirtualDOMMatrix().translate(1, 2, 3);
		assert.equal(m3d.is2D, false);
		assert.equal(m3d.m43, 3);
		const inv3d = m3d.inverse();
		approxEqual(inv3d.m41, -1);
		approxEqual(inv3d.m42, -2);
		approxEqual(inv3d.m43, -3);

		const singular = new VirtualDOMMatrix([0, 0, 0, 0, 0, 0]);
		singular.invertSelf();
		assert.ok(Number.isNaN(singular.a));
		assert.ok(Number.isNaN(singular.d));

		let is2DReads = 0;
		const forced3D = VirtualDOMMatrix.fromMatrix({
			get is2D() {
				is2DReads++;
				return 0;
			},
		});
		assert.equal(is2DReads, 1);
		assert.equal(forced3D.is2D, false);
		assert.throws(
			() => VirtualDOMMatrix.fromMatrix({ m43: 5, is2D: 1 }),
			TypeError,
		);
	});
});

describe('VirtualImageData', () => {
	test('dimension and buffer constructors with colorSpace', () => {
		const a = new VirtualImageData(4, 3);
		assert.equal(a.width, 4);
		assert.equal(a.height, 3);
		assert.equal(a.data.length, 48);
		assert.equal(a.colorSpace, 'srgb');

		const buf = new Uint8ClampedArray(2 * 2 * 4);
		buf[0] = 255;
		buf[3] = 255;
		const b = new VirtualImageData(buf, 2, 2, { colorSpace: 'display-p3' });
		assert.equal(b.width, 2);
		assert.equal(b.height, 2);
		assert.equal(b.colorSpace, 'display-p3');
		assert.equal(b.data[0], 255);

		assert.throws(() => new VirtualImageData(0, 5), RangeError);
		assert.throws(
			() => new VirtualImageData(new Uint8ClampedArray(10), 2),
			RangeError,
		);
	});
});

describe('VirtualCanvasRenderingContext2D rasterization', () => {
	test('fillRect, clearRect, and strokeRect write exact RGBA pixels', () => {
		const canvas = new VirtualHTMLCanvasElement(20, 20);
		const ctx = canvas.getContext('2d');
		assert.ok(ctx instanceof VirtualCanvasRenderingContext2D);

		ctx.fillStyle = '#ff0000';
		ctx.fillRect(2, 2, 10, 10);
		assert.deepEqual(pixelAt(ctx, 2, 2), [255, 0, 0, 255]);
		assert.deepEqual(pixelAt(ctx, 11, 11), [255, 0, 0, 255]);
		assert.deepEqual(pixelAt(ctx, 1, 1), [0, 0, 0, 0]);
		assert.deepEqual(pixelAt(ctx, 12, 12), [0, 0, 0, 0]);

		ctx.clearRect(4, 4, 4, 4);
		assert.deepEqual(pixelAt(ctx, 5, 5), [0, 0, 0, 0]);
		assert.deepEqual(pixelAt(ctx, 3, 3), [255, 0, 0, 255]);

		ctx.strokeStyle = 'rgb(0, 255, 0)';
		ctx.lineWidth = 2;
		ctx.strokeRect(14, 2, 4, 10);
		// Border pixels are green, interior of strokeRect stays transparent.
		assert.deepEqual(pixelAt(ctx, 14, 2), [0, 255, 0, 255]);
		assert.deepEqual(pixelAt(ctx, 16, 7), [0, 0, 0, 0]);
	});

	test('arc and roundRect rasterize curved shapes accurately', () => {
		const canvas = new VirtualHTMLCanvasElement(40, 40);
		const ctx = canvas.getContext('2d');

		// Circle centered at (20, 20), radius 10.
		ctx.fillStyle = '#0000ff';
		ctx.beginPath();
		ctx.arc(20, 20, 10, 0, Math.PI * 2);
		ctx.fill();

		assert.deepEqual(pixelAt(ctx, 20, 20), [0, 0, 255, 255]);
		assert.deepEqual(pixelAt(ctx, 28, 20), [0, 0, 255, 255]);
		// Outside the circle at the bounding box corner (10, 10).
		assert.deepEqual(pixelAt(ctx, 10, 10), [0, 0, 0, 0]);

		// RoundRect at (0, 0, 20, 20) with radius 8 on a fresh canvas.
		ctx.reset();
		ctx.fillStyle = '#00ff00';
		ctx.beginPath();
		ctx.roundRect(0, 0, 20, 20, 8);
		ctx.fill();

		// Center is filled; extreme top-left corner (0, 0) is rounded away.
		assert.deepEqual(pixelAt(ctx, 10, 10), [0, 255, 0, 255]);
		assert.deepEqual(pixelAt(ctx, 0, 0), [0, 0, 0, 0]);
		assert.deepEqual(pixelAt(ctx, 19, 19), [0, 0, 0, 0]);
	});

	test('alpha blending and globalCompositeOperation', () => {
		const canvas = new VirtualHTMLCanvasElement(10, 10);
		const ctx = canvas.getContext('2d');

		ctx.fillStyle = 'rgb(200, 0, 0)';
		ctx.fillRect(0, 0, 10, 10);

		ctx.globalAlpha = 0.5;
		ctx.fillStyle = 'rgb(0, 0, 200)';
		ctx.fillRect(0, 0, 10, 10);

		// 50% blue over opaque red -> (100, 0, 100, 255).
		const blended = pixelAt(ctx, 5, 5);
		assert.equal(blended[0], 100);
		assert.equal(blended[1], 0);
		assert.equal(blended[2], 100);
		assert.equal(blended[3], 255);

		// destination-out erases pixels.
		ctx.globalAlpha = 1;
		ctx.globalCompositeOperation = 'destination-out';
		ctx.fillStyle = '#000000';
		ctx.fillRect(2, 2, 3, 3);
		assert.deepEqual(pixelAt(ctx, 3, 3), [0, 0, 0, 0]);
		assert.deepEqual(pixelAt(ctx, 0, 0), [100, 0, 100, 255]);
	});

	test('save/restore preserves transform stack, styles, and clip mask', () => {
		const canvas = new VirtualHTMLCanvasElement(30, 30);
		const ctx = canvas.getContext('2d');

		ctx.fillStyle = '#ff0000';
		ctx.save();
		ctx.translate(10, 10);
		ctx.scale(2, 2);
		ctx.fillStyle = '#0000ff';

		const ctm = ctx.getTransform();
		assert.equal(ctm.a, 2);
		assert.equal(ctm.d, 2);
		assert.equal(ctm.e, 10);
		assert.equal(ctm.f, 10);

		// Clip to local (0, 0, 3, 3) -> device (10..16, 10..16).
		ctx.beginPath();
		ctx.rect(0, 0, 3, 3);
		ctx.clip();

		// Fill local (0, 0, 10, 10) -> clipped to (10..16, 10..16).
		ctx.fillRect(0, 0, 10, 10);
		assert.deepEqual(pixelAt(ctx, 12, 12), [0, 0, 255, 255]);
		assert.deepEqual(pixelAt(ctx, 20, 20), [0, 0, 0, 0]);

		ctx.restore();
		assert.equal(ctx.fillStyle, '#ff0000');
		assert.equal(ctx.getTransform().isIdentity, true);

		// Clip is gone after restore, so (20, 20) can now be filled red.
		ctx.fillRect(19, 19, 3, 3);
		assert.deepEqual(pixelAt(ctx, 20, 20), [255, 0, 0, 255]);
	});

	test('getImageData and putImageData roundtrip ignores CTM and globalAlpha', () => {
		const canvas = new VirtualHTMLCanvasElement(12, 12);
		const ctx = canvas.getContext('2d');

		const img = ctx.createImageData(2, 2);
		for (let i = 0; i < img.data.length; i += 4) {
			img.data[i] = 12;
			img.data[i + 1] = 34;
			img.data[i + 2] = 56;
			img.data[i + 3] = 200;
		}

		ctx.translate(5, 5);
		ctx.globalAlpha = 0.1;
		ctx.putImageData(img, 1, 1);

		const readBack = ctx.getImageData(1, 1, 2, 2);
		assert.deepEqual(Array.from(readBack.data), Array.from(img.data));
		assert.deepEqual(pixelAt(ctx, 6, 6), [0, 0, 0, 0]);

		// Non-finite coords coerce to 0; zero dimensions throw IndexSizeError.
		ctx.putImageData(img, Number.NaN, 0);
		assert.deepEqual(
			Array.from(ctx.getImageData(Number.POSITIVE_INFINITY, 0, 1, 1).data),
			[12, 34, 56, 200],
		);
		assert.throws(() => ctx.createImageData(0, 2), { name: 'IndexSizeError' });
		assert.throws(() => ctx.getImageData(0, 0, 0, 2), {
			name: 'IndexSizeError',
		});
		assert.throws(() => ctx.getImageData(0, 0, Number.NaN, 2), {
			name: 'IndexSizeError',
		});
		const grad = ctx.createLinearGradient(0, 0, 1, 1);
		let colorCoercions = 0;
		const badColor = {
			toString() {
				colorCoercions++;
				return 'not-a-color';
			},
		};
		assert.throws(() => grad.addColorStop(0, badColor), {
			name: 'SyntaxError',
		});
		assert.equal(colorCoercions, 1);
		assert.throws(() => canvas.transferControlToOffscreen(), {
			name: 'InvalidStateError',
		});
	});

	test('Path2D addPath, bezierCurveTo, ellipse, isPointInPath, and lineDash', () => {
		const canvas = new VirtualHTMLCanvasElement(40, 40);
		const ctx = canvas.getContext('2d');

		const p = new VirtualPath2D();
		p.rect(2, 2, 10, 10);

		const combined = new VirtualPath2D();
		combined.addPath(p, new VirtualDOMMatrix().translate(15, 0));

		ctx.fillStyle = '#123456';
		ctx.fill(combined);
		assert.deepEqual(pixelAt(ctx, 20, 6), [0x12, 0x34, 0x56, 255]);
		assert.deepEqual(pixelAt(ctx, 5, 6), [0, 0, 0, 0]);

		assert.equal(ctx.isPointInPath(combined, 20, 6), true);
		assert.equal(ctx.isPointInPath(combined, 5, 6), false);

		// Even-odd winding rule punches a hole in concentric rects.
		const donut = new VirtualPath2D();
		donut.rect(0, 0, 20, 20);
		donut.rect(5, 5, 10, 10);
		assert.equal(ctx.isPointInPath(donut, 10, 10, 'nonzero'), true);
		assert.equal(ctx.isPointInPath(donut, 10, 10, 'evenodd'), false);
		assert.equal(ctx.isPointInPath(donut, 2, 2, 'evenodd'), true);

		// Line dash odd array duplicates per spec.
		ctx.setLineDash([4, 2, 1]);
		assert.deepEqual(ctx.getLineDash(), [4, 2, 1, 4, 2, 1]);

		// Curves & ellipse populate path without throwing.
		const curve = new VirtualPath2D();
		curve.moveTo(0, 0);
		curve.bezierCurveTo(10, 0, 10, 20, 20, 20);
		curve.quadraticCurveTo(30, 20, 30, 30);
		curve.ellipse(20, 20, 8, 4, 0, 0, Math.PI * 2);
		ctx.strokeStyle = '#ff00ff';
		ctx.lineWidth = 2;
		ctx.stroke(curve);
		assert.deepEqual(pixelAt(ctx, 28, 20), [255, 0, 255, 255]);
	});

	test('Path2D self-addPath terminates and fill/clip avoid cloning under CTM', () => {
		const self = new VirtualPath2D();
		self.rect(1, 1, 4, 4);
		const before = self.getSubpaths().length;
		self.addPath(self, new VirtualDOMMatrix().translate(10, 0));
		assert.equal(self.getSubpaths().length, before * 2);

		const canvas = new VirtualHTMLCanvasElement(30, 30);
		const ctx = canvas.getContext('2d');
		const origPoints = self.getSubpaths()[0].points.map((pt) => ({ ...pt }));

		// Non-identity CTM fill(path) and clip(path) must transform without calling addPath or mutating path.
		const origAddPath = VirtualPath2D.prototype.addPath;
		let addPathCalls = 0;
		VirtualPath2D.prototype.addPath = function (...args) {
			addPathCalls++;
			return origAddPath.apply(this, args);
		};
		try {
			ctx.save();
			ctx.translate(2, 3);
			ctx.scale(2, 2);
			ctx.fillStyle = '#00ff00';
			ctx.fill(self);
			// First rect (1..5, 1..5) scaled by 2 and translated by (2, 3) -> (4..12, 5..13).
			assert.deepEqual(pixelAt(ctx, 6, 7), [0, 255, 0, 255]);
			assert.deepEqual(pixelAt(ctx, 2, 2), [0, 0, 0, 0]);
			// Second rect (11..15, 1..5) -> (24..32, 5..13).
			assert.deepEqual(pixelAt(ctx, 26, 7), [0, 255, 0, 255]);

			ctx.clip(self);
			ctx.fillStyle = '#ff0000';
			ctx.fillRect(0, 0, 30, 30);
			assert.deepEqual(pixelAt(ctx, 6, 7), [255, 0, 0, 255]);
			assert.deepEqual(pixelAt(ctx, 18, 7), [0, 0, 0, 0]);
			ctx.restore();

			// Identity CTM fill(path) also avoids addPath.
			ctx.fillStyle = '#0000ff';
			ctx.fill(self);
			assert.deepEqual(pixelAt(ctx, 2, 2), [0, 0, 255, 255]);
			assert.equal(addPathCalls, 0);
		} finally {
			VirtualPath2D.prototype.addPath = origAddPath;
		}
		assert.deepEqual(self.getSubpaths()[0].points, origPoints);
	});

	test('measureText, fillText, strokeText, and linearGradient', () => {
		const canvas = new VirtualHTMLCanvasElement(60, 24);
		const ctx = canvas.getContext('2d');
		ctx.font = '14px sans-serif';
		const metrics = ctx.measureText('HI');
		assert.ok(metrics.width > 0);

		ctx.fillStyle = '#ffffff';
		ctx.textBaseline = 'top';
		ctx.fillText('HI', 2, 2);
		const img = ctx.getImageData(0, 0, 60, 24);
		let litPixels = 0;
		for (let i = 3; i < img.data.length; i += 4) {
			if (img.data[i] > 0) litPixels++;
		}
		assert.ok(
			litPixels > 10,
			`expected text to paint pixels, got ${litPixels}`,
		);

		const grad = ctx.createLinearGradient(0, 0, 10, 0);
		grad.addColorStop(0, '#000000');
		grad.addColorStop(1, '#ffffff');
		ctx.fillStyle = grad;
		ctx.fillRect(0, 16, 10, 4);
		const left = pixelAt(ctx, 0, 18);
		const right = pixelAt(ctx, 9, 18);
		assert.ok(left[0] < 40);
		assert.ok(right[0] > 215);
	});
});

describe('VirtualHTMLCanvasElement and VirtualOffscreenCanvas PNG export', () => {
	test('toDataURL produces a valid PNG with decodable RGBA pixels', () => {
		const canvas = new VirtualHTMLCanvasElement(4, 3);
		const ctx = canvas.getContext('2d');
		ctx.fillStyle = 'rgba(10, 20, 30, 1)';
		ctx.fillRect(0, 0, 4, 3);
		ctx.fillStyle = 'rgba(255, 128, 64, 1)';
		ctx.fillRect(1, 1, 1, 1);

		const dataUrl = canvas.toDataURL('image/png');
		assert.ok(dataUrl.startsWith('data:image/png;base64,'));
		const pngBytes = Buffer.from(
			dataUrl.slice('data:image/png;base64,'.length),
			'base64',
		);

		// Verify PNG magic signature.
		assert.deepEqual(
			Array.from(pngBytes.subarray(0, 8)),
			[137, 80, 78, 71, 13, 10, 26, 10],
		);

		// Parse chunks and verify IHDR, IDAT, IEND.
		let offset = 8;
		let ihdr = null;
		const idatParts = [];
		let sawIend = false;
		while (offset < pngBytes.length) {
			const len = pngBytes.readUInt32BE(offset);
			const type = pngBytes.toString('ascii', offset + 4, offset + 8);
			const data = pngBytes.subarray(offset + 8, offset + 8 + len);
			if (type === 'IHDR') ihdr = data;
			if (type === 'IDAT') idatParts.push(data);
			if (type === 'IEND') sawIend = true;
			offset += 12 + len;
		}
		assert.ok(ihdr);
		assert.equal(ihdr.readUInt32BE(0), 4);
		assert.equal(ihdr.readUInt32BE(4), 3);
		assert.equal(ihdr[8], 8);
		assert.equal(ihdr[9], 6);
		assert.equal(sawIend, true);

		// Inflate IDAT zlib stream and verify pixel (1, 1) is (255, 128, 64, 255).
		const raw = inflateSync(Buffer.concat(idatParts));
		const rowStride = 1 + 4 * 4;
		assert.equal(raw.length, 3 * rowStride);
		const p11 = rowStride * 1 + 1 + 1 * 4;
		assert.deepEqual(
			[raw[p11], raw[p11 + 1], raw[p11 + 2], raw[p11 + 3]],
			[255, 128, 64, 255],
		);
	});

	test('OffscreenCanvas convertToBlob and transferToImageBitmap', async () => {
		const off = new VirtualOffscreenCanvas(8, 8);
		const ctx = off.getContext('2d');
		ctx.fillStyle = '#00ff88';
		ctx.fillRect(0, 0, 8, 8);

		const blob = await off.convertToBlob({ type: 'image/png' });
		assert.equal(blob.type, 'image/png');
		const bytes = new Uint8Array(await blob.arrayBuffer());
		assert.deepEqual(
			Array.from(bytes.subarray(0, 8)),
			[137, 80, 78, 71, 13, 10, 26, 10],
		);

		const bmp = off.transferToImageBitmap();
		assert.ok(bmp instanceof VirtualImageBitmap);
		assert.equal(bmp.width, 8);
		assert.equal(bmp.height, 8);
		assert.deepEqual(
			Array.from(bmp.getPixelBuffer().subarray(0, 4)),
			[0, 255, 136, 255],
		);
		// OffscreenCanvas buffer is cleared after transfer.
		assert.deepEqual(pixelAt(ctx, 0, 0), [0, 0, 0, 0]);

		// Bitmap can be drawn onto another canvas via drawImage.
		const target = new VirtualHTMLCanvasElement(8, 8);
		const tctx = target.getContext('2d');
		tctx.drawImage(bmp, 0, 0);
		assert.deepEqual(pixelAt(tctx, 4, 4), [0, 255, 136, 255]);

		bmp.close();
		assert.equal(bmp.width, 0);
		assert.equal(bmp.height, 0);
	});
});
