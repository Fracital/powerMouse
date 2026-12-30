import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('MutationRing and LayoutGeometryCache guard NaN/Infinity size options', async () => {
	const { MutationRing, LayoutGeometryCache } = await loadModule(
		'src/vdom/MutationRing.ts',
	);
	const ring = new MutationRing({
		capacityBytes: Number.NaN,
		useSharedArrayBuffer: false,
	});
	assert.equal(ring.capacity, 64 * 1024);

	const cache = new LayoutGeometryCache({
		maxNodes: Number.POSITIVE_INFINITY,
		maxOverflowEntries: Number.NaN,
		useSharedArrayBuffer: false,
	});
	assert.equal(cache.maxNodes, 16384);
	assert.equal(cache.maxOverflowEntries, 16384);
});

test('RafLoopDetector clamps NaN/Infinity constructor options to safe defaults', async () => {
	const { RafLoopDetector } = await loadModule('src/vdom/smartOffload.ts');
	const detector = new RafLoopDetector(
		Number.NaN,
		Number.POSITIVE_INFINITY,
		Number.NaN,
		Number.NaN,
	);
	const res = detector.recordRaf('tab-1', 1000);
	assert.equal(typeof res.triggered, 'boolean');
	assert.equal(detector.windowMs, 1500);
	assert.equal(detector.threshold, 20);
	assert.equal(detector.minDurationMs, 0);
	assert.equal(detector.maxGapMs, 250);
});
