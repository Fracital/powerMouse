import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let wave3;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-reporting-hub-cap-'));
	const out = join(tempDir, 'mdnWave3Platform.mjs');
	await esbuild.build({
		entryPoints: [resolve('src/realm/mdnWave3Platform.ts')],
		outfile: out,
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		target: 'es2022',
	});
	wave3 = await import(pathToFileURL(out).href);
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('VirtualReportingHub clamps negative, fractional, NaN, and Infinity maxBufferSize', () => {
	const countBuffered = (hub) => {
		const obs = new wave3.VirtualReportingObserver(
			() => {},
			{ buffered: true },
			hub,
		);
		obs.observe();
		const records = obs.takeRecords();
		obs.disconnect();
		return records.length;
	};

	const neg = new wave3.VirtualReportingHub(-5);
	neg.report('deprecation', 'https://example.test/', { message: 'a' });
	assert.equal(countBuffered(neg), 0);

	const frac = new wave3.VirtualReportingHub(2.9);
	for (let i = 0; i < 5; i++) {
		frac.report('deprecation', 'https://example.test/', { i });
	}
	assert.equal(countBuffered(frac), 2);

	const nan = new wave3.VirtualReportingHub(Number.NaN);
	for (let i = 0; i < 120; i++) {
		nan.report('deprecation', 'https://example.test/', { i });
	}
	assert.equal(countBuffered(nan), 100);

	const inf = new wave3.VirtualReportingHub(Number.POSITIVE_INFINITY);
	for (let i = 0; i < 120; i++) {
		inf.report('deprecation', 'https://example.test/', { i });
	}
	assert.equal(countBuffered(inf), 100);
});
