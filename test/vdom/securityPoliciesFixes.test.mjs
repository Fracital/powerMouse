import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let mod;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-sec-policies-'));
	const outFile = join(tempDir, 'secPolicies.mjs');
	await esbuild.build({
		stdin: {
			contents: `
				export { openerPolicy, realPolicy, switchesGroup } from './src/coop.ts';
				export { codeAllows } from './src/cspJudge.ts';
				export { sourcesMatch } from './src/cspSources.ts';
				export { metaUpgradesInsecureRequests } from './src/mixedContent.ts';
				export { refererFor } from './src/referrerPolicy.ts';
				export { dataIntegrity, dataURLBytes } from './src/sriDigest.ts';
			`,
			resolveDir: resolve(dirname(fileURLToPath(import.meta.url)), '../..'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		outfile: outFile,
	});
	mod = await import(pathToFileURL(outFile).href);
});

after(() => {
	if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

test('metaUpgradesInsecureRequests requires leading attribute boundaries', () => {
	const { metaUpgradesInsecureRequests } = mod;
	assert.equal(
		metaUpgradesInsecureRequests(
			'<head><meta http-equiv="Content-Security-Policy" content="upgrade-insecure-requests"></head>',
		),
		true,
	);
	assert.equal(
		metaUpgradesInsecureRequests(
			'<head><meta data-http-equiv="Content-Security-Policy" content="upgrade-insecure-requests"></head>',
		),
		false,
	);
	assert.equal(
		metaUpgradesInsecureRequests(
			'<head><meta http-equiv="Content-Security-Policy" data-content="upgrade-insecure-requests" content="default-src \'self\'"></head>',
		),
		false,
	);
	assert.equal(
		metaUpgradesInsecureRequests(
			'<head><meta data-content="x" content="upgrade-insecure-requests" http-equiv="Content-Security-Policy"></head>',
		),
		true,
	);
	assert.equal(
		metaUpgradesInsecureRequests(
			'<head></head><body><meta http-equiv="Content-Security-Policy" content="upgrade-insecure-requests"></body>',
		),
		false,
	);
});

test('coop, referrerPolicy, sriDigest, cspJudge, and cspSources core spec behavior', () => {
	const {
		openerPolicy,
		realPolicy,
		switchesGroup,
		refererFor,
		dataURLBytes,
		dataIntegrity,
		sourcesMatch,
		codeAllows,
	} = mod;

	assert.equal(
		openerPolicy('same-origin; report-to="g"', 'https://example.com'),
		'same-origin',
	);
	assert.equal(openerPolicy('same-origin', 'http://example.com'), '');
	assert.equal(
		switchesGroup(
			[true, 'same-origin-allow-popups', 'https://a.test', ''],
			'',
			'https://b.test',
		),
		false,
	);
	assert.equal(realPolicy('same-origin', true), '');
	assert.equal(realPolicy('', true), 'same-origin');

	assert.equal(
		refererFor(
			new URL('https://user:pass@a.test/path?q=1#frag'),
			new URL('https://a.test/other'),
			'strict-origin-when-cross-origin',
		),
		'https://a.test/path?q=1',
	);
	assert.equal(
		refererFor(
			new URL('https://a.test/path'),
			new URL('http://b.test/other'),
			'strict-origin-when-cross-origin',
		),
		null,
	);

	const bytes = dataURLBytes('data:text/plain;base64,aGVsbG8=');
	assert.equal(new TextDecoder().decode(bytes), 'hello');
	assert.equal(
		dataIntegrity(
			'data:text/plain;base64,aGVsbG8=',
			'sha256-LPJNul+wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ=',
		),
		true,
	);
	assert.equal(dataURLBytes('data:text/plain;base64,a'), null);

	const self = new URL('https://app.example/page');
	assert.equal(
		sourcesMatch(["'self'"], new URL('wss://app.example/ws'), self),
		true,
	);
	assert.equal(
		codeAllows(["'strict-dynamic'", "'nonce-abc'"], 'script-src-elem', {
			url: new URL('https://cdn.example/a.js'),
			parser: true,
			nonce: 'abc',
			self,
		}),
		true,
	);
	assert.equal(
		codeAllows(["'strict-dynamic'", "'nonce-abc'"], 'script-src-elem', {
			url: new URL('https://cdn.example/a.js'),
			parser: true,
			self,
		}),
		false,
	);
});
