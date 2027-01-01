import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return await import(url);
}

test('sri helpers normalize marks, keep markIntegrity idempotent, and pick strongest digests', async () => {
	const {
		integrityMark,
		markIntegrity,
		base64Standard,
		splitIntegrityMark,
		withIntegrityMark,
		strongestItems,
	} = await loadModule('src/sri.ts');

	assert.equal(integrityMark(null), '');
	assert.equal(integrityMark(undefined), '');
	assert.equal(integrityMark(''), ';sri=none');
	assert.equal(integrityMark('invalid-token'), ';sri=none');
	assert.equal(integrityMark('SHA256-abc'), ';sri=none');
	assert.equal(
		integrityMark('sha384-ab+c/d==?ct=text/js sha-256-ef=='),
		';sri=384-ab-c_d.256-ef',
	);

	assert.equal(base64Standard('ab-c_d'), 'ab+c/d==');
	assert.equal(base64Standard('abcd'), 'abcd');

	assert.deepEqual(splitIntegrityMark('binary'), ['binary', '']);
	assert.deepEqual(splitIntegrityMark('binary;sri=256-abc'), [
		'binary',
		'256-abc',
	]);

	const dir = '/stomp/id/';
	const routed = 'https://proxy.test/stomp/id/js/https://example.com/app.js';
	const marked = markIntegrity(routed, 'sha256-abc=', dir);
	assert.equal(
		marked,
		'https://proxy.test/stomp/id/js;sri=256-abc/https://example.com/app.js',
	);
	// Idempotent and leaves data: URLs untouched.
	assert.equal(markIntegrity(marked, 'sha384-xyz=', dir), marked);
	assert.equal(
		markIntegrity('data:text/javascript,1', 'sha256-abc=', dir),
		'data:text/javascript,1',
	);

	// withIntegrityMark ignores wrong directory and query-before-path URLs.
	assert.equal(
		withIntegrityMark('https://proxy.test/other/js/x', ';sri=256-abc', dir),
		'https://proxy.test/other/js/x',
	);
	assert.equal(
		withIntegrityMark(
			'https://proxy.test?next=/stomp/id/js/x',
			';sri=256-abc',
			dir,
		),
		'https://proxy.test?next=/stomp/id/js/x',
	);

	assert.deepEqual(strongestItems(''), []);
	assert.deepEqual(strongestItems('sha256-aa sha384-bb sha384-cc'), [
		{ algorithm: 'sha384', digest: 'bb==' },
		{ algorithm: 'sha384', digest: 'cc==' },
	]);
	assert.deepEqual(strongestItems('sha384-bb sha512-dd sha256-aa'), [
		{ algorithm: 'sha512', digest: 'dd==' },
	]);
});
