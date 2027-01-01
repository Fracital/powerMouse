import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/server/reportUploads.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('reportingEndpoints cursor scanner matches single, multi, params, duplicates, escapes, unclosed quotes, and trust rules', async () => {
	const { reportingEndpoints } = await loadModule();
	const httpsBase = new URL('https://example.com/page');
	const httpBase = new URL('http://example.com/page');

	assert.equal(reportingEndpoints(null, httpsBase), undefined);
	assert.equal(reportingEndpoints('', httpsBase), undefined);
	assert.equal(
		reportingEndpoints('default="https://example.com/r"', httpBase),
		undefined,
	);

	assert.deepEqual(
		{
			...reportingEndpoints('default="https://example.com/reports"', httpsBase),
		},
		{ default: 'https://example.com/reports' },
	);

	assert.deepEqual(
		{
			...reportingEndpoints(
				'csp="https://example.com/csp", nel="https://reports.example/nel";x=1, main="/r"',
				httpsBase,
			),
		},
		{
			csp: 'https://example.com/csp',
			nel: 'https://reports.example/nel',
			main: 'https://example.com/r',
		},
	);

	// Parameters after closing quote are ignored
	assert.deepEqual(
		{
			...reportingEndpoints(
				'default="https://example.com/r";a=1;b=2',
				httpsBase,
			),
		},
		{ default: 'https://example.com/r' },
	);

	// Duplicate keys keep the last entry
	assert.deepEqual(
		{
			...reportingEndpoints(
				'a="https://example.com/1", a="https://example.com/2"',
				httpsBase,
			),
		},
		{ a: 'https://example.com/2' },
	);

	// Backslash escapes inside value are unescaped
	assert.deepEqual(
		{ ...reportingEndpoints('a="https://example.com/r\\x"', httpsBase) },
		{ a: 'https://example.com/rx' },
	);

	// Unclosed/malformed entry does not swallow a following valid entry
	assert.deepEqual(
		{
			...reportingEndpoints(
				'a="https://example.com/r, b="https://example.com/ok"',
				httpsBase,
			),
		},
		{ b: 'https://example.com/ok' },
	);

	// Invalid / insecure entries yield undefined
	assert.equal(
		reportingEndpoints('bad=unquoted, also-bad=123', httpsBase),
		undefined,
	);
	assert.equal(
		reportingEndpoints('default="http://example.com/reports"', httpsBase),
		undefined,
	);

	// Loopback HTTP is accepted as potentially trustworthy
	assert.deepEqual(
		{ ...reportingEndpoints('local="http://127.0.0.1:8080/r"', httpsBase) },
		{ local: 'http://127.0.0.1:8080/r' },
	);
});
