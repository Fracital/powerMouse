import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

function loadTs(relPath) {
	const result = esbuild.buildSync({
		entryPoints: [path.join(root, relPath)],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', result.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('dnr/re2 compiles valid patterns with capturing, case sensitivity, and literal hints', () => {
	const { compileRE2 } = loadTs('src/extensions/dnr/re2.ts');

	const captured = compileRE2('^https://example\\.com/(foo|bar)/(\\d+)$', {
		caseSensitive: false,
		requireCapturing: true,
	});
	assert.equal(captured.ok, true);
	assert.equal(captured.groups, 2);
	const re = new RegExp(captured.source, captured.flags);
	const m = re.exec('https://EXAMPLE.COM/foo/42');
	assert.equal(m?.[1], 'foo');
	assert.equal(m?.[2], '42');

	const nonCaptured = compileRE2('^https://example\\.com/(foo|bar)/(\\d+)$', {
		caseSensitive: true,
		requireCapturing: false,
	});
	assert.equal(nonCaptured.ok, true);
	assert.equal(nonCaptured.groups, 0);
	const reCase = new RegExp(nonCaptured.source, nonCaptured.flags);
	assert.equal(reCase.test('https://example.com/foo/42'), true);
	assert.equal(reCase.test('https://EXAMPLE.COM/foo/42'), false);
	assert.ok(nonCaptured.required.some((s) => s.includes('example.com')));
});

test('dnr/re2 reports syntaxError and memoryLimitExceeded', () => {
	const { compileRE2 } = loadTs('src/extensions/dnr/re2.ts');

	const bad = compileRE2('(unclosed', {
		caseSensitive: false,
		requireCapturing: false,
	});
	assert.equal(bad.ok, false);
	assert.equal(bad.reason, 'syntaxError');

	const huge = compileRE2('a{1000}', {
		caseSensitive: false,
		requireCapturing: false,
		maxMem: 64,
	});
	assert.equal(huge.ok, false);
	assert.equal(huge.reason, 'memoryLimitExceeded');
});
