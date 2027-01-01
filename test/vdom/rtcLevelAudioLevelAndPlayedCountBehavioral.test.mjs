import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadLevel() {
	const result = await esbuild.build({
		entryPoints: ['src/rtc/level.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('AudioLevel updates every 11th 10ms block with quarter decay and tracks energy', async () => {
	const { AudioLevel } = await loadLevel();
	const meter = new AudioLevel();
	const block = new Float32Array(480).fill(0.5);

	// First 10 blocks do not publish level yet
	for (let i = 0; i < 10; i++) meter.add([block], 480, 48000);
	assert.equal(meter.level, 0);
	assert.ok(Math.abs(meter.duration - 0.1) < 1e-9);

	// 11th block publishes 16384 / 32767 and decays loudest to loudest >> 2
	meter.add([block], 480, 48000);
	assert.ok(Math.abs(meter.level - 16384 / 32767) < 1e-6);
	assert.ok(Math.abs(meter.energy - Math.pow(16384 / 32767, 2) * 0.11) < 1e-6);

	// After 11 silent blocks, level decays to (16384 >> 2) / 32767 = 4096 / 32767
	const silence = new Float32Array(480);
	for (let i = 0; i < 11; i++) meter.add([silence], 480, 48000);
	assert.ok(Math.abs(meter.level - 4096 / 32767) < 1e-6);
});

test('PlayedCount tracks emitted, concealed, silent, and concealment events accurately', async () => {
	const { PlayedCount } = await loadLevel();
	const pc = new PlayedCount();
	const tone = new Float32Array(480).fill(0.25);

	// Packet sound at 16 kHz (480 frames at 48 kHz -> 160 decoded samples)
	pc.made(480, false, false, 16000, 20, 40);
	pc.played([tone], 480, 16000);

	// Two consecutive concealed frames count as one concealment event
	pc.made(480, true, false, 16000, 0, 40);
	pc.made(480, true, true, 16000, 0, 40);
	pc.correct(-120, 16000);

	// Recovery resets concealing state
	pc.made(480, false, false, 16000, 30, 40);
	pc.made(480, true, true, 16000, 0, 40);

	const stats = pc.stats;
	assert.equal(stats.totalSamplesReceived, 160);
	assert.equal(stats.jitterBufferEmittedCount, 320);
	assert.equal(stats.concealedSamples, 440);
	assert.equal(stats.silentConcealedSamples, 320);
	assert.equal(stats.concealmentEvents, 2);
	assert.equal(stats.playout.totalSamplesCount, 480);
	assert.ok(
		Math.abs(stats.jitterBufferDelay - (160 * 20 + 160 * 30) / 1000) < 1e-9,
	);
	assert.ok(Math.abs(stats.jitterBufferTargetDelay - (320 * 40) / 1000) < 1e-9);
});
