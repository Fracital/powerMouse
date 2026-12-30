import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTsModule(path) {
	const result = await esbuild.build({
		entryPoints: [path],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const reportMod = await loadTsModule('src/server/reportUploads.ts');
const poolMod = await loadTsModule('src/server/rewritePool.ts');

test('reportUploads reportingEndpoints parses valid https endpoints and drops invalid ones', () => {
	const base = new URL('https://app.example/page');
	const map = reportMod.reportingEndpoints(
		'default="https://reports.example/csp", bad="http://insecure.example/r", rel="/r"',
		base,
	);
	assert.equal(Object.getPrototypeOf(map), null);
	assert.equal(map.default, 'https://reports.example/csp');
	assert.equal(map.rel, 'https://app.example/r');
	assert.equal('bad' in map, false);
	assert.equal(
		reportMod.reportingEndpoints(
			'default="https://reports.example/csp"',
			new URL('http://app.example/page'),
		),
		undefined,
	);
});

test('RewritePool constructs cleanly with empty ports array', () => {
	const pool = new poolMod.RewritePool([]);
	assert.equal(typeof pool.rewrite, 'function');
});
