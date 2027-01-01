import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadContentPolicies() {
	const entry = path.join(ROOT, 'src/server/contentPolicies.ts');
	const result = await esbuild.build({
		stdin: {
			contents: `export * from ${JSON.stringify(entry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('refusesAncestors skips full CSP parsing when frame-ancestors is absent while preserving exact XFO and CSP semantics', async () => {
	const { refusesAncestors } = await loadContentPolicies();
	const url = new URL('https://app.example.com/page');

	// CSP without frame-ancestors falls through to X-Frame-Options
	const noFaNoXfo = new Headers({
		'content-security-policy':
			"default-src 'self'; script-src 'self' https://cdn.example.com",
	});
	assert.equal(
		refusesAncestors(noFaNoXfo, url, ['https://other.example.com']),
		false,
	);

	const noFaDeny = new Headers({
		'content-security-policy': "default-src 'self'",
		'x-frame-options': 'DENY',
	});
	assert.equal(refusesAncestors(noFaDeny, url, [url.origin]), true);

	const noFaSameOrigin = new Headers({
		'content-security-policy': "default-src 'self'",
		'x-frame-options': 'SAMEORIGIN',
	});
	assert.equal(refusesAncestors(noFaSameOrigin, url, [url.origin]), false);
	assert.equal(
		refusesAncestors(noFaSameOrigin, url, ['https://other.example.com']),
		true,
	);

	// CSP with frame-ancestors (mixed case) overrides X-Frame-Options
	const faSelf = new Headers({
		'content-security-policy': "default-src 'self'; Frame-Ancestors 'self'",
		'x-frame-options': 'DENY',
	});
	assert.equal(refusesAncestors(faSelf, url, [url.origin]), false);
	assert.equal(
		refusesAncestors(faSelf, url, ['https://other.example.com']),
		true,
	);

	const faNone = new Headers({
		'content-security-policy': "frame-ancestors 'none'",
	});
	assert.equal(refusesAncestors(faNone, url, [url.origin]), true);

	// No CSP header at all
	const emptyHeaders = new Headers();
	assert.equal(
		refusesAncestors(emptyHeaders, url, ['https://other.example.com']),
		false,
	);
});
