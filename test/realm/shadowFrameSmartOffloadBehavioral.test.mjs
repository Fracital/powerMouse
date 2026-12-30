import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { RafLoopDetector } from './src/vdom/smartOffload.ts';
				export {
					buildShadowNavigationErrorHtml,
					resolveMaxConcurrentAssetFetches,
					handleSyncLayoutBuffer,
					handleSyncDialogBuffer,
				} from './src/vdom/ShadowFrame.ts';
				export {
					computeSsrScriptKey,
					createUnhandledRejectionReporter,
				} from './src/vdom/vdomWorker.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('RafLoopDetector triggers once per sustained burst, resets on gaps, and supports reset/clear', async () => {
	const { RafLoopDetector } = await loadModules();
	const detector = new RafLoopDetector(1000, 4, 150, 100);

	// 4 frames spaced 50ms apart (duration = 150ms) triggers on frame 4.
	assert.equal(detector.recordRaf('tab1', 1000).triggered, false);
	assert.equal(detector.recordRaf('tab1', 1050).triggered, false);
	assert.equal(detector.recordRaf('tab1', 1100).triggered, false);
	const hit = detector.recordRaf('tab1', 1150);
	assert.equal(hit.triggered, true);
	assert.equal(hit.frameCount, 4);
	assert.equal(hit.durationMs, 150);

	// Already triggered tab does not fire again until reset.
	assert.equal(detector.recordRaf('tab1', 1200).triggered, false);

	// Gap > maxGapMs resets streak on tab2.
	detector.recordRaf('tab2', 1000);
	detector.recordRaf('tab2', 1050);
	const afterGap = detector.recordRaf('tab2', 2000);
	assert.equal(afterGap.triggered, false);
	assert.equal(afterGap.frameCount, 1);

	detector.reset('tab1');
	detector.recordRaf('tab1', 3000);
	detector.recordRaf('tab1', 3050);
	detector.recordRaf('tab1', 3100);
	assert.equal(detector.recordRaf('tab1', 3150).triggered, true);

	detector.clear();
	assert.equal(detector.recordRaf('tab1', 4000).frameCount, 1);

	// Non-positive constructor args clamp safely.
	const clamped = new RafLoopDetector(0, 0, -10, 0);
	assert.equal(clamped.recordRaf('t', 10).triggered, true);
});

test('ShadowFrame helpers escape error HTML and handle sync buffers safely', async () => {
	const {
		buildShadowNavigationErrorHtml,
		resolveMaxConcurrentAssetFetches,
		handleSyncLayoutBuffer,
		handleSyncDialogBuffer,
	} = await loadModules();

	const html = buildShadowNavigationErrorHtml(
		'https://example.test/<script>alert(1)</script>',
		'err <b>&</b> "quote"',
	);
	assert.equal(html.includes('<script>alert(1)</script>'), false);
	assert.ok(html.includes('&lt;script&gt;'));

	const maxConc = resolveMaxConcurrentAssetFetches();
	assert.ok(Number.isInteger(maxConc) && maxConc >= 1);

	assert.doesNotThrow(() => {
		handleSyncLayoutBuffer(new Int32Array(16), () => null);
	});
	assert.doesNotThrow(() => {
		handleSyncDialogBuffer(new Int32Array(16), () => '');
	});
});

test('vdomWorker computeSsrScriptKey and createUnhandledRejectionReporter behave safely', async () => {
	const { computeSsrScriptKey, createUnhandledRejectionReporter } =
		await loadModules();

	assert.equal(
		computeSsrScriptKey('https://example.test/app.js', ''),
		'url:https://example.test/app.js',
	);
	const inlineA = computeSsrScriptKey('', 'const a = 1;');
	const inlineB = computeSsrScriptKey('', 'const b = 2;');
	assert.notEqual(inlineA, inlineB);

	const reporter = createUnhandledRejectionReporter();
	assert.equal(typeof reporter, 'function');
	assert.doesNotThrow(() => {
		reporter({ preventDefault() {}, reason: new Error('boom') });
	});
});
