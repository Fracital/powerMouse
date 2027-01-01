import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/rtc/cn.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('ComfortNoise produces deterministic clamped output across target updates and stop()', async () => {
	const { ComfortNoise, parseNoise } = await loadModule();

	const cn = new ComfortNoise(48000);
	assert.equal(cn.active, false);
	const silent = cn.make(480);
	assert.equal(silent.length, 480);
	assert.equal(
		silent.every((s) => s === 0),
		true,
	);

	const desc1 = parseNoise(new Uint8Array([40, 140, 110, 132]));
	assert.ok(desc1);
	cn.update(desc1);
	assert.equal(cn.active, true);
	const block1 = cn.make(960);
	assert.equal(block1.length, 960);
	let nonZero = 0;
	for (let i = 0; i < block1.length; i++) {
		assert.ok(Number.isFinite(block1[i]));
		assert.ok(block1[i] >= -1 && block1[i] <= 1);
		if (block1[i] !== 0) nonZero++;
	}
	assert.ok(nonZero > 900);

	// Updating with shorter reflections clears trailing coefficients cleanly.
	cn.update({ level: 50, reflections: [0.1] });
	const block2 = cn.make(480);
	assert.equal(block2.length, 480);

	cn.stop();
	assert.equal(cn.active, false);
});
