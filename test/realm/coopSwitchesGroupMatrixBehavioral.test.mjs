import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCoop() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/coop.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('switchesGroup enforces the COOP browsing-context-group matrix', async () => {
	const { switchesGroup, openerPolicy, realPolicy } = await loadCoop();

	const A = 'https://a.example';
	const B = 'https://b.example';

	// Both unsafe-none never switch
	assert.equal(switchesGroup([false, '', A, ''], '', B), false);

	// same-origin keeps group only on same origin + same policy
	assert.equal(
		switchesGroup([false, 'same-origin', A, ''], 'same-origin', A),
		false,
	);
	assert.equal(
		switchesGroup([false, 'same-origin', A, ''], 'same-origin', B),
		true,
	);
	assert.equal(switchesGroup([false, 'same-origin', A, ''], '', A), true);

	// Initial popup from allow-popups keeps unsafe-none cross-origin; non-initial switches
	assert.equal(
		switchesGroup([true, 'same-origin-allow-popups', A, ''], '', B),
		false,
	);
	assert.equal(
		switchesGroup([false, 'same-origin-allow-popups', A, ''], '', B),
		true,
	);
	assert.equal(
		switchesGroup([true, 'noopener-allow-popups', A, ''], '', B),
		false,
	);
	assert.equal(
		switchesGroup([false, 'noopener-allow-popups', A, ''], '', B),
		true,
	);

	// Navigating to noopener-allow-popups always switches
	assert.equal(
		switchesGroup(
			[false, 'noopener-allow-popups', A, ''],
			'noopener-allow-popups',
			A,
		),
		true,
	);

	// openerPolicy drops params and ignores non-trustworthy origins
	assert.equal(openerPolicy('same-origin; report-to="x"', A), 'same-origin');
	assert.equal(openerPolicy('same-origin', 'http://a.example'), '');
	assert.equal(
		openerPolicy('same-origin', 'http://127.0.0.1:8080'),
		'same-origin',
	);
	assert.equal(openerPolicy('same-origin', 'http://[::1]:3000'), 'same-origin');
	assert.equal(openerPolicy('bogus', A), '');

	// realPolicy toggles between '' and 'same-origin' on switch
	assert.equal(realPolicy('', false), '');
	assert.equal(realPolicy('', true), 'same-origin');
	assert.equal(realPolicy('same-origin', false), 'same-origin');
	assert.equal(realPolicy('same-origin', true), '');
});
