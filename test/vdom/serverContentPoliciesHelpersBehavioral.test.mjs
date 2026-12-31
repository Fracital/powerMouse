import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadContentPolicies() {
	const outDir = join(
		tmpdir(),
		`stomp-content-policies-helpers-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'contentPolicies.mjs');
	await esbuild.build({
		entryPoints: ['src/server/contentPolicies.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('server contentPolicies: integrityPolicyDestinations, responsePolicies, workerPolicies, and directiveOf', async () => {
	const { mod, cleanup } = await loadContentPolicies();
	try {
		assert.deepEqual(mod.integrityPolicyDestinations(null), []);
		assert.deepEqual(mod.integrityPolicyDestinations('max-age=60'), []);
		assert.deepEqual(
			mod.integrityPolicyDestinations('blocked-destinations=()'),
			[],
		);
		assert.deepEqual(
			mod.integrityPolicyDestinations('blocked-destinations=(myscript)'),
			[],
		);
		assert.deepEqual(
			mod.integrityPolicyDestinations('blocked-destinations=(style script)'),
			['script'],
		);

		assert.deepEqual(mod.responsePolicies(new Headers()), []);
		const combined = mod.responsePolicies(
			new Headers({
				'content-security-policy': "default-src 'self'",
				'content-security-policy-report-only': "script-src 'none'",
			}),
		);
		assert.equal(combined.length, 2);
		assert.equal(combined[0].disposition, 'enforce');
		assert.equal(combined[1].disposition, 'report');

		// workerPolicies filters to policies governing worker requests
		const workerUrl = new URL('https://app.example/sw.js');
		assert.equal(mod.workerPolicies(new Headers(), workerUrl), null);
		assert.equal(
			mod.workerPolicies(
				new Headers({ 'content-security-policy': "img-src 'self'" }),
				workerUrl,
			),
			null,
		);
		const wp = mod.workerPolicies(
			new Headers({
				'content-security-policy': "connect-src 'self'",
				'content-security-policy-report-only': "default-src 'none'",
			}),
			workerUrl,
		);
		assert.equal(wp?.policies.length, 2);
		assert.equal(wp?.policies[0][1], 'enforce');
		assert.equal(wp?.policies[0][2], workerUrl.href);
		assert.equal(wp?.policies[1][1], 'report');

		// directiveOf mapping
		assert.equal(mod.directiveOf(''), 'connect-src');
		assert.equal(mod.directiveOf('empty'), 'connect-src');
		assert.equal(mod.directiveOf('json'), 'connect-src');
		assert.equal(mod.directiveOf('webidentity'), 'connect-src');
		assert.equal(mod.directiveOf('audio'), 'media-src');
		assert.equal(mod.directiveOf('video'), 'media-src');
		assert.equal(mod.directiveOf('track'), 'media-src');
	} finally {
		cleanup();
	}
});
