import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadUrlShape() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/urlShape.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('unresolvable matches expected results with URL.canParse and fallback', async () => {
	const { unresolvable } = await loadUrlShape();
	const cases = [
		// [value, base, expected]
		['relative/path', 'https://example.com/dir/', false],
		['/root/path?a=1#b', 'https://example.com/', false],
		['https://other.test/ok', 'https://example.com/', false],
		['mailto:user@example.com', 'https://example.com/', false],
		['https://', 'https://example.com/', true],
		['http://[::1', 'https://example.com/', true],
		['//:0', 'https://example.com/', true],
		['http://a b', 'https://example.com/', false],
		['  https://   ', 'https://example.com/', true],
		['foo bar', 'https://example.com/', false],
		['path/ok', 'about:blank', false],
		['https://example.com', 'about:blank', false],
		['https://', 'about:blank', true],
		['//:0', 'data:text/html,hi', true],
	];

	const hadCanParse = typeof URL.canParse === 'function';
	const savedCanParse = URL.canParse;
	try {
		assert.equal(hadCanParse, true);
		for (const [value, base, expected] of cases) {
			assert.equal(
				unresolvable(value, base),
				expected,
				`URL.canParse path mismatch for (${JSON.stringify(value)}, ${JSON.stringify(base)})`,
			);
		}

		// Force fallback path when URL.canParse is absent.
		URL.canParse = undefined;
		for (const [value, base, expected] of cases) {
			assert.equal(
				unresolvable(value, base),
				expected,
				`fallback path mismatch for (${JSON.stringify(value)}, ${JSON.stringify(base)})`,
			);
		}
	} finally {
		if (hadCanParse) {
			URL.canParse = savedCanParse;
		}
	}
});

test('unresolvable handles bad base by checking http/https fallback bases', async () => {
	const { unresolvable } = await loadUrlShape();
	assert.equal(unresolvable('relative/file.js', 'not-a-valid-base'), false);
	assert.equal(unresolvable('https://', 'not-a-valid-base'), true);
	assert.equal(unresolvable('//:0', 'not-a-valid-base'), true);
});
