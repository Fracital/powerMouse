import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadCn() {
	const result = await esbuild.build({
		entryPoints: ['src/rtc/cn.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { ComfortNoise, parseNoise } = await loadCn();

describe('rtc/cn ComfortNoise Box-Muller spare cache', () => {
	test('generates finite, zero-mean, target-power noise and resets cleanly on stop()', () => {
		const desc = parseNoise(new Uint8Array([30, 127, 127]));
		assert.ok(desc);
		const cn = new ComfortNoise(48000);
		assert.equal(cn.active, false);
		assert.equal(
			cn.make(16).every((v) => v === 0),
			true,
		);

		cn.update(desc);
		assert.equal(cn.active, true);
		const samples = cn.make(9600);
		assert.equal(samples.length, 9600);

		let sum = 0;
		let sumSq = 0;
		for (let i = 0; i < samples.length; i++) {
			const v = samples[i];
			assert.equal(Number.isFinite(v), true);
			assert.equal(v >= -1 && v <= 1, true);
			sum += v;
			sumSq += v * v;
		}
		const mean = sum / samples.length;
		const rmsDb = 10 * Math.log10(sumSq / samples.length);
		// -30 dBov played 2.6 dB lower = -32.6 dBFS
		assert.ok(Math.abs(mean) < 0.01, `mean too far from 0: ${mean}`);
		assert.ok(
			Math.abs(rmsDb - -32.6) < 2.0,
			`rmsDb out of range: ${rmsDb.toFixed(2)}`,
		);

		cn.stop();
		assert.equal(cn.active, false);
		const odd = new ComfortNoise(48000);
		odd.update(desc);
		odd.make(1); // leaves spare sample queued
		odd.stop();
		const afterStop = odd.make(32);
		assert.equal(
			afterStop.every((v) => v === 0),
			true,
		);
	});
});
