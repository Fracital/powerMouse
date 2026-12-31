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
		`stomp-content-policies-rem-test-${process.pid}-${Date.now()}`,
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

test('server contentPolicies: rememberPolicies, rememberWorkerPolicies, policiesGovern, and integrityRefuses', async () => {
	const { mod, cleanup } = await loadContentPolicies();
	try {
		assert.equal(mod.knowsPoliciesOf('c-doc'), false);
		const url = new URL('https://app.example/page');
		const routed = 'https://proxy.test/stomp/d1/html/enc-page';
		const policies = mod.responsePolicies(
			new Headers({
				'content-security-policy': "script-src 'self'",
			}),
		);

		mod.rememberPolicies(routed, 'c-doc', url, policies, ['script']);
		assert.equal(mod.knowsPoliciesOf('c-doc'), true);

		// policiesGovern matches by clientId and by referrer (ignoring hash)
		assert.equal(mod.policiesGovern('c-doc', null, ['script-src']), true);
		assert.equal(mod.policiesGovern('c-doc', null, ['img-src']), false);
		assert.equal(
			mod.policiesGovern(undefined, `${routed}#section`, ['script-src']),
			true,
		);

		// integrityRefuses blocks script without integrity or non-CORS/non-same-origin mode
		assert.equal(
			mod.integrityRefuses('c-doc', null, 'script', 'cors', false),
			true,
		);
		assert.equal(
			mod.integrityRefuses('c-doc', null, 'script', 'no-cors', true),
			true,
		);
		assert.equal(
			mod.integrityRefuses('c-doc', null, 'script', 'cors', true),
			false,
		);
		assert.equal(
			mod.integrityRefuses('c-doc', null, 'script', 'same-origin', true),
			false,
		);
		assert.equal(
			mod.integrityRefuses('c-doc', null, 'style', 'no-cors', false),
			false,
		);

		// rememberWorkerPolicies overrides creator inheritance for the worker client
		mod.rememberWorkerPolicies(
			'c-worker',
			new URL('https://app.example/w.js'),
			[],
		);
		assert.equal(mod.knowsPoliciesOf('c-worker'), true);
		assert.equal(
			mod.policiesGovern('c-worker', null, ['script-src'], () => 'c-doc'),
			false,
		);

		// Unknown worker inherits from creatorOf
		assert.equal(
			mod.policiesGovern('c-blob-worker', null, ['script-src'], () => 'c-doc'),
			true,
		);
	} finally {
		cleanup();
	}
});
