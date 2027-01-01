import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/server/contentPolicies.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { metaPolicies } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#content-policies-w773`
);

test('metaPolicies parses head CSP meta tags, ignores body meta tags, and decodes entities', () => {
	assert.deepEqual(
		metaPolicies('<html><head><title>x</title></head></html>'),
		[],
	);

	const policies = metaPolicies(
		`<html><head>` +
			`<meta http-equiv="Content-Security-Policy" content="default-src &#39;self&#39;; img-src https://a.example data:">` +
			`<meta http-equiv='content-security-policy' content="connect-src 'none'">` +
			`</head><body>` +
			`<meta http-equiv="Content-Security-Policy" content="script-src 'none'">` +
			`</body></html>`,
	);

	assert.equal(policies.length, 2);
	assert.equal(policies[0].source, 'meta');
	assert.equal(policies[0].disposition, 'enforce');
	assert.deepEqual(policies[0].directives.get('default-src'), ["'self'"]);
	assert.deepEqual(policies[0].directives.get('img-src'), [
		'https://a.example',
		'data:',
	]);
	assert.deepEqual(policies[1].directives.get('connect-src'), ["'none'"]);
});

test('metaPolicies keeps first duplicate directive and strips meta-disallowed directives', () => {
	const [policy] = metaPolicies(
		`<head><meta http-equiv="Content-Security-Policy" content="` +
			`frame-ancestors 'none'; report-uri /csp; sandbox allow-scripts; ` +
			`default-src 'self'; default-src https://ignored.example"></head>`,
	);

	assert.equal(policy.directives.has('frame-ancestors'), false);
	assert.equal(policy.directives.has('report-uri'), false);
	assert.equal(policy.directives.has('sandbox'), false);
	assert.deepEqual(policy.directives.get('default-src'), ["'self'"]);
});
