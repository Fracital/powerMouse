import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let webPlatform;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-nav-perf-single-read-'));
	const out = join(tempDir, 'mdnWebPlatform.mjs');
	await esbuild.build({
		entryPoints: [resolve('src/realm/mdnWebPlatform.ts')],
		outfile: out,
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		target: 'es2022',
	});
	webPlatform = await import(pathToFileURL(out).href);
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('VirtualNavigator reads options.languages once', () => {
	let reads = 0;
	const nav = new webPlatform.VirtualNavigator({
		get languages() {
			reads++;
			return reads === 1 ? ['fr-FR', 'fr'] : ['de-DE'];
		},
	});
	assert.equal(reads, 1);
	assert.deepEqual(nav.languages, ['fr-FR', 'fr']);
});

test('VirtualPerformance constructor reads options.now once', () => {
	let reads = 0;
	const perf = new webPlatform.VirtualPerformance({
		get now() {
			reads++;
			return reads === 1 ? () => 123 : () => 999;
		},
	});
	assert.equal(reads, 1);
	assert.equal(perf.now(), 123);
});
