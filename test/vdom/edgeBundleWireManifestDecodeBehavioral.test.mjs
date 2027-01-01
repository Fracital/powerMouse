import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tmpDir;
let mod;

before(async () => {
	tmpDir = mkdtempSync(join(tmpdir(), 'stomp-ebw-manifest-'));
	const out = join(tmpDir, 'edgeBundleWire.mjs');
	await esbuild.build({
		entryPoints: ['src/edgeBundleWire.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		outfile: out,
	});
	mod = await import(pathToFileURL(out).href);
});

after(() => {
	if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

it('decodeManifestPayload strips ASCII/Unicode whitespace, comments, and empty lines', () => {
	const enc = new TextEncoder();
	assert.deepEqual(mod.decodeManifestPayload(new Uint8Array(0)), []);

	const raw = [
		'',
		'   \t\r\v\f  ',
		'  https://a.test/1#frag  ',
		'\thttps://a.test/2\r',
		'#comment-only',
		'  #indented-comment  ',
		'\u00a0https://a.test/3#x\ufeff',
		'\u00a0\u2003\ufeff',
		'\ufeff#bom-comment',
		'https://a.test/4',
		'',
	].join('\n');

	assert.deepEqual(mod.decodeManifestPayload(enc.encode(raw)), [
		'https://a.test/1',
		'https://a.test/2',
		'https://a.test/3',
		'https://a.test/4',
	]);

	const roundtrip = mod.encodeManifestPayload([
		' https://b.test/x#1 ',
		'#skip',
		'https://b.test/y',
		'',
	]);
	assert.deepEqual(mod.decodeManifestPayload(roundtrip), [
		'https://b.test/x',
		'https://b.test/y',
	]);
});
