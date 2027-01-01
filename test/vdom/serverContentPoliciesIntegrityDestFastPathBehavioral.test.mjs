import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/server/contentPolicies.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('integrityPolicyDestinations handles null, empty, prefix, and token boundaries', async () => {
	const { integrityPolicyDestinations } = await loadModule();

	assert.deepEqual(integrityPolicyDestinations(null), []);
	assert.deepEqual(integrityPolicyDestinations(''), []);
	assert.deepEqual(integrityPolicyDestinations('blocked-destinations=()'), []);
	assert.deepEqual(
		integrityPolicyDestinations('blocked-destinations=(   \t  )'),
		[],
	);
	assert.deepEqual(
		integrityPolicyDestinations('blocked-destinations=(script'),
		[],
	);
	assert.deepEqual(
		integrityPolicyDestinations('blocked-destinations=script'),
		[],
	);

	assert.deepEqual(
		integrityPolicyDestinations('blocked-destinations=(script)'),
		['script'],
	);
	assert.deepEqual(
		integrityPolicyDestinations(
			'endpoints=(csp), \t blocked-destinations=(  style  script  image  ), mode=enforce',
		),
		['script'],
	);
	assert.deepEqual(
		integrityPolicyDestinations('blocked-destinations=(script script)'),
		['script', 'script'],
	);
	assert.deepEqual(
		integrityPolicyDestinations(
			'blocked-destinations=(noscript scriptx myscript)',
		),
		[],
	);
	assert.deepEqual(
		integrityPolicyDestinations(
			'xblocked-destinations=(style), blocked-destinations=(script)',
		),
		['script'],
	);
	assert.deepEqual(
		integrityPolicyDestinations(
			'blocked-destinations=(style\u00a0script\nimage)',
		),
		['script'],
	);
});
