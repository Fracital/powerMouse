import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadReportUploads() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { reportingEndpoints } from './src/server/reportUploads.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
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

test('reportingEndpoints trusts *.localhost and loopback http endpoints per W3C Secure Contexts', async () => {
	const { reportingEndpoints } = await loadReportUploads();
	const base = new URL('https://example.com/');

	const header = [
		'sub="http://sub.localhost/report"',
		'nested="http://a.b.localhost:8080/r"',
		'local="http://localhost/r"',
		'v4="http://127.0.0.1:9000/r"',
		'v6="http://[::1]:9000/r"',
		'tls="https://collector.example/r"',
		'plain="http://example.com/r"',
		'fake="http://notlocalhost/r"',
	].join(', ');

	assert.deepEqual(
		{ ...reportingEndpoints(header, base) },
		{
			sub: 'http://sub.localhost/report',
			nested: 'http://a.b.localhost:8080/r',
			local: 'http://localhost/r',
			v4: 'http://127.0.0.1:9000/r',
			v6: 'http://[::1]:9000/r',
			tls: 'https://collector.example/r',
		},
	);
});
