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
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-reporting-observer-read-'));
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

test('VirtualReportingObserver reads options.types and options.buffered once each', () => {
	const hub = new wave3.VirtualReportingHub();
	let typesReads = 0;
	let bufferedReads = 0;
	const options = {
		get types() {
			typesReads++;
			return typesReads === 1 ? ['deprecation'] : ['crash'];
		},
		get buffered() {
			bufferedReads++;
			return true;
		},
	};
	const received = [];
	const observer = new wave3.VirtualReportingObserver(
		(reports) => {
			for (const r of reports) received.push(r.type);
		},
		options,
		hub,
	);
	assert.equal(typesReads, 1);
	assert.equal(bufferedReads, 1);

	hub.report('deprecation', 'https://example.test/', { message: 'old' });
	hub.report('crash', 'https://example.test/', { reason: 'boom' });
	observer.observe();
	const flushed = observer.takeRecords();
	assert.deepEqual(
		flushed.map((r) => r.type),
		['deprecation'],
	);
	observer.disconnect();
});
