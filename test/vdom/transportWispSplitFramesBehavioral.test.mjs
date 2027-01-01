import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWispSplit() {
	const result = await esbuild.build({
		entryPoints: ['src/transport/wispSplit.ts'],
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

test('Meter accumulates bytes and decays by half every 500ms', async () => {
	const { Meter } = await loadWispSplit();
	const realNow = performance.now;
	let now = 1000;
	performance.now = () => now;
	try {
		const meter = new Meter();
		assert.equal(meter.value, 0);

		meter.add(1000);
		assert.equal(meter.value, 1000);

		now = 1500;
		assert.ok(Math.abs(meter.value - 500) < 1e-6);

		meter.add(300);
		assert.ok(Math.abs(meter.value - 800) < 1e-6);

		now = 2500;
		assert.ok(Math.abs(meter.value - 200) < 1e-6);
	} finally {
		performance.now = realNow;
	}
});
