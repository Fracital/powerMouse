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

test('opaque linearGradient fill() u32 fast path matches _sampleStyle + _blendPixel across roundRect, evenodd, and clip', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 150;
	const h = 100;

	for (const { rule, clip } of [
		{ rule: 'nonzero', clip: false },
		{ rule: 'evenodd', clip: false },
		{ rule: 'nonzero', clip: true },
		{ rule: 'evenodd', clip: true },
	]) {
		const run = (useRef) => {
			const c = new VirtualOffscreenCanvas(w, h);
			const ctx = c.getContext('2d');
			ctx.fillStyle = '#142434';
			ctx.fillRect(0, 0, w, h);
			if (clip) {
				ctx.beginPath();
				ctx.rect(20, 14, 110, 72);
				ctx.clip();
			}
			const g = ctx.createLinearGradient(10, 10, 140, 90);
			g.addColorStop(0, '#ee4422');
			g.addColorStop(0.5, '#44cc66');
			g.addColorStop(1, '#2266ee');
			ctx.fillStyle = g;
			ctx.beginPath();
			ctx.roundRect(10, 10, 130, 80, 16);
			ctx.rect(45, 30, 60, 40);
			if (useRef) {
				ctx._rasterizeFillSubpaths(
					ctx._path.getSubpaths(),
					rule,
					(idx, px, py) => {
						const col = ctx._sampleStyle(g, ctx._state.fillColor, px, py);
						ctx._blendPixel(idx, col.r, col.g, col.b, col.a);
					},
					false,
					null,
				);
			} else {
				ctx.fill(rule);
			}
			return c.getPixelBuffer();
		};
		assert.deepEqual(run(false), run(true), `${rule} clip=${clip}`);
	}
});

test('repeat pattern fill() u32 fast path matches _sampleStyle + _blendPixel across roundRect, evenodd, empty/opaque/partial dst, and clip', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 150;
	const h = 100;
	const tile = new VirtualOffscreenCanvas(12, 10);
	const tCtx = tile.getContext('2d');
	tCtx.fillStyle = '#ee5522';
	tCtx.fillRect(0, 0, 6, 5);
	tCtx.fillStyle = 'rgba(40, 160, 220, 0.5)';
	tCtx.fillRect(6, 0, 6, 10);
	tCtx.fillStyle = 'rgba(120, 220, 80, 0.7)';
	tCtx.fillRect(0, 5, 6, 5);

	for (const { rule, clip } of [
		{ rule: 'nonzero', clip: false },
		{ rule: 'evenodd', clip: false },
		{ rule: 'nonzero', clip: true },
		{ rule: 'evenodd', clip: true },
	]) {
		const run = (useRef) => {
			const c = new VirtualOffscreenCanvas(w, h);
			const ctx = c.getContext('2d');
			ctx.fillStyle = '#142434';
			ctx.fillRect(50, 0, 50, h);
			ctx.fillStyle = 'rgba(200, 90, 40, 0.45)';
			ctx.fillRect(100, 0, 50, h);
			if (clip) {
				ctx.beginPath();
				ctx.rect(20, 14, 110, 72);
				ctx.clip();
			}
			const pat = ctx.createPattern(tile, 'repeat');
			ctx.fillStyle = pat;
			ctx.beginPath();
			ctx.roundRect(10, 10, 130, 80, 16);
			ctx.rect(45, 30, 60, 40);
			if (useRef) {
				ctx._rasterizeFillSubpaths(
					ctx._path.getSubpaths(),
					rule,
					(idx, px, py) => {
						const col = ctx._sampleStyle(pat, ctx._state.fillColor, px, py);
						ctx._blendPixel(idx, col.r, col.g, col.b, col.a);
					},
					false,
					null,
				);
			} else {
				ctx.fill(rule);
			}
			return c.getPixelBuffer();
		};
		assert.deepEqual(run(false), run(true), `${rule} clip=${clip}`);
	}
});

