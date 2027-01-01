import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCoop() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					openerPolicy,
					trustworthy,
					switchesGroup,
					realPolicy,
				} from './src/coop.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('trustworthy and openerPolicy enforce COOP token parsing and trustworthy origins', async () => {
	const { openerPolicy, trustworthy } = await loadCoop();

	assert.equal(trustworthy('https://example.com'), true);
	assert.equal(trustworthy('http://localhost:8080'), true);
	assert.equal(trustworthy('http://sub.localhost'), true);
	assert.equal(trustworthy('http://127.0.0.1:3000'), true);
	assert.equal(trustworthy('http://[::1]:9000'), true);
	assert.equal(trustworthy('http://example.com'), false);
	assert.equal(trustworthy('ftp://example.com'), false);
	assert.equal(trustworthy('not-a-url'), false);

	assert.equal(openerPolicy(null, 'https://a.example'), '');
	assert.equal(openerPolicy('unsafe-none', 'https://a.example'), '');
	assert.equal(
		openerPolicy('same-origin; report-to="default"', 'https://a.example'),
		'same-origin',
	);
	assert.equal(
		openerPolicy('same-origin-allow-popups', 'https://a.example'),
		'same-origin-allow-popups',
	);
	assert.equal(
		openerPolicy('noopener-allow-popups', 'http://localhost'),
		'noopener-allow-popups',
	);
	assert.equal(
		openerPolicy('same-origin, same-origin', 'https://a.example'),
		'',
	);
	assert.equal(openerPolicy('bogus', 'https://a.example'), '');
	// Ignored on untrustworthy origin
	assert.equal(openerPolicy('same-origin', 'http://example.com'), '');
});

test('switchesGroup and realPolicy follow browsing-context-group transition rules', async () => {
	const { switchesGroup, realPolicy } = await loadCoop();

	assert.equal(
		switchesGroup(
			[false, '', 'https://a.example', ''],
			'',
			'https://b.example',
		),
		false,
	);
	assert.equal(
		switchesGroup(
			[false, 'same-origin', 'https://a.example', ''],
			'same-origin',
			'https://a.example',
		),
		false,
	);
	assert.equal(
		switchesGroup(
			[false, 'same-origin', 'https://a.example', ''],
			'same-origin',
			'https://b.example',
		),
		true,
	);
	assert.equal(
		switchesGroup(
			[true, 'same-origin-allow-popups', 'https://a.example', ''],
			'',
			'https://b.example',
		),
		false,
	);
	assert.equal(
		switchesGroup(
			[false, 'same-origin-allow-popups', 'https://a.example', ''],
			'',
			'https://b.example',
		),
		true,
	);
	assert.equal(
		switchesGroup(
			[true, 'noopener-allow-popups', 'https://a.example', ''],
			'',
			'https://b.example',
		),
		false,
	);
	assert.equal(
		switchesGroup(
			[false, 'noopener-allow-popups', 'https://a.example', ''],
			'noopener-allow-popups',
			'https://a.example',
		),
		true,
	);

	assert.equal(realPolicy('', false), '');
	assert.equal(realPolicy('', true), 'same-origin');
	assert.equal(realPolicy('same-origin', false), 'same-origin');
	assert.equal(realPolicy('same-origin', true), '');
});
