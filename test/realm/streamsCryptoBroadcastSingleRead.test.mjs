import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let mod;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-bc-single-read-'));
	const out = join(tempDir, 'mdnStreamsCrypto.mjs');
	await esbuild.build({
		entryPoints: [resolve('src/realm/mdnStreamsCrypto.ts')],
		outfile: out,
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		target: 'es2022',
	});
	mod = await import(pathToFileURL(out).href);
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('VirtualBroadcastChannel reads options.origin and options.hub once each', () => {
	const hub = new mod.VirtualBroadcastChannelHub();
	let originReads = 0;
	let hubReads = 0;
	const ch = new mod.VirtualBroadcastChannel('chan', {
		get origin() {
			originReads++;
			return originReads === 1 ? 'https://a.test' : 'https://b.test';
		},
		get hub() {
			hubReads++;
			return hubReads === 1 ? hub : new mod.VirtualBroadcastChannelHub();
		},
	});
	assert.equal(originReads, 1);
	assert.equal(hubReads, 1);
	assert.equal(ch.origin, 'https://a.test');
	ch.close();
});
