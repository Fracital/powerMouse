import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadStretch() {
	const built = await esbuild.build({
		entryPoints: ['src/rtc/stretch.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(built.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

function makeTone(length, freq = 200, amp = 0.5) {
	const out = new Float32Array(length);
	for (let i = 0; i < length; i++) {
		out[i] = amp * Math.sin((2 * Math.PI * freq * i) / 48000);
	}
	return out;
}

test('alternating expandLagOf and stretch calls produce consistent results with reused scratch buffers', async () => {
	const { expandLagOf, stretch, STRETCH_INPUT } = await loadStretch();

	const tone200 = makeTone(STRETCH_INPUT, 200);
	const tone200Right = makeTone(STRETCH_INPUT, 200, 0.25);
	const tone333 = makeTone(1600, 333);
	const quiet = new Float32Array(STRETCH_INPUT);

	// Capture baseline outputs before interleaving different buffer sizes/frequencies.
	const exp200First = expandLagOf(tone200);
	const acc200First = stretch([tone200], STRETCH_INPUT, 'accelerate', 0, 30);
	const exp333First = expandLagOf(tone333);
	const pre200First = stretch(
		[tone200, tone200Right],
		STRETCH_INPUT,
		'preemptive',
		0,
		30,
	);
	const accQuiet = stretch([quiet], STRETCH_INPUT, 'accelerate', 0, 30);

	assert.ok(acc200First && acc200First.change < 0);
	assert.ok(pre200First && pre200First.change > 0);
	assert.equal(pre200First.planes.length, 2);
	assert.ok(accQuiet && accQuiet.length < STRETCH_INPUT);

	// Interleave expandLagOf (124/55/3) and stretch (110/51/1) repeatedly to ensure no stale scratch values leak.
	for (let i = 0; i < 10; i++) {
		assert.deepEqual(expandLagOf(tone333), exp333First);
		const acc = stretch([tone200], STRETCH_INPUT, 'accelerate', 0, 30);
		assert.deepEqual(acc, acc200First);
		assert.deepEqual(expandLagOf(tone200), exp200First);
		const pre = stretch(
			[tone200, tone200Right],
			STRETCH_INPUT,
			'preemptive',
			0,
			30,
		);
		assert.deepEqual(pre, pre200First);
	}
});
