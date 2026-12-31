import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadHelpers() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { getMime, withRefreshMeta } from './src/server/rewrites.ts';
				export { fieldList } from './src/server/fieldList.ts';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${encoded}#${++harnessId}`);
}

test('getMime extracts lowercased, trimmed MIME essence before parameters', async () => {
	const { getMime } = await loadHelpers();

	assert.equal(getMime(''), '');
	assert.equal(getMime('text/html'), 'text/html');
	assert.equal(getMime('  Text/HTML  '), 'text/html');
	assert.equal(
		getMime('Application/JSON; charset=utf-8; boundary=x'),
		'application/json',
	);
	assert.equal(getMime('; charset=utf-8'), '');
});

test('fieldList produces sorted lowercased tuples that round-trip through Headers', async () => {
	const { fieldList } = await loadHelpers();

	assert.deepEqual(fieldList(new Headers()), []);

	const h = new Headers();
	h.append('X-Beta', '2');
	h.append('X-Alpha', '1');
	h.append('x-beta', '3');
	const list = fieldList(h);
	assert.deepEqual(list, [
		['x-alpha', '1'],
		['x-beta', '2, 3'],
	]);

	const copy = new Headers(list);
	assert.equal(copy.get('x-alpha'), '1');
	assert.equal(copy.get('x-beta'), '2, 3');
});

test('withRefreshMeta preserves standards-mode doctype and escapes special characters', async () => {
	const { withRefreshMeta } = await loadHelpers();

	// No doctype: meta prepended directly.
	assert.equal(
		withRefreshMeta('<html><body>hi</body></html>', '0;url=/next'),
		'<meta http-equiv="refresh" content="0;url=/next"><html><body>hi</body></html>',
	);

	// Doctype preserved before meta.
	assert.equal(
		withRefreshMeta('<!doctype html><html></html>', '5;url=https://a.test/'),
		'<!doctype html><meta http-equiv="refresh" content="5;url=https://a.test/"><html></html>',
	);

	// BOM + leading whitespace + uppercase doctype preserved.
	assert.equal(
		withRefreshMeta('\uFEFF  <!DOCTYPE HTML><html></html>', '1;url=/ok'),
		'\uFEFF  <!DOCTYPE HTML><meta http-equiv="refresh" content="1;url=/ok"><html></html>',
	);

	// Escapes &, ", and < in refresh value.
	assert.equal(
		withRefreshMeta('<!doctype html><p>', '0;url=/?a=1&b="2"&c=<3>'),
		'<!doctype html><meta http-equiv="refresh" content="0;url=/?a=1&amp;b=&quot;2&quot;&amp;c=&lt;3>"><p>',
	);
});
