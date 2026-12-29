import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let metaPolicies;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-content-policies-'));
	const outFile = join(tempDir, 'contentPolicies.mjs');
	await esbuild.build({
		stdin: {
			contents: `export { metaPolicies } from './src/server/contentPolicies.ts';`,
			resolveDir: resolve(dirname(fileURLToPath(import.meta.url)), '../..'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		outfile: outFile,
	});
	const mod = await import(pathToFileURL(outFile).href);
	metaPolicies = mod.metaPolicies;
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('metaPolicies requires attribute boundaries for http-equiv and content', () => {
	const html = [
		'<html><head>',
		`<meta data-http-equiv="Content-Security-Policy" content="default-src 'none'">`,
		`<meta http-equiv="Content-Security-Policy" data-content="default-src *" content="default-src 'self'">`,
		'</head><body></body></html>',
	].join('');

	const policies = metaPolicies(html);
	assert.equal(policies.length, 1);
	assert.equal(policies[0].text, "default-src 'self'");
	assert.deepEqual(policies[0].directives.get('default-src'), ["'self'"]);
});

test('metaPolicies replaces NUL and surrogate numeric character references with U+FFFD', () => {
	const html = `<html><head><meta http-equiv="Content-Security-Policy" content="default-src &#0; &#x0; &#xD800; &#xDFFF;"></head><body></body></html>`;
	const policies = metaPolicies(html);
	assert.equal(policies.length, 1);
	const sources = policies[0].directives.get('default-src');
	assert.deepEqual(sources, ['\uFFFD', '\uFFFD', '\uFFFD', '\uFFFD']);
});
