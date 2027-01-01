import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return await import(url);
}

test('topLevelIsolation handles COOP+COEP, DIP-only, Permissions-Policy, and engine differences', async () => {
	const { topLevelIsolation, CHROMIUM } = await loadModule('src/isolation.ts');
	const origin = 'https://example.com';

	const base = {
		coop: null,
		coep: null,
		dip: null,
		permissionsPolicy: null,
		featurePolicy: null,
	};

	// Default (no headers): not isolated.
	assert.deepEqual(topLevelIsolation(base, origin, CHROMIUM), {
		group: false,
		coep: 'unsafe-none',
		policy: true,
		isolated: false,
	});

	// COOP same-origin + COEP require-corp isolates the document.
	assert.deepEqual(
		topLevelIsolation(
			{ ...base, coop: 'same-origin', coep: 'require-corp' },
			origin,
			CHROMIUM,
		),
		{
			group: true,
			coep: 'require-corp',
			policy: true,
			isolated: true,
		},
	);

	// COEP credentialless depends on engine.credentialless.
	const credHeaders = { ...base, coop: 'same-origin', coep: 'credentialless' };
	assert.equal(topLevelIsolation(credHeaders, origin, CHROMIUM).isolated, true);
	assert.deepEqual(
		topLevelIsolation(credHeaders, origin, {
			...CHROMIUM,
			credentialless: false,
		}),
		{
			group: false,
			coep: 'unsafe-none',
			policy: true,
			isolated: false,
		},
	);

	// Permissions-Policy cross-origin-isolated=() blocks isolation on Chromium,
	// but not on engines without permission enforcement.
	const blockedHeaders = {
		...base,
		coop: 'same-origin',
		coep: 'require-corp',
		permissionsPolicy: 'cross-origin-isolated=()',
	};
	assert.deepEqual(topLevelIsolation(blockedHeaders, origin, CHROMIUM), {
		group: true,
		coep: 'require-corp',
		policy: false,
		isolated: false,
	});
	assert.equal(
		topLevelIsolation(blockedHeaders, origin, {
			...CHROMIUM,
			permission: false,
		}).isolated,
		true,
	);

	// Document-Isolation-Policy isolates by itself on DIP-capable engines only.
	const dipHeaders = { ...base, dip: 'isolate-and-credentialless' };
	assert.equal(topLevelIsolation(dipHeaders, origin, CHROMIUM).isolated, true);
	assert.equal(
		topLevelIsolation(dipHeaders, origin, { ...CHROMIUM, dip: false }).isolated,
		false,
	);
});