test('radial/conic gradient and repeat-x/repeat-y/no-repeat pattern fill() u32 fast paths match _sampleStyle + _blendPixel', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 150;
	const h = 100;
	const tile = new VirtualOffscreenCanvas(18, 16);
	const tCtx = tile.getContext('2d');
	tCtx.fillStyle = '#ee5522';
	tCtx.fillRect(0, 0, 9, 8);
	tCtx.fillStyle = 'rgba(40, 160, 220, 0.5)';
	tCtx.fillRect(9, 0, 9, 16);
	tCtx.fillStyle = 'rgba(120, 220, 80, 0.7)';
	tCtx.fillRect(0, 8, 9, 8);

	const styles = [
		{
			name: 'radial',
			make: (ctx) => {
				const g = ctx.createRadialGradient(75, 50, 5, 75, 50, 60);
				g.addColorStop(0, '#ffaa00');
				g.addColorStop(0.5, '#44cc66');
				g.addColorStop(1, '#2244dd');
				return g;
			},
		},
		{
			name: 'conic',
			make: (ctx) => {
				const g = ctx.createConicGradient(0.4, 75, 50);
				g.addColorStop(0, '#ee2288');
				g.addColorStop(0.5, '#22eecc');
				g.addColorStop(1, '#2222ee');
				return g;
			},
		},
		{ name: 'repeat-x', make: (ctx) => ctx.createPattern(tile, 'repeat-x') },
		{ name: 'repeat-y', make: (ctx) => ctx.createPattern(tile, 'repeat-y') },
		{ name: 'no-repeat', make: (ctx) => ctx.createPattern(tile, 'no-repeat') },
	];

	for (const st of styles) {
		for (const clip of [false, true]) {
			const run = (useRef) => {
				const c = new VirtualOffscreenCanvas(w, h);
				const ctx = c.getContext('2d');
				ctx.fillStyle = '#142434';
				ctx.fillRect(50, 0, 50, h);
				ctx.fillStyle = 'rgba(200, 90, 40, 0.45)';
				ctx.fillRect(100, 0, 50, h);
				if (clip) {
					ctx.beginPath();
					ctx.rect(8, 8, 120, 74);
					ctx.clip();
				}
				const style = st.make(ctx);
				ctx.fillStyle = style;
				ctx.beginPath();
				ctx.roundRect(4, 4, 136, 86, 14);
				ctx.rect(45, 30, 60, 40);
				if (useRef) {
					ctx._rasterizeFillSubpaths(
						ctx._path.getSubpaths(),
						'evenodd',
						(idx, px, py) => {
							const col = ctx._sampleStyle(style, ctx._state.fillColor, px, py);
							ctx._blendPixel(idx, col.r, col.g, col.b, col.a);
						},
						false,
						null,
					);
				} else {
					ctx.fill('evenodd');
				}
				return c.getPixelBuffer();
			};
			assert.deepEqual(run(false), run(true), `${st.name} clip=${clip}`);
		}
	}
});

test('translucent linear/radial/conic gradient fill() u32 fast paths match _sampleStyle + _blendPixel', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 150;
	const h = 100;

	const kinds = [
		{
			name: 'linear',
			make: (ctx) => {
				const g = ctx.createLinearGradient(10, 10, 140, 90);
				g.addColorStop(0, '#ee4422');
				g.addColorStop(0.5, '#44cc66');
				g.addColorStop(1, '#2266ee');
				return g;
			},
		},
		{
			name: 'radial',
			make: (ctx) => {
				const g = ctx.createRadialGradient(75, 50, 5, 75, 50, 60);
				g.addColorStop(0, '#ffaa00');
				g.addColorStop(1, '#2244dd');
				return g;
			},
		},
		{
			name: 'conic',
			make: (ctx) => {
				const g = ctx.createConicGradient(0.4, 75, 50);
				g.addColorStop(0, '#ee2288');
				g.addColorStop(0.5, '#22eecc');
				g.addColorStop(1, '#2222ee');
				return g;
			},
		},
	];

	for (const kind of kinds) {
		for (const clip of [false, true]) {
			const run = (useRef) => {
				const c = new VirtualOffscreenCanvas(w, h);
				const ctx = c.getContext('2d');
				ctx.fillStyle = '#142434';
				ctx.fillRect(50, 0, 50, h);
				ctx.fillStyle = 'rgba(200, 90, 40, 0.45)';
				ctx.fillRect(100, 0, 50, h);
				if (clip) {
					ctx.beginPath();
					ctx.rect(12, 10, 120, 74);
					ctx.clip();
				}
				const g = kind.make(ctx);
				ctx.fillStyle = g;
				ctx.globalAlpha = 0.5;
				ctx.beginPath();
				ctx.roundRect(6, 6, 136, 86, 14);
				ctx.rect(45, 30, 60, 40);
				if (useRef) {
					ctx._rasterizeFillSubpaths(
						ctx._path.getSubpaths(),
						'evenodd',
						(idx, px, py) => {
							const col = ctx._sampleStyle(g, ctx._state.fillColor, px, py);
							ctx._blendPixel(idx, col.r, col.g, col.b, col.a * 0.5);
						},
						false,
						null,
					);
				} else {
					ctx.fill('evenodd');
				}
				return c.getPixelBuffer();
			};
			assert.deepEqual(run(false), run(true), `${kind.name} a05 clip=${clip}`);
		}
	}
});

