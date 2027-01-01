import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadPolicies() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					integrityPolicyDestinations,
					workerPolicies,
					directiveOf,
					embeddingVerdict,
					refusesAncestors,
				} from './src/server/contentPolicies.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const cp = await loadPolicies();

describe('src/server/contentPolicies.ts integrity, embedding, and ancestor checks', () => {
	test('integrityPolicyDestinations matches whole script tokens and workerPolicies filters headers', () => {
		assert.deepEqual(cp.integrityPolicyDestinations(null), []);
		assert.deepEqual(
			cp.integrityPolicyDestinations('blocked-destinations=()'),
			[],
		);
		assert.deepEqual(
			cp.integrityPolicyDestinations('blocked-destinations=(scripts noscript)'),
			[],
		);
		assert.deepEqual(
			cp.integrityPolicyDestinations(
				'blocked-destinations=(script\tfoo script)',
			),
			['script', 'script'],
		);

		assert.equal(cp.directiveOf('json'), 'connect-src');
		assert.equal(cp.directiveOf('webidentity'), 'connect-src');
		assert.equal(cp.directiveOf('track'), 'media-src');

		const url = new URL('https://app.test/worker.js');
		assert.equal(
			cp.workerPolicies(
				new Headers({ 'content-security-policy': 'img-src data:' }),
				url,
			),
			null,
		);
		const wp = cp.workerPolicies(
			new Headers({
				'content-security-policy': "connect-src 'self'",
				'content-security-policy-report-only': "worker-src 'none', img-src *",
			}),
			url,
		);
		assert.deepEqual(wp, {
			policies: [
				["connect-src 'self'", 'enforce', url.href],
				["worker-src 'none'", 'report', url.href],
			],
		});
	});

	test('embeddingVerdict handles Allow-CSP-From, none subsumption, and subset/superset rules', () => {
		assert.equal(
			cp.embeddingVerdict(
				new Headers({ 'allow-csp-from': '*' }),
				"default-src 'none'",
				'https://parent.test',
			),
			'apply',
		);
		assert.equal(
			cp.embeddingVerdict(
				new Headers({ 'allow-csp-from': 'https://parent.test' }),
				"default-src 'none'",
				'https://parent.test',
			),
			'apply',
		);
		assert.equal(
			cp.embeddingVerdict(
				new Headers({
					'allow-csp-from': 'https://other.test',
					'content-security-policy': "default-src 'none'",
				}),
				"img-src 'self'",
				'https://parent.test',
			),
			'accept',
		);
		assert.equal(
			cp.embeddingVerdict(
				new Headers({
					'content-security-policy': "img-src 'self' https://cdn.test",
				}),
				"img-src 'self'",
				'https://parent.test',
			),
			'refuse',
		);
		assert.equal(
			cp.embeddingVerdict(new Headers(), '', 'https://parent.test'),
			'accept',
		);
	});

	test('refusesAncestors prefers frame-ancestors over X-Frame-Options and handles XFO lists', () => {
		const url = new URL('https://frame.test/page');
		assert.equal(
			cp.refusesAncestors(
				new Headers({
					'content-security-policy': 'frame-ancestors https://parent.test',
					'x-frame-options': 'DENY',
				}),
				url,
				['https://parent.test'],
			),
			false,
		);
		assert.equal(
			cp.refusesAncestors(new Headers({ 'x-frame-options': 'DENY' }), url, [
				'https://frame.test',
			]),
			true,
		);
		assert.equal(
			cp.refusesAncestors(
				new Headers({ 'x-frame-options': 'SAMEORIGIN' }),
				url,
				['https://frame.test'],
			),
			false,
		);
		assert.equal(
			cp.refusesAncestors(
				new Headers({ 'x-frame-options': 'ALLOWALL, SAMEORIGIN' }),
				url,
				['https://frame.test'],
			),
			true,
		);
		assert.equal(
			cp.refusesAncestors(new Headers({ 'x-frame-options': 'foo, bar' }), url, [
				'https://other.test',
			]),
			false,
		);
		assert.equal(
			cp.refusesAncestors(
				new Headers({ 'x-frame-options': 'SAMEORIGIN, sameorigin' }),
				url,
				['https://other.test'],
			),
			true,
		);
	});
});
