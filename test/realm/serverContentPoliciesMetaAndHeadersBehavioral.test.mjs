import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadContentPolicies() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/server/contentPolicies.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('responsePolicies, directiveOf, and integrityPolicyDestinations parse CSP and Integrity-Policy headers', async () => {
	const { responsePolicies, directiveOf, integrityPolicyDestinations } =
		await loadContentPolicies();

	assert.equal(responsePolicies(new Headers()).length, 0);

	const h = new Headers({
		'content-security-policy': "default-src 'self'",
		'content-security-policy-report-only': "script-src 'none'",
	});
	const parsed = responsePolicies(h);
	assert.equal(parsed.length, 2);
	assert.equal(parsed[0].disposition, 'enforce');
	assert.equal(parsed[1].disposition, 'report');

	assert.equal(directiveOf('script'), 'script-src-elem');
	assert.equal(directiveOf('style'), 'style-src-elem');
	assert.equal(directiveOf('image'), 'img-src');
	assert.equal(directiveOf('worker'), 'worker-src');
	assert.equal(directiveOf(''), 'connect-src');
	assert.equal(directiveOf('unknown-dest'), null);

	assert.deepEqual(
		integrityPolicyDestinations(
			'blocked-destinations=(script), sources=(inline)',
		),
		['script'],
	);
	assert.deepEqual(
		integrityPolicyDestinations('blocked-destinations=(style)'),
		[],
	);
	assert.deepEqual(integrityPolicyDestinations(null), []);
});

test('metaPolicies skips comments/body and decodes entities; embeddingVerdict and refusesAncestors match spec', async () => {
	const { metaPolicies, embeddingVerdict, refusesAncestors } =
		await loadContentPolicies();

	const markup = [
		'<html><head>',
		'<!-- <meta http-equiv="Content-Security-Policy" content="default-src \'none\'"> -->',
		'<meta http-equiv="Content-Security-Policy" content="img-src &#x27;self&#x27; https://cdn.example">',
		'</head><body>',
		'<meta http-equiv="Content-Security-Policy" content="script-src \'none\'">',
		'</body></html>',
	].join('');
	const metas = metaPolicies(markup);
	assert.equal(metas.length, 1);
	assert.equal(metas[0].source, 'meta');
	assert.deepEqual(metas[0].directives.get('img-src'), [
		"'self'",
		'https://cdn.example',
	]);

	// embeddingVerdict
	assert.equal(
		embeddingVerdict(
			new Headers({ 'allow-csp-from': '*' }),
			"script-src 'none'",
			'https://parent.example',
		),
		'apply',
	);
	assert.equal(
		embeddingVerdict(
			new Headers({
				'content-security-policy': "script-src 'none'",
			}),
			"script-src 'self'",
			'https://parent.example',
		),
		'accept',
	);
	assert.equal(
		embeddingVerdict(
			new Headers({
				'content-security-policy': "script-src 'self' https://evil.example",
			}),
			"script-src 'self'",
			'https://parent.example',
		),
		'refuse',
	);

	// refusesAncestors with frame-ancestors and X-Frame-Options fallback
	const url = new URL('https://app.example/frame');
	assert.equal(
		refusesAncestors(new Headers({ 'x-frame-options': 'DENY' }), url, [
			'https://app.example',
		]),
		true,
	);
	assert.equal(
		refusesAncestors(new Headers({ 'x-frame-options': 'SAMEORIGIN' }), url, [
			'https://app.example',
		]),
		false,
	);
	assert.equal(
		refusesAncestors(new Headers({ 'x-frame-options': 'SAMEORIGIN' }), url, [
			'https://other.example',
		]),
		true,
	);
	assert.equal(
		refusesAncestors(
			new Headers({
				'content-security-policy': 'frame-ancestors https://trusted.example',
				'x-frame-options': 'DENY',
			}),
			url,
			['https://trusted.example'],
		),
		false,
	);
	assert.equal(
		refusesAncestors(
			new Headers({ 'x-frame-options': 'DENY, ALLOWALL' }),
			url,
			['https://app.example'],
		),
		true,
	);
});
