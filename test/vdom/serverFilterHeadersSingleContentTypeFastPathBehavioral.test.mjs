import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/server/filterHeaders.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('filterResponseHeaders singleContentType fast path handles comma lists, quotes, charset inheritance, invalid types, and unicode whitespace', async () => {
	const { filterResponseHeaders } = await loadModule();
	const filter = (ct) =>
		filterResponseHeaders(
			new Headers({ 'content-type': ct }),
			200,
			null,
			undefined,
			undefined,
			() => '',
		).get('content-type');

	// Single type without comma
	assert.equal(
		filter('  text/html; charset=utf-8  '),
		'text/html; charset=utf-8',
	);

	// Multiple valid types: last wins
	assert.equal(
		filter('application/javascript, text/javascript'),
		'text/javascript',
	);
	assert.equal(
		filter('application/octet-stream, application/javascript'),
		'application/javascript',
	);

	// Same essence inherits earlier charset if later omits one
	assert.equal(
		filter('text/javascript; charset=utf-8, text/javascript'),
		'text/javascript;charset=utf-8',
	);
	assert.equal(
		filter('text/javascript; charset=utf-8, text/javascript; charset=latin1'),
		'text/javascript; charset=latin1',
	);
	// Different essence drops earlier charset
	assert.equal(filter('text/plain; charset=utf-8, text/html'), 'text/html');

	// Commas inside quoted parameters are not separators
	assert.equal(filter('text/plain; foo="a,b"'), 'text/plain; foo="a,b"');
	assert.equal(filter('text/plain; foo="a\\",b"'), 'text/plain; foo="a\\",b"');
	assert.equal(
		filter('text/html; foo="a,b"; charset=utf-8, text/html'),
		'text/html;charset=utf-8',
	);

	// Invalid values skipped; if all invalid, first is returned
	assert.equal(filter('not-a-mime, */*'), 'not-a-mime');
	assert.equal(filter('not-a-mime, text/plain'), 'text/plain');

	// Unicode whitespace boundary fallback
	assert.equal(
		filter('\u00a0text/plain; charset=utf-8\u00a0, \u00a0text/plain\u00a0'),
		'text/plain;charset=utf-8',
	);
});
