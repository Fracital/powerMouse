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

test('coop openerPolicy, switchesGroup, and realPolicy match HTML COOP rules', async () => {
	const { openerPolicy, switchesGroup, realPolicy } =
		await loadModule('src/coop.ts');

	assert.equal(openerPolicy(null, 'https://example.com'), '');
	assert.equal(
		openerPolicy('same-origin; report-to="default"', 'https://example.com'),
		'same-origin',
	);
	assert.equal(
		openerPolicy('same-origin-allow-popups', 'http://sub.localhost'),
		'same-origin-allow-popups',
	);
	assert.equal(
		openerPolicy('noopener-allow-popups', 'http://127.0.0.1:8080'),
		'noopener-allow-popups',
	);
	assert.equal(openerPolicy('same-origin', 'http://example.com'), '');
	assert.equal(openerPolicy('unknown', 'https://example.com'), '');

	assert.equal(
		switchesGroup([false, '', 'https://a.test', ''], '', 'https://b.test'),
		false,
	);
	assert.equal(
		switchesGroup(
			[false, 'same-origin', 'https://a.test', 'same-origin'],
			'same-origin',
			'https://a.test',
		),
		false,
	);
	assert.equal(
		switchesGroup(
			[false, 'same-origin', 'https://a.test', 'same-origin'],
			'same-origin',
			'https://b.test',
		),
		true,
	);
	assert.equal(
		switchesGroup(
			[true, 'same-origin-allow-popups', 'https://a.test', ''],
			'',
			'https://b.test',
		),
		false,
	);
	assert.equal(
		switchesGroup(
			[false, 'same-origin', 'https://a.test', 'same-origin'],
			'noopener-allow-popups',
			'https://a.test',
		),
		true,
	);

	assert.equal(realPolicy('', false), '');
	assert.equal(realPolicy('same-origin', false), 'same-origin');
	assert.equal(realPolicy('', true), 'same-origin');
	assert.equal(realPolicy('same-origin', true), '');
});

test('isolation embedderPolicy handles parameters, invalid syntax, and engine credentialless', async () => {
	const { embedderPolicy, CHROMIUM } = await loadModule('src/isolation.ts');

	assert.equal(embedderPolicy('require-corp'), 'require-corp');
	assert.equal(
		embedderPolicy('require-corp; report-to="default"'),
		'require-corp',
	);
	assert.equal(embedderPolicy('credentialless', CHROMIUM), 'credentialless');
	assert.equal(
		embedderPolicy('credentialless', { ...CHROMIUM, credentialless: false }),
		'unsafe-none',
	);

	assert.equal(embedderPolicy(null), 'unsafe-none');
	assert.equal(embedderPolicy('Require-Corp'), 'unsafe-none');
	assert.equal(embedderPolicy('"require-corp"'), 'unsafe-none');
	assert.equal(embedderPolicy('require-corp, require-corp'), 'unsafe-none');
});
