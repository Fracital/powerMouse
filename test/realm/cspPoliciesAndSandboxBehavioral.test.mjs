import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCsp() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/csp.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('parsePolicies splits comma-separated policies, keeps first duplicate directive, and skips whitespace/meta-ignored directives', async () => {
	const { parsePolicies } = await loadCsp();

	assert.deepEqual(parsePolicies(null, 'enforce', 'header'), []);
	assert.deepEqual(parsePolicies('', 'enforce', 'header'), []);

	const policies = parsePolicies(
		"  default-src 'self' ; ; SCRIPT-SRC https://a.test ; script-src https://ignored.test , img-src data: blob: ",
		'enforce',
		'header',
	);
	assert.equal(policies.length, 2);
	assert.equal(policies[0].disposition, 'enforce');
	assert.equal(policies[0].source, 'header');
	assert.deepEqual(policies[0].directives.get('default-src'), ["'self'"]);
	assert.deepEqual(policies[0].directives.get('script-src'), [
		'https://a.test',
	]);
	assert.deepEqual(policies[1].directives.get('img-src'), ['data:', 'blob:']);

	const metaPolicies = parsePolicies(
		"default-src 'self'; sandbox allow-scripts; frame-ancestors 'none'; report-uri /r",
		'enforce',
		'meta',
	);
	assert.equal(metaPolicies.length, 1);
	assert.equal(metaPolicies[0].directives.has('sandbox'), false);
	assert.equal(metaPolicies[0].directives.has('frame-ancestors'), false);
	assert.equal(metaPolicies[0].directives.has('report-uri'), false);
});

test('policyNonce returns 24-char base64url nonces and sandboxTokens lowercases tokens', async () => {
	const { policyNonce, sandboxTokens } = await loadCsp();

	const n1 = policyNonce();
	const n2 = policyNonce();
	assert.match(n1, /^[A-Za-z0-9_-]{24}$/);
	assert.match(n2, /^[A-Za-z0-9_-]{24}$/);
	assert.notEqual(n1, n2);

	assert.deepEqual([...sandboxTokens('')], []);
	assert.deepEqual(
		[...sandboxTokens('  ALLOW-SCRIPTS\tAllow-Forms  allow-same-origin ')],
		['allow-scripts', 'allow-forms', 'allow-same-origin'],
	);
});

test('policySandbox intersects enforced header policies and ignores meta and report-only policies', async () => {
	const { parsePolicies, policySandbox } = await loadCsp();

	const headerEnforce = parsePolicies(
		'sandbox allow-scripts ALLOW-FORMS, sandbox allow-scripts allow-popups',
		'enforce',
		'header',
	);
	assert.deepEqual(
		[...(policySandbox(headerEnforce) ?? [])],
		['allow-scripts'],
	);

	const emptySandbox = parsePolicies('sandbox', 'enforce', 'header');
	const emptyFlags = policySandbox(emptySandbox);
	assert.ok(emptyFlags instanceof Set);
	assert.equal(emptyFlags.size, 0);

	const metaOnly = parsePolicies('sandbox allow-scripts', 'enforce', 'meta');
	assert.equal(policySandbox(metaOnly), null);

	const reportOnly = parsePolicies('sandbox allow-scripts', 'report', 'header');
	assert.equal(policySandbox(reportOnly), null);
});

test('trustedTypesRequired distinguishes enforce, report, and none', async () => {
	const { parsePolicies, trustedTypesRequired } = await loadCsp();

	const none = parsePolicies("default-src 'self'", 'enforce', 'header');
	assert.equal(trustedTypesRequired(none), null);

	const report = parsePolicies(
		"require-trusted-types-for 'script'",
		'report',
		'header',
	);
	assert.equal(trustedTypesRequired(report), 'report');

	const enforce = parsePolicies(
		"require-trusted-types-for 'SCRIPT'",
		'enforce',
		'header',
	);
	assert.equal(trustedTypesRequired([...report, ...enforce]), 'enforce');
});
