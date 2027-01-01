import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/server/reportUploads.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { reportingEndpoints } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#report-uploads-w783`
);

test('reportingEndpoints returns a null-proto map of trustworthy resolved URLs and overwrites duplicates', () => {
	const doc = new URL('https://app.example/dir/page.html');
	const map = reportingEndpoints(
		'default="https://reports.example/collect", rel="/r/csp", dup="https://old.example/1", dup="https://new.example/2", local="http://127.0.0.1:8080/r"',
		doc,
	);

	assert.ok(map);
	assert.equal(Object.getPrototypeOf(map), null);
	assert.equal(map.default, 'https://reports.example/collect');
	assert.equal(map.rel, 'https://app.example/r/csp');
	assert.equal(map.dup, 'https://new.example/2');
	assert.equal(map.local, 'http://127.0.0.1:8080/r');
});

test('reportingEndpoints rejects null, empty, malformed, http endpoints, and non-HTTPS documents', () => {
	const httpsDoc = new URL('https://app.example/');
	const httpDoc = new URL('http://app.example/');

	assert.equal(reportingEndpoints(null, httpsDoc), undefined);
	assert.equal(reportingEndpoints('', httpsDoc), undefined);
	assert.equal(
		reportingEndpoints('default="https://reports.example/r"', httpDoc),
		undefined,
	);
	assert.equal(
		reportingEndpoints('insecure="http://reports.example/r"', httpsDoc),
		undefined,
	);
	assert.equal(
		reportingEndpoints('bad=unquoted, also-bad', httpsDoc),
		undefined,
	);
	assert.equal(
		reportingEndpoints(
			'ok="https://reports.example/ok", bad="http://evil.example/no"',
			httpsDoc,
		)?.bad,
		undefined,
	);
});
