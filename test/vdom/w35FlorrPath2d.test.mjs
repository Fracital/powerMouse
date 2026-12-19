import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let mod;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-w35-florr-path2d-'));
	const outFile = join(tempDir, 'bundle.mjs');
	const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
	await esbuild.build({
		stdin: {
			contents: `
				export { VirtualPath2D } from './src/vdom/mdnCanvasGraphics.ts';
				export {
					installWorkerGraphicsMediaApis,
					unwrapNativePath2D,
					WorkerPath2D,
					wrapNativeCanvas2DMethods,
				} from './src/vdom/WorkerGraphicsMediaApis.ts';
			`,
			resolveDir: repoRoot,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		outfile: outFile,
		logLevel: 'silent',
	});
	mod = await import(pathToFileURL(outFile).href);
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

function createStrictNativePath2DCtor() {
	class MockNativePath2D {
		constructor(...args) {
			this.ops = [];
			if (args.length > 0 && args[0] !== undefined) {
				const arg = args[0];
				if (typeof arg === 'string') {
					this.ops.push(['svg', arg]);
				} else if (arg instanceof MockNativePath2D) {
					this.ops.push(['copy', arg]);
				} else {
					throw new TypeError(
						"Failed to construct 'Path2D': parameter 1 is not of type 'Path2D'.",
					);
				}
			}
		}

		addPath(path, transform) {
			if (!(path instanceof MockNativePath2D)) {
				throw new TypeError(
					"Failed to execute 'addPath' on 'Path2D': parameter 1 is not of type 'Path2D'.",
				);
			}
			this.ops.push(
				transform !== undefined
					? ['addPath', path, transform]
					: ['addPath', path],
			);
		}

		closePath() {
			this.ops.push(['closePath']);
		}

		moveTo(x, y) {
			this.ops.push(['moveTo', x, y]);
		}

		lineTo(x, y) {
			this.ops.push(['lineTo', x, y]);
		}

		bezierCurveTo(cp1x, cp1y, cp2x, cp2y, x, y) {
			this.ops.push(['bezierCurveTo', cp1x, cp1y, cp2x, cp2y, x, y]);
		}

		quadraticCurveTo(cpx, cpy, x, y) {
			this.ops.push(['quadraticCurveTo', cpx, cpy, x, y]);
		}

		arc(x, y, radius, startAngle, endAngle, counterclockwise) {
			this.ops.push(
				counterclockwise !== undefined
					? ['arc', x, y, radius, startAngle, endAngle, counterclockwise]
					: ['arc', x, y, radius, startAngle, endAngle],
			);
		}

		arcTo(x1, y1, x2, y2, radius) {
			this.ops.push(['arcTo', x1, y1, x2, y2, radius]);
		}

		ellipse(
			x,
			y,
			radiusX,
			radiusY,
			rotation,
			startAngle,
			endAngle,
			counterclockwise,
		) {
			this.ops.push(
				counterclockwise !== undefined
					? [
							'ellipse',
							x,
							y,
							radiusX,
							radiusY,
							rotation,
							startAngle,
							endAngle,
							counterclockwise,
						]
					: ['ellipse', x, y, radiusX, radiusY, rotation, startAngle, endAngle],
			);
		}

		rect(x, y, w, h) {
			this.ops.push(['rect', x, y, w, h]);
		}

		roundRect(x, y, w, h, radii) {
			this.ops.push(
				radii !== undefined
					? ['roundRect', x, y, w, h, radii]
					: ['roundRect', x, y, w, h],
			);
		}

		get [Symbol.toStringTag]() {
			return 'Path2D';
		}
	}
	return MockNativePath2D;
}

function createStrictOffscreenContext(NativePath2DCtor) {
	const calls = [];
	const assertPathOrRule = (method, arg) => {
		if (arg === undefined || arg === 'nonzero' || arg === 'evenodd') return;
		if (NativePath2DCtor && arg instanceof NativePath2DCtor) return;
		throw new TypeError(
			`Failed to execute '${method}' on 'OffscreenCanvasRenderingContext2D': parameter 1 is not of type 'Path2D'.`,
		);
	};

	const ctx = {
		[Symbol.toStringTag]: 'OffscreenCanvasRenderingContext2D',
		calls,
		beginPath() {
			calls.push(['beginPath']);
		},
		closePath() {
			calls.push(['closePath']);
		},
		moveTo(x, y) {
			calls.push(['moveTo', x, y]);
		},
		lineTo(x, y) {
			calls.push(['lineTo', x, y]);
		},
		bezierCurveTo(cp1x, cp1y, cp2x, cp2y, x, y) {
			calls.push(['bezierCurveTo', cp1x, cp1y, cp2x, cp2y, x, y]);
		},
		quadraticCurveTo(cpx, cpy, x, y) {
			calls.push(['quadraticCurveTo', cpx, cpy, x, y]);
		},
		arc(...args) {
			calls.push(['arc', ...args]);
		},
		arcTo(x1, y1, x2, y2, r) {
			calls.push(['arcTo', x1, y1, x2, y2, r]);
		},
		ellipse(...args) {
			calls.push(['ellipse', ...args]);
		},
		rect(x, y, w, h) {
			calls.push(['rect', x, y, w, h]);
		},
		roundRect(...args) {
			calls.push(['roundRect', ...args]);
		},
		drawImage(...args) {
			calls.push(['drawImage', ...args]);
		},
		fill(...args) {
			if (args.length > 0) assertPathOrRule('fill', args[0]);
			calls.push(['fill', ...args]);
		},
		stroke(...args) {
			if (args.length > 0) {
				if (!(NativePath2DCtor && args[0] instanceof NativePath2DCtor)) {
					throw new TypeError(
						"Failed to execute 'stroke' on 'OffscreenCanvasRenderingContext2D': parameter 1 is not of type 'Path2D'.",
					);
				}
			}
			calls.push(['stroke', ...args]);
		},
		clip(...args) {
			if (args.length > 0) assertPathOrRule('clip', args[0]);
			calls.push(['clip', ...args]);
		},
		isPointInPath(...args) {
			if (args.length > 0 && typeof args[0] === 'object' && args[0] !== null) {
				if (!(NativePath2DCtor && args[0] instanceof NativePath2DCtor)) {
					throw new TypeError(
						"Failed to execute 'isPointInPath' on 'OffscreenCanvasRenderingContext2D': parameter 1 is not of type 'Path2D'.",
					);
				}
			}
			calls.push(['isPointInPath', ...args]);
			return true;
		},
		isPointInStroke(...args) {
			if (args.length > 0 && typeof args[0] === 'object' && args[0] !== null) {
				if (!(NativePath2DCtor && args[0] instanceof NativePath2DCtor)) {
					throw new TypeError(
						"Failed to execute 'isPointInStroke' on 'OffscreenCanvasRenderingContext2D': parameter 1 is not of type 'Path2D'.",
					);
				}
			}
			calls.push(['isPointInStroke', ...args]);
			return true;
		},
	};
	return ctx;
}

function createStrictOffscreenCanvasCtor(NativePath2DCtor) {
	return class MockNativeOffscreenCanvas {
		constructor(width = 0, height = 0) {
			this.width = width;
			this.height = height;
			this._ctx = null;
		}

		getContext(type) {
			if (type !== '2d') return null;
			if (!this._ctx) {
				this._ctx = createStrictOffscreenContext(NativePath2DCtor);
			}
			return this._ctx;
		}

		transferToImageBitmap() {
			return { width: this.width, height: this.height, close() {} };
		}

		get [Symbol.toStringTag]() {
			return 'OffscreenCanvas';
		}
	};
}

function withPatchedGlobals(overrides, fn) {
	const saved = new Map();
	for (const key of Object.keys(overrides)) {
		saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		if (overrides[key] === undefined) {
			delete globalThis[key];
		} else {
			Object.defineProperty(globalThis, key, {
				configurable: true,
				writable: true,
				value: overrides[key],
			});
		}
	}
	try {
		return fn();
	} finally {
		for (const [key, desc] of saved.entries()) {
			if (desc) {
				Object.defineProperty(globalThis, key, desc);
			} else {
				delete globalThis[key];
			}
		}
	}
}

describe('w35 florr.io Path2D unwrapping on Canvas2D / OffscreenCanvasRenderingContext2D', () => {
	test('ScopedPath2D identity, instanceof, Symbol.toStringTag, and native spoof', () => {
		const MockNativePath2D = createStrictNativePath2DCtor();
		withPatchedGlobals({ Path2D: MockNativePath2D }, () => {
			const target = {};
			const handle = mod.installWorkerGraphicsMediaApis(target, {
				url: 'https://florr.io/',
				origin: 'https://florr.io',
			});
			try {
				const ScopedPath2D = target.Path2D;
				const p = new ScopedPath2D('M 0 0 L 10 10 Z');
				const rawVirtual = new mod.VirtualPath2D('M 0 0 L 5 5');
				const rawNative = new MockNativePath2D('M 1 1 L 2 2');

				assert.equal(ScopedPath2D.name, 'Path2D');
				assert.equal(ScopedPath2D.prototype[Symbol.toStringTag], 'Path2D');
				assert.equal(Object.prototype.toString.call(p), '[object Path2D]');
				assert.equal(p instanceof ScopedPath2D, true);
				assert.equal(rawVirtual instanceof ScopedPath2D, true);
				assert.equal(rawNative instanceof ScopedPath2D, true);
				assert.equal({} instanceof ScopedPath2D, false);
				assert.equal('M 0 0' instanceof ScopedPath2D, false);
				assert.equal(
					mod.unwrapNativePath2D(p) instanceof MockNativePath2D,
					true,
				);
			} finally {
				handle.dispose();
			}
		});
	});

	test('HTMLCanvasElement (worker-native + transferred OffscreenCanvas) and OffscreenCanvas unwrap Path2D on all 5 methods', () => {
		const MockNativePath2D = createStrictNativePath2DCtor();
		const MockNativeOffscreenCanvas =
			createStrictOffscreenCanvasCtor(MockNativePath2D);

		withPatchedGlobals(
			{
				Path2D: MockNativePath2D,
				OffscreenCanvas: MockNativeOffscreenCanvas,
			},
			() => {
				const transferredOffscreen = new MockNativeOffscreenCanvas(1280, 703);
				const presented = [];
				const bridge = {
					sendMediaCommand() {},
					onMediaEvent() {
						return () => {};
					},
					getTransferredCanvas(nodeId) {
						return nodeId === 42 ? transferredOffscreen : null;
					},
					presentBitmap(nodeId, bitmap) {
						presented.push({ nodeId, bitmap });
					},
				};

				const target = {};
				const handle = mod.installWorkerGraphicsMediaApis(
					target,
					{
						url: 'https://florr.io/',
						origin: 'https://florr.io',
						mediaBridge: bridge,
					},
					bridge,
				);

				try {
					const { Path2D, HTMLCanvasElement, OffscreenCanvas } = target;
					const pathA = new Path2D();
					pathA.moveTo(0, 0);
					pathA.lineTo(100, 0);
					pathA.arc(50, 50, 25, 0, Math.PI * 2, false);
					pathA.roundRect(10, 10, 40, 20, 4);
					pathA.closePath();

					const pathB = new Path2D('M 0 0 L 10 10 Z');
					pathA.addPath(pathB, { a: 1, b: 0, c: 0, d: 1, e: 5, f: 6 });

					const nativeA = mod.unwrapNativePath2D(pathA);
					assert.ok(nativeA instanceof MockNativePath2D);
					assert.equal(nativeA.ops[0][0], 'moveTo');
					assert.equal(nativeA.ops[2][0], 'arc');
					assert.equal(nativeA.ops[3][0], 'roundRect');
					assert.equal(nativeA.ops[5][0], 'addPath');
					assert.ok(nativeA.ops[5][1] instanceof MockNativePath2D);

					// 1. Transferred OffscreenCanvas path (florr.io canvas#canvas)
					const transferredCanvas = new HTMLCanvasElement(1280, 703);
					transferredCanvas.nodeId = 42;
					const ctx1 = transferredCanvas.getContext('2d');
					ctx1.fill(pathA);
					ctx1.fill(pathA, 'evenodd');
					ctx1.fill('evenodd');
					ctx1.fill();
					ctx1.stroke(pathA);
					ctx1.stroke();
					ctx1.clip(pathA, 'evenodd');
					ctx1.clip('nonzero');
					assert.equal(ctx1.isPointInPath(pathA, 25, 30), true);
					assert.equal(ctx1.isPointInPath(pathA, 25, 30, 'evenodd'), true);
					assert.equal(ctx1.isPointInPath(25, 30, 'evenodd'), true);
					assert.equal(ctx1.isPointInStroke(pathA, 25, 30), true);
					assert.equal(ctx1.isPointInStroke(25, 30), true);

					assert.equal(ctx1.calls[0][0], 'fill');
					assert.equal(ctx1.calls[0][1], nativeA);
					assert.deepEqual(ctx1.calls[1], ['fill', nativeA, 'evenodd']);
					assert.deepEqual(ctx1.calls[2], ['fill', 'evenodd']);
					assert.deepEqual(ctx1.calls[3], ['fill']);
					assert.deepEqual(ctx1.calls[4], ['stroke', nativeA]);
					assert.deepEqual(ctx1.calls[5], ['stroke']);
					assert.deepEqual(ctx1.calls[6], ['clip', nativeA, 'evenodd']);
					assert.deepEqual(ctx1.calls[7], ['clip', 'nonzero']);
					assert.deepEqual(ctx1.calls[8], ['isPointInPath', nativeA, 25, 30]);
					assert.deepEqual(ctx1.calls[9], [
						'isPointInPath',
						nativeA,
						25,
						30,
						'evenodd',
					]);
					assert.deepEqual(ctx1.calls[10], [
						'isPointInPath',
						25,
						30,
						'evenodd',
					]);
					assert.deepEqual(ctx1.calls[11], [
						'isPointInStroke',
						nativeA,
						25,
						30,
					]);
					assert.deepEqual(ctx1.calls[12], ['isPointInStroke', 25, 30]);

					// 2. Worker-native OffscreenCanvas path (with dirty frame presenter)
					const workerCanvas = new HTMLCanvasElement(640, 480);
					workerCanvas.nodeId = 99;
					const ctx2 = workerCanvas.getContext('2d');
					ctx2.fill(pathA, 'evenodd');
					ctx2.stroke(pathB);
					ctx2.clip(pathB, 'nonzero');
					assert.equal(ctx2.isPointInPath(pathB, 4, 4, 'evenodd'), true);
					assert.equal(ctx2.isPointInStroke(pathB, 4, 4), true);

					assert.equal(ctx2.calls[0][0], 'fill');
					assert.equal(ctx2.calls[0][1], nativeA);
					assert.equal(ctx2.calls[0][2], 'evenodd');
					assert.equal(ctx2.calls[1][0], 'stroke');
					assert.ok(ctx2.calls[1][1] instanceof MockNativePath2D);

					// 3. Standalone WorkerOffscreenCanvas
					const off = new OffscreenCanvas(300, 150);
					const ctx3 = off.getContext('2d');
					ctx3.fill(pathA, 'evenodd');
					ctx3.stroke(pathA);
					ctx3.clip(pathA);
					assert.equal(ctx3.isPointInPath(pathA, 1, 2, 'evenodd'), true);
					assert.equal(ctx3.isPointInStroke(pathA, 1, 2), true);
					assert.deepEqual(ctx3.calls[0], ['fill', nativeA, 'evenodd']);

					// 4. Raw VirtualPath2D passed to native OffscreenCanvasRenderingContext2D
					const rawVirtual = new mod.VirtualPath2D();
					rawVirtual.moveTo(0, 0);
					rawVirtual.lineTo(20, 0);
					rawVirtual.lineTo(20, 20);
					rawVirtual.closePath();
					ctx3.fill(rawVirtual, 'evenodd');
					const lastCall = ctx3.calls[ctx3.calls.length - 1];
					assert.equal(lastCall[0], 'fill');
					assert.ok(lastCall[1] instanceof MockNativePath2D);
					assert.equal(lastCall[2], 'evenodd');
					assert.deepEqual(lastCall[1].ops[0], ['moveTo', 0, 0]);
					assert.deepEqual(lastCall[1].ops[1], ['lineTo', 20, 0]);
				} finally {
					handle.dispose();
				}
			},
		);
	});

	test('replays recorded path commands cleanly when native Path2D is unavailable', () => {
		const MockNativeOffscreenCanvas = createStrictOffscreenCanvasCtor(null);

		withPatchedGlobals(
			{
				Path2D: undefined,
				OffscreenCanvas: MockNativeOffscreenCanvas,
			},
			() => {
				const target = {};
				const handle = mod.installWorkerGraphicsMediaApis(target, {
					url: 'https://florr.io/',
					origin: 'https://florr.io',
				});
				try {
					const { Path2D, OffscreenCanvas } = target;
					const path = new Path2D();
					path.moveTo(5, 5);
					path.lineTo(50, 5);
					path.arc(25, 25, 10, 0, Math.PI, true);
					path.closePath();

					const off = new OffscreenCanvas(200, 200);
					const ctx = off.getContext('2d');

					ctx.fill(path, 'evenodd');
					assert.deepEqual(ctx.calls, [
						['beginPath'],
						['moveTo', 5, 5],
						['lineTo', 50, 5],
						['arc', 25, 25, 10, 0, Math.PI, true],
						['closePath'],
						['fill', 'evenodd'],
					]);

					ctx.calls.length = 0;
					assert.equal(ctx.isPointInPath(path, 12, 18, 'evenodd'), true);
					assert.deepEqual(ctx.calls[ctx.calls.length - 1], [
						'isPointInPath',
						12,
						18,
						'evenodd',
					]);

					ctx.calls.length = 0;
					assert.equal(ctx.isPointInStroke(path, 12, 18), true);
					assert.deepEqual(ctx.calls[ctx.calls.length - 1], [
						'isPointInStroke',
						12,
						18,
					]);

					// SVG path string also replays cleanly via parsed subpaths
					const svgPath = new Path2D('M 0 0 L 10 0 L 10 10 Z');
					ctx.calls.length = 0;
					ctx.stroke(svgPath);
					assert.equal(ctx.calls[0][0], 'beginPath');
					assert.deepEqual(ctx.calls[1], ['moveTo', 0, 0]);
					assert.deepEqual(ctx.calls[ctx.calls.length - 1], ['stroke']);
				} finally {
					handle.dispose();
				}
			},
		);
	});

	test('virtual CanvasRenderingContext2D fallback rasterizes and hit-tests ScopedPath2D', () => {
		withPatchedGlobals(
			{
				Path2D: undefined,
				OffscreenCanvas: undefined,
			},
			() => {
				const target = {};
				const handle = mod.installWorkerGraphicsMediaApis(target, {
					url: 'https://florr.io/',
					origin: 'https://florr.io',
				});
				try {
					const { Path2D, HTMLCanvasElement } = target;
					const canvas = new HTMLCanvasElement(40, 40);
					const ctx = canvas.getContext('2d');
					const rectPath = new Path2D();
					rectPath.rect(5, 5, 20, 20);
					ctx.fillStyle = '#ff0000';
					ctx.fill(rectPath);
					assert.equal(ctx.isPointInPath(rectPath, 10, 10), true);
					assert.equal(ctx.isPointInPath(rectPath, 35, 35), false);
					const img = ctx.getImageData(10, 10, 1, 1);
					assert.equal(img.data[0], 255);
					assert.equal(img.data[3], 255);
				} finally {
					handle.dispose();
				}
			},
		);
	});
});
