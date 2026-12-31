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
		`stomp-content-policies-hop-test-${process.pid}-${Date.now()}`,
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

test('server contentPolicies: refusingPolicies and hopRefusal', async () => {
	const { mod, cleanup } = await loadContentPolicies();
	try {
		const pageUrl = new URL('https://app.example/page');
		const pagePolicies = mod.responsePolicies(
			new Headers({
				'content-security-policy': "connect-src 'self'",
			}),
		);
		mod.rememberPolicies(
			'https://proxy.test/stomp/d1/html/enc-page',
			'c-creator',
			pageUrl,
			pagePolicies,
		);
		mod.rememberWorkerPolicies(
			'c-mod-worker',
			new URL('https://app.example/mod.js'),
			[],
		);

		// Creator allows same-origin, refuses cross-origin
		const allowed = mod.refusingPolicies(
			'c-creator',
			null,
			'',
			new URL('https://app.example/api'),
		);
		assert.equal(allowed.policies.length, 0);
		assert.equal(allowed.worker, false);

		const refused = mod.refusingPolicies(
			'c-creator',
			null,
			'',
			new URL('https://evil.example/api'),
		);
		assert.equal(refused.policies.length, 1);

		// Module worker static import (worker + cors) uses ownerOf creator's policies
		const workerOwn = mod.refusingPolicies(
			'c-mod-worker',
			null,
			'',
			new URL('https://evil.example/api'),
		);
		assert.equal(workerOwn.policies.length, 0);
		assert.equal(workerOwn.worker, true);

		const workerImport = mod.refusingPolicies(
			'c-mod-worker',
			null,
			'worker',
			new URL('https://evil.example/sub.js'),
			false,
			'cors',
			undefined,
			() => 'c-creator',
		);
		assert.equal(workerImport.worker, true);
		assert.equal(workerImport.policies.length, 0);

		// Unknown destination returns empty
		assert.deepEqual(
			mod.refusingPolicies(
				'c-creator',
				null,
				'document',
				new URL('https://evil.example/'),
			),
			{ policies: [], worker: false },
		);

		// hopRefusal: form-action enforced refuses; frame-src enforced refuses; report-only returns null
		const formChain = {
			policies: [
				{
					policy: [
						'form-action',
						["'self'"],
						'enforce',
						'https://app.example/page',
					],
					client: undefined,
					parent: undefined,
				},
			],
		};
		assert.equal(
			mod.hopRefusal(
				formChain,
				new URL('https://app.example/submit'),
				false,
				'https://app.example/start',
				false,
			),
			null,
		);
		const formBlocked = mod.hopRefusal(
			formChain,
			new URL('https://evil.example/submit'),
			false,
			'https://app.example/start',
			false,
		);
		assert.equal(typeof formBlocked, 'string');

		const frameChain = {
			policies: [
				{
					policy: [
						'frame-src',
						["'self'"],
						'enforce',
						'https://app.example/page',
					],
					client: undefined,
					parent: undefined,
				},
			],
		};
		const frameBlocked = mod.hopRefusal(
			frameChain,
			new URL('https://evil.example/embed'),
			true,
			'https://app.example/start',
			false,
		);
		assert.equal(typeof frameBlocked, 'string');

		const reportOnlyChain = {
			policies: [
				{
					policy: [
						'frame-src',
						["'self'"],
						'report',
						'https://app.example/page',
					],
					client: undefined,
					parent: undefined,
				},
			],
		};
		assert.equal(
			mod.hopRefusal(
				reportOnlyChain,
				new URL('https://evil.example/embed'),
				true,
				'https://app.example/start',
				false,
			),
			null,
		);
	} finally {
		cleanup();
	}
});
