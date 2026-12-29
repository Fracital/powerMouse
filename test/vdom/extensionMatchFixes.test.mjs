import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let mod;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-ext-match-'));
	const outFile = join(tempDir, 'bundle.mjs');
	const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
	await esbuild.build({
		stdin: {
			contents: `export { matchesPattern, patternToRegExp } from './src/extensions/match.ts';`,
			resolveDir: repoRoot,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		outfile: outFile,
		logLevel: 'silent',
	});
	mod = await import(pathToFileURL(outFile).href);
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('patternToRegExp rejects empty non-file hosts and malformed wildcard hosts', () => {
	assert.equal(mod.patternToRegExp('https:///foo'), null);
	assert.equal(mod.patternToRegExp('https://*./*'), null);
	assert.equal(mod.patternToRegExp('https://foo.*.example.com/*'), null);
	assert.equal(mod.patternToRegExp('https://foo*bar.com/*'), null);
	assert.ok(mod.patternToRegExp('file:///tmp/*') instanceof RegExp);
});

test('matchesPattern prevents query/fragment delimiters from bypassing wildcard host checks', () => {
	assert.equal(
		mod.matchesPattern('https://*.example.com/*', 'https://example.com/a'),
		true,
	);
	assert.equal(
		mod.matchesPattern('https://*.example.com/*', 'https://sub.example.com/a'),
		true,
	);
	assert.equal(
		mod.matchesPattern(
			'https://*.example.com/*',
			'https://evil.test/?x=.example.com/',
		),
		false,
	);
	assert.equal(
		mod.matchesPattern(
			'https://*.example.com/*',
			'https://evil.test/?.example.com/',
		),
		false,
	);
	assert.equal(
		mod.matchesPattern('https://*.example.com/*', 'https://notexample.com/'),
		false,
	);
});
