import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadIsolation() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/isolation.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('embedderPolicy handles null, valid tokens, report-to params, bogus, and comma-joined values', async () => {
	const { embedderPolicy, CHROMIUM } = await loadIsolation();
	const noCredentialless = { ...CHROMIUM, credentialless: false };

	assert.equal(embedderPolicy(null), 'unsafe-none');
	assert.equal(embedderPolicy('require-corp'), 'require-corp');
	assert.equal(embedderPolicy('credentialless'), 'credentialless');
	assert.equal(
		embedderPolicy('credentialless', noCredentialless),
		'unsafe-none',
	);
	assert.equal(
		embedderPolicy('require-corp', noCredentialless),
		'require-corp',
	);
	assert.equal(
		embedderPolicy('require-corp; report-to="coep"'),
		'require-corp',
	);
	assert.equal(
		embedderPolicy('credentialless; report-to="coep"'),
		'credentialless',
	);
	assert.equal(embedderPolicy('unsafe-none'), 'unsafe-none');
	assert.equal(embedderPolicy('bogus'), 'unsafe-none');
	assert.equal(embedderPolicy('Require-Corp'), 'unsafe-none');
	assert.equal(embedderPolicy('"require-corp"'), 'unsafe-none');
	assert.equal(embedderPolicy('require-corp, require-corp'), 'unsafe-none');
	assert.equal(embedderPolicy('credentialless, unsafe-none'), 'unsafe-none');
});

test('openerSameOrigin handles null, same-origin, allow-popups, report-to params, bogus, and comma-joined values', async () => {
	const { openerSameOrigin } = await loadIsolation();

	assert.equal(openerSameOrigin(null), false);
	assert.equal(openerSameOrigin('same-origin'), true);
	assert.equal(openerSameOrigin('same-origin; report-to="coop"'), true);
	assert.equal(openerSameOrigin('same-origin-allow-popups'), false);
	assert.equal(openerSameOrigin('unsafe-none'), false);
	assert.equal(openerSameOrigin('Same-Origin'), false);
	assert.equal(openerSameOrigin('"same-origin"'), false);
	assert.equal(openerSameOrigin('same-origin, same-origin'), false);
	assert.equal(openerSameOrigin('same-origin, unsafe-none'), false);
});

test('documentIsolates and policyAllowsSelf enforce dip and allowlist rules', async () => {
	const { documentIsolates, policyAllowsSelf, CHROMIUM } =
		await loadIsolation();
	const noDip = { ...CHROMIUM, dip: false };

	assert.equal(documentIsolates('isolate-and-require-corp'), true);
	assert.equal(documentIsolates('isolate-and-credentialless'), true);
	assert.equal(documentIsolates('isolate-and-require-corp', noDip), false);
	assert.equal(documentIsolates('unsafe-none'), false);

	assert.equal(policyAllowsSelf(null, null, 'https://a.example'), true);
	assert.equal(
		policyAllowsSelf('cross-origin-isolated=()', null, 'https://a.example'),
		false,
	);
	assert.equal(
		policyAllowsSelf('cross-origin-isolated=(self)', null, 'https://a.example'),
		true,
	);
	assert.equal(
		policyAllowsSelf(
			'cross-origin-isolated=("https://b.example")',
			null,
			'https://a.example',
		),
		false,
	);
	assert.equal(
		policyAllowsSelf(
			'cross-origin-isolated=("https://a.example")',
			null,
			'https://a.example',
		),
		true,
	);
	assert.equal(
		policyAllowsSelf(null, "cross-origin-isolated 'self'", 'https://a.example'),
		true,
	);
	assert.equal(
		policyAllowsSelf(
			null,
			'cross-origin-isolated https://b.example',
			'https://a.example',
		),
		false,
	);
});
