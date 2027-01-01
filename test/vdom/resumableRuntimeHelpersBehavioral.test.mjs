import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadResumableRuntime() {
	const built = await esbuild.build({
		stdin: {
			contents: `export {
				buildViewportRequestHeaders,
				parseViewportRequestHeaders,
				safeJsonClone,
				selectSrcsetCandidate,
			} from './src/vdom/ResumableRuntime.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('buildViewportRequestHeaders and parseViewportRequestHeaders roundtrip and clamp bounds', async () => {
	const { buildViewportRequestHeaders, parseViewportRequestHeaders } =
		await loadResumableRuntime();

	const headers = buildViewportRequestHeaders({
		width: 1440,
		height: 900,
		dpr: 2,
		screenWidth: 1920,
		screenHeight: 1080,
		colorScheme: 'dark',
		reducedMotion: 'reduce',
		prefersReducedTransparency: 'no-preference',
	});
	const parsed = parseViewportRequestHeaders(headers);
	assert.equal(parsed.width, 1440);
	assert.equal(parsed.height, 900);
	assert.equal(parsed.dpr, 2);
	assert.equal(parsed.screenWidth, 1920);
	assert.equal(parsed.screenHeight, 1080);
	assert.equal(parsed.colorScheme, 'dark');
	assert.equal(parsed.reducedMotion, 'reduce');
	assert.equal(parsed.prefersReducedTransparency, 'no-preference');

	// Out-of-range values clamp cleanly.
	const clamped = parseViewportRequestHeaders(
		buildViewportRequestHeaders({ width: 10, height: 99999, dpr: 20 }),
	);
	assert.equal(clamped.width, 100);
	assert.equal(clamped.height, 16384);
	assert.equal(clamped.dpr, 8);
});

test('selectSrcsetCandidate picks smallest matching width or density candidate', async () => {
	const { selectSrcsetCandidate } = await loadResumableRuntime();
	const vp = { width: 400, height: 800, dpr: 2 };

	assert.equal(
		selectSrcsetCandidate('s.jpg 400w, m.jpg 800w, l.jpg 1600w', vp),
		'm.jpg',
	);
	assert.equal(selectSrcsetCandidate('s.jpg 320w, m.jpg 640w', vp), 'm.jpg');
	assert.equal(
		selectSrcsetCandidate('1x.jpg 1x, 2x.jpg 2x, 3x.jpg 3x', vp),
		'2x.jpg',
	);
	assert.equal(selectSrcsetCandidate('', vp), null);
});

test('safeJsonClone handles primitives, non-finite numbers, cycles, depth limits, and functions', async () => {
	const { safeJsonClone } = await loadResumableRuntime();

	assert.equal(safeJsonClone(42), 42);
	assert.equal(safeJsonClone(Number.NaN), null);
	assert.equal(safeJsonClone(Number.POSITIVE_INFINITY), null);
	assert.equal(
		safeJsonClone(() => 1),
		undefined,
	);
	assert.equal(safeJsonClone(12n), undefined);

	const cyclic = { name: 'root', fn: () => {}, arr: [1, { ok: true }] };
	cyclic.ref = cyclic;
	assert.deepEqual(safeJsonClone(cyclic), {
		name: 'root',
		arr: [1, { ok: true }],
	});

	// Window-like objects with self === obj are skipped entirely.
	const winLike = { name: 'win' };
	winLike.self = winLike;
	assert.equal(safeJsonClone(winLike), undefined);

	// Depth limit omits values deeper than maxDepth.
	assert.deepEqual(safeJsonClone({ a: { b: 1 } }, 1), {});
});
