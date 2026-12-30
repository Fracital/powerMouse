import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-content-policies-entry.mjs`;
const bundle = `${outDir}server-content-policies.mjs`;

writeFileSync(
	entry,
	`export { rememberPolicies, policiesGovern, knowsPoliciesOf, rememberWorkerPolicies, workerReportAllowed, integrityPolicyDestinations, integrityRefuses, responsePolicies } from ${JSON.stringify(`${root}src/server/contentPolicies.ts`)};
`,
);

await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundle,
	logLevel: 'silent',
});

const {
	rememberPolicies,
	policiesGovern,
	knowsPoliciesOf,
	rememberWorkerPolicies,
	workerReportAllowed,
	integrityPolicyDestinations,
	integrityRefuses,
	responsePolicies,
} = await import(pathToFileURL(bundle).href);

test('integrityPolicyDestinations and integrityRefuses enforce script integrity policy', () => {
	assert.deepEqual(integrityPolicyDestinations(null), []);
	assert.deepEqual(
		integrityPolicyDestinations('blocked-destinations=(image script style)'),
		['script'],
	);
	assert.deepEqual(
		integrityPolicyDestinations('blocked-destinations=(scriptlet)'),
		[],
	);

	const policies = responsePolicies(
		new Headers({
			'content-security-policy': "script-src 'self'",
			'content-security-policy-report-only': "img-src 'none'",
		}),
	);
	assert.equal(policies.length, 2);

	rememberPolicies(
		'https://host.example/stomp/1/html/a#frag',
		'doc-1',
		new URL('https://site.example/page'),
		policies,
		['script'],
	);
	assert.equal(knowsPoliciesOf('doc-1'), true);
	assert.equal(knowsPoliciesOf('unknown'), false);
	assert.equal(policiesGovern('doc-1', null, ['img-src']), true);
	assert.equal(policiesGovern('doc-1', null, ['object-src']), false);

	assert.equal(integrityRefuses('doc-1', null, 'script', 'cors', true), false);
	assert.equal(integrityRefuses('doc-1', null, 'script', 'cors', false), true);
	assert.equal(
		integrityRefuses('doc-1', null, 'script', 'no-cors', true),
		true,
	);
	assert.equal(
		integrityRefuses(
			undefined,
			'https://host.example/stomp/1/html/a',
			'image',
			'no-cors',
			false,
		),
		false,
	);
});

test('workerReportAllowed verifies CSP report shape, members, and matching report-uri', () => {
	const policies = responsePolicies(
		new Headers({
			'content-security-policy': "default-src 'self'; report-uri /csp-reports",
		}),
	);
	rememberWorkerPolicies(
		'w-1',
		new URL('https://site.example/worker.js'),
		policies,
	);

	const validReport = JSON.stringify({
		'csp-report': {
			'document-uri': 'https://site.example/worker.js',
			'violated-directive': 'script-src',
			'original-policy': "default-src 'self'; report-uri /csp-reports",
			'status-code': 200,
		},
	});
	assert.equal(
		workerReportAllowed(
			'w-1',
			new URL('https://site.example/csp-reports#frag'),
			validReport,
		),
		true,
	);
	// Wrong endpoint rejected
	assert.equal(
		workerReportAllowed(
			'w-1',
			new URL('https://evil.example/csp-reports'),
			validReport,
		),
		false,
	);
	// Unknown member rejected
	assert.equal(
		workerReportAllowed(
			'w-1',
			new URL('https://site.example/csp-reports'),
			JSON.stringify({
				'csp-report': {
					'original-policy': "default-src 'self'; report-uri /csp-reports",
					extra: 'nope',
				},
			}),
		),
		false,
	);
});