test('translucent repeat/repeat-x/repeat-y/no-repeat pattern fill() u32 fast paths match _sampleStyle + _blendPixel', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 150;
	const h = 100;
	const tile = new VirtualOffscreenCanvas(18, 16);
	const tCtx = tile.getContext('2d');
	tCtx.fillStyle = '#ee5522';
	tCtx.fillRect(0, 0, 9, 8);
	tCtx.fillStyle = 'rgba(40, 160, 220, 0.5)';
	tCtx.fillRect(9, 0, 9, 16);
	tCtx.fillStyle = 'rgba(120, 220, 80, 0.7)';
	tCtx.fillRect(0, 8, 9, 8);

	for (const rep of ['repeat', 'repeat-x', 'repeat-y', 'no-repeat']) {
		for (const clip of [false, true]) {
			const run = (useRef) => {
				const c = new VirtualOffscreenCanvas(w, h);
				const ctx = c.getContext('2d');
				ctx.fillStyle = '#142434';
				ctx.fillRect(50, 0, 50, h);
				ctx.fillStyle = 'rgba(200, 90, 40, 0.45)';
				ctx.fillRect(100, 0, 50, h);
				if (clip) {
					ctx.beginPath();
					ctx.rect(8, 8, 120, 74);
					ctx.clip();
				}
				const pat = ctx.createPattern(tile, rep);
				ctx.fillStyle = pat;
				ctx.globalAlpha = 0.5;
				ctx.beginPath();
				ctx.roundRect(4, 4, 136, 86, 14);
				ctx.rect(45, 30, 60, 40);
				if (useRef) {
					ctx._rasterizeFillSubpaths(
						ctx._path.getSubpaths(),
						'evenodd',
						(idx, px, py) => {
							const col = ctx._sampleStyle(pat, ctx._state.fillColor, px, py);
							ctx._blendPixel(idx, col.r, col.g, col.b, col.a * 0.5);
						},
						false,
						null,
					);
				} else {
					ctx.fill('evenodd');
				}
				return c.getPixelBuffer();
			};
			assert.deepEqual(run(false), run(true), `${rep} a05 clip=${clip}`);
		}
	}
});

test('2-stop translucent linear/radial/conic gradient fill() u32 fast paths match _sampleStyle + _blendPixel', async () => {
	const { VirtualOffscreenCanvas } = await loadModule();
	const w = 96;
	const h = 72;

	for (const kind of ['linear', 'radial', 'conic']) {
		for (const ga of [0.5, 1]) {
			for (const clip of [false, true]) {
				const make = () => {
					const c = new VirtualOffscreenCanvas(w, h);
					const ctx = c.getContext('2d');
					ctx.fillStyle = '#224466';
					ctx.fillRect(32, 0, 32, h);
					ctx.fillStyle = 'rgba(200, 100, 50, 0.45)';
					ctx.fillRect(64, 0, 32, h);
					if (clip) {
						ctx.beginPath();
						ctx.rect(12, 10, 70, 52);
						ctx.clip();
					}
					const g =
						kind === 'linear'
							? ctx.createLinearGradient(8, 6, 88, 66)
							: kind === 'radial'
								? ctx.createRadialGradient(48, 36, 4, 48, 36, 40)
								: ctx.createConicGradient(0.4, 48, 36);
					g.addColorStop(0.1, 'rgba(255, 60, 20, 0.2)');
					g.addColorStop(0.9, 'rgba(20, 120, 255, 0.95)');
					ctx.globalAlpha = ga;
					ctx.fillStyle = g;
					return { c, ctx, g };
				};

				const fast = make();
				fast.ctx.beginPath();
				fast.ctx.roundRect(8, 6, 80, 60, 12);
				fast.ctx.fill();

				const ref = make();
				ref.ctx.beginPath();
				ref.ctx.roundRect(8, 6, 80, 60, 12);
				ref.ctx._rasterizeFillSubpaths(
					ref.ctx._path.getSubpaths(),
					'nonzero',
					(idx, px, py) => {
						const col = ref.ctx._sampleStyle(
							ref.g,
							ref.ctx._state.fillColor,
							px,
							py,
						);
						ref.ctx._blendPixel(idx, col.r, col.g, col.b, col.a * ga);
					},
					false,
					null,
				);

				assert.deepEqual(
					fast.c.getPixelBuffer(),
					ref.c.getPixelBuffer(),
					`fill 2-stop ${kind} ga=${ga} clip=${clip}`,
				);
			}
		}
	}
});
