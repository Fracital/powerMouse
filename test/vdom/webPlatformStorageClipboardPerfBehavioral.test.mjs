import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualClipboard,
					VirtualPerformance,
					VirtualStorageManager,
				} from './src/realm/mdnWebPlatform.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('VirtualStorageManager and VirtualClipboard handle persist and text roundtrips', async () => {
	const { VirtualClipboard, VirtualStorageManager } = await loadWebPlatform();

	const storage = new VirtualStorageManager();
	assert.equal(await storage.persisted(), false);
	assert.equal(await storage.persist(), false);

	const clipboard = new VirtualClipboard();
	await clipboard.writeText('hello clipboard');
	assert.equal(await clipboard.readText(), 'hello clipboard');
	await clipboard.writeText('');
	assert.equal(await clipboard.readText(), '');
});

test('VirtualPerformance supports User Timing L3 mark and measure options', async () => {
	const { VirtualPerformance } = await loadWebPlatform();
	const perf = new VirtualPerformance();

	assert.equal(typeof perf.timeOrigin, 'number');
	const t0 = perf.now();
	const t1 = perf.now();
	assert.ok(t1 >= t0);

	perf.mark('start-mark', { startTime: 100 });
	perf.mark('end-mark', { startTime: 250 });

	const m = perf.measure('span', {
		start: 'start-mark',
		end: 'end-mark',
		detail: { step: 1 },
	});
	assert.equal(m.duration, 150);
	assert.deepEqual(m.detail, { step: 1 });

	const neg = perf.measure('reverse', { start: 300, end: 100 });
	assert.equal(neg.duration, -200);
});
