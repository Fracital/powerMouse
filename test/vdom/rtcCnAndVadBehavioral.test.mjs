import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const built = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('rtc/cn parses RFC 3389 comfort noise packets and generates bounded finite samples', async () => {
	const { parseNoise, ComfortNoise } = await loadModule('src/rtc/cn.ts');

	assert.equal(parseNoise(new Uint8Array(0)), null);
	const desc = parseNoise(new Uint8Array([0x80 | 50, 127, 191, 63]));
	assert.equal(desc.level, 50);
	assert.deepEqual(desc.reflections, [0, 0.5, -0.5]);

	// Reflection count capped at MAX_ORDER (12).
	const longDesc = parseNoise(new Uint8Array(20));
	assert.equal(longDesc.reflections.length, 12);

	const cn = new ComfortNoise(16000);
	assert.equal(cn.active, false);
	const silent = cn.make(160);
	assert.equal(silent.length, 160);
	assert.ok(silent.every((s) => s === 0));

	cn.update(desc);
	assert.equal(cn.active, true);
	const noise = cn.make(320);
	assert.equal(noise.length, 320);
	let nonZero = 0;
	for (let i = 0; i < noise.length; i++) {
		assert.ok(Number.isFinite(noise[i]) && Math.abs(noise[i]) <= 1);
		if (noise[i] !== 0) nonZero++;
	}
	assert.ok(nonZero > 0);

	cn.stop();
	assert.equal(cn.active, false);
	assert.ok(cn.make(160).every((s) => s === 0));
});

test('rtc/vad computes WebRTC SPL primitives and classifies silence vs active audio', async () => {
	const { s16, normW32, divW32W16, energy, Vad } =
		await loadModule('src/rtc/vad.ts');

	assert.equal(s16(32768), -32768);
	assert.equal(s16(-32769), 32767);
	assert.equal(normW32(0), 0);
	assert.equal(normW32(1), 30);
	assert.equal(divW32W16(100, 0), 0x7fffffff);
	assert.equal(divW32W16(100, 4), 25);

	const samples = new Int16Array([10, -20, 30, -40]);
	assert.equal(energy(samples, 4), 100 + 400 + 900 + 1600);

	const vad = new Vad(2);
	const silence = new Int16Array(160);
	assert.equal(vad.process(silence, 16000), 0);
});
