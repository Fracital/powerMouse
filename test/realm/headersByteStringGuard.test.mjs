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
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-headers-bytestring-'));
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

test('VirtualHeaders rejects NUL, CR, LF, and non-ByteString (>0xff) values', () => {
	const h = new webPlatform.VirtualHeaders();
	for (const bad of [
		'a\0b',
		'a\rb',
		'a\nb',
		'a\r\nb',
		'caf\u0100',
		'\u{1f600}',
	]) {
		assert.throws(() => h.set('x-test', bad), TypeError);
		assert.throws(() => h.append('x-test', bad), TypeError);
	}
	h.set('x-latin1', '  caf\u00e9\t');
	assert.equal(h.get('x-latin1'), 'caf\u00e9');
	assert.throws(() => h.set('x-bad\r\nname', 'ok'), TypeError);
});
