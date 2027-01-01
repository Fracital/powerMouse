import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadReportUploads() {
	const result = await esbuild.build({
		entryPoints: ['src/server/reportUploads.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { reportingEndpoints } = await loadReportUploads();

describe('server/reportUploads reportingEndpoints', () => {
	const httpsBase = new URL('https://app.example.com/path/page.html');

	test('returns undefined for empty header, non-https documents, and untrustworthy endpoints', () => {
		assert.equal(reportingEndpoints(null, httpsBase), undefined);
		assert.equal(reportingEndpoints('', httpsBase), undefined);
		assert.equal(
			reportingEndpoints(
				'main="https://reports.example.com/in"',
				new URL('http://app.example.com/'),
			),
			undefined,
		);
		assert.equal(
			reportingEndpoints('bad="http://insecure.example.com/r"', httpsBase),
			undefined,
		);
		assert.equal(
			reportingEndpoints('bad="https://[::invalid]/r"', httpsBase),
			undefined,
		);
	});

	test('parses single, escaped, relative, loopback, duplicate, and multi endpoints', () => {
		assert.deepEqual(
			{ ...reportingEndpoints('main="https://r.example.com/v1"', httpsBase) },
			{ main: 'https://r.example.com/v1' },
		);

		const parsed = reportingEndpoints(
			[
				'rel="/csp-report"',
				'esc="https://r.example.com/a\\b"',
				'lh="http://localhost:8080/r"',
				'v4="http://127.0.0.1:9000/r"',
				'v6="http://[::1]:7000/r"',
				'skip="http://evil.example.com/x"',
				'dup="https://first.example.com/1";foo=bar',
				'dup="https://second.example.com/2"',
			].join(', '),
			httpsBase,
		);

		assert.deepEqual(
			{ ...parsed },
			{
				rel: 'https://app.example.com/csp-report',
				esc: 'https://r.example.com/ab',
				lh: 'http://localhost:8080/r',
				v4: 'http://127.0.0.1:9000/r',
				v6: 'http://[::1]:7000/r',
				dup: 'https://second.example.com/2',
			},
		);
		assert.equal(Object.getPrototypeOf(parsed), null);
	});
});
