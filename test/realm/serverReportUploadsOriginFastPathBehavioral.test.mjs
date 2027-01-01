import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

function loadReportUploads() {
	const res = esbuild.buildSync({
		entryPoints: [path.join(ROOT, 'src/server/reportUploads.ts')],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	const fn = new Function(
		'exports',
		'require',
		'module',
		res.outputFiles[0].text,
	);
	fn(mod.exports, require, mod);
	return mod.exports;
}

test('reportUploads.queueReport uses fastCanonicalOrigin for canonical URLs and falls back cleanly', async () => {
	const { queueReport } = loadReportUploads();
	const posted = [];
	const uploader = {
		cookie: async () => '',
		bare: {
			fetch: async (url, init) => {
				posted.push({ url: String(url), method: init.method, body: init.body });
				return new Response(null, { status: 204 });
			},
		},
	};
	const endpoint = new URL('https://reports.test/collect');

	const badText = JSON.stringify({
		type: 'csp-violation',
		url: 'not-a-url',
		body: { directive: 'script-src' },
	});
	await queueReport(uploader, endpoint, badText, 'c1');
	assert.equal(posted.length, 0);

	const goodText = JSON.stringify({
		type: 'csp-violation',
		url: 'https://reports.test/page?a=1',
		body: { directive: 'script-src' },
	});
	await queueReport(uploader, endpoint, goodText, 'c1');
	assert.ok(posted.length >= 1);
	assert.equal(posted[0].method, 'POST');
});
