import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadContentPolicies() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					rememberPolicies,
					rememberWorkerPolicies,
					knowsPoliciesOf,
					policiesGovern,
					workerReportAllowed,
					integrityRefuses,
					responsePolicies,
				} from './src/server/contentPolicies.ts';
			`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	return await import(url);
}

test('workerReportAllowed validates worker policy, JSON shape, members, and report-uri', async () => {
	const mod = await loadContentPolicies();
	const policyText = "connect-src 'self'; report-uri /csp-report";
	const policies = mod.responsePolicies(
		new Headers({ 'content-security-policy': policyText }),
	);
	const workerUrl = new URL('https://app.example/sw.js');
	const endpoint = new URL('https://app.example/csp-report#frag');

	assert.equal(mod.knowsPoliciesOf('w-1'), false);
	assert.equal(
		mod.workerReportAllowed(
			'w-1',
			endpoint,
			JSON.stringify({ 'csp-report': {} }),
		),
		false,
	);

	mod.rememberWorkerPolicies('w-1', workerUrl, policies);
	assert.equal(mod.knowsPoliciesOf('w-1'), true);

	const validBody = JSON.stringify({
		'csp-report': {
			'original-policy': policyText,
			'effective-directive': 'connect-src',
			'status-code': 200,
		},
	});
	assert.equal(mod.workerReportAllowed('w-1', endpoint, validBody), true);

	// Mismatched endpoint, wrong policy text, invalid JSON, extra key, array, unknown member, boolean value.
	assert.equal(
		mod.workerReportAllowed(
			'w-1',
			new URL('https://app.example/other'),
			validBody,
		),
		false,
	);
	assert.equal(
		mod.workerReportAllowed(
			'w-1',
			endpoint,
			JSON.stringify({
				'csp-report': { 'original-policy': "default-src 'none'" },
			}),
		),
		false,
	);
	assert.equal(mod.workerReportAllowed('w-1', endpoint, '{bad'), false);
	assert.equal(
		mod.workerReportAllowed(
			'w-1',
			endpoint,
			JSON.stringify({
				'csp-report': { 'original-policy': policyText },
				extra: 1,
			}),
		),
		false,
	);
	assert.equal(
		mod.workerReportAllowed(
			'w-1',
			endpoint,
			JSON.stringify({ 'csp-report': [] }),
		),
		false,
	);
	assert.equal(
		mod.workerReportAllowed(
			'w-1',
			endpoint,
			JSON.stringify({
				'csp-report': { 'original-policy': policyText, 'evil-key': 'x' },
			}),
		),
		false,
	);
	assert.equal(
		mod.workerReportAllowed(
			'w-1',
			endpoint,
			JSON.stringify({
				'csp-report': { 'original-policy': policyText, 'status-code': true },
			}),
		),
		false,
	);
});

test('policiesGovern, integrityRefuses, and responsePolicies handle enforce and report-only rules', async () => {
	const mod = await loadContentPolicies();

	assert.deepEqual(mod.responsePolicies(new Headers()), []);
	const combined = mod.responsePolicies(
		new Headers({
			'content-security-policy': "img-src 'self'",
			'content-security-policy-report-only': "script-src 'none'",
		}),
	);
	assert.equal(combined.length, 2);
	assert.equal(combined[0].disposition, 'enforce');
	assert.equal(combined[1].disposition, 'report');

	mod.rememberPolicies(
		'https://proxy.example/stomp/html/doc#hash',
		'doc-1',
		new URL('https://site.example/page'),
		combined,
		['script'],
	);
	assert.equal(mod.policiesGovern('doc-1', null, ['script-src']), true);
	assert.equal(mod.policiesGovern('doc-1', null, ['font-src']), false);
	assert.equal(mod.policiesGovern('missing', null, ['img-src']), false);

	assert.equal(
		mod.integrityRefuses('doc-1', null, 'script', 'cors', false),
		true,
	);
	assert.equal(
		mod.integrityRefuses('doc-1', null, 'script', 'no-cors', true),
		true,
	);
	assert.equal(
		mod.integrityRefuses('doc-1', null, 'script', 'cors', true),
		false,
	);
	assert.equal(
		mod.integrityRefuses('doc-1', null, 'script', 'same-origin', true),
		false,
	);
	assert.equal(
		mod.integrityRefuses('doc-1', null, 'style', 'no-cors', false),
		false,
	);
});
