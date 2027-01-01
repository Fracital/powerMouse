import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);

async function loadModule(entryPoint) {
	const res = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', res.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

const publicSuffix = (host) => {
	const parts = host.split('.');
	if (parts.length >= 2 && parts.slice(-2).join('.') === 'co.uk') {
		return 'co.uk';
	}
	return parts[parts.length - 1] || null;
};

test('partitionOf, siteOf, and partitionSite handle same-site, cross-site, and cross-ancestor contexts', async () => {
	const { partitionOf, siteOf, registrableDomain, partitionSite } =
		await loadModule('src/partition.ts');

	assert.equal(
		registrableDomain('sub.example.com', publicSuffix),
		'example.com',
	);
	assert.equal(registrableDomain('a.b.co.uk', publicSuffix), 'b.co.uk');
	assert.equal(
		siteOf('https://sub.example.com/page', publicSuffix),
		'https://example.com',
	);

	// Same-site top-level and subframe share the unpartitioned key ('').
	assert.equal(
		partitionOf('https://example.com', 'https://sub.example.com', publicSuffix),
		'',
	);
	// Cross-site subframe gets '^' + top-level site as partition key.
	assert.equal(
		partitionOf('https://embed.other', 'https://top.example', publicSuffix),
		'^https://top.example',
	);
	// Cross-site ancestor in an ABA chain forces partitioning even when frame matches top.
	assert.equal(
		partitionOf(
			'https://top.example',
			'https://top.example',
			publicSuffix,
			true,
		),
		'^https://top.example',
	);
	assert.equal(partitionSite('^https://top.example'), 'https://top.example');
	assert.equal(partitionSite(''), null);
});

test('coop openerPolicy, trustworthy, switchesGroup, and realPolicy enforce COOP rules', async () => {
	const { openerPolicy, trustworthy, switchesGroup, realPolicy } =
		await loadModule('src/coop.ts');

	assert.equal(trustworthy('https://example.com'), true);
	assert.equal(trustworthy('http://example.com'), false);
	assert.equal(trustworthy('http://localhost:8080'), true);
	assert.equal(trustworthy('http://127.0.0.1:3000'), true);
	assert.equal(trustworthy('http://[::1]:8080'), true);

	// Untrustworthy HTTP ignores COOP headers (returns '' for unsafe-none).
	assert.equal(openerPolicy('same-origin', 'http://example.com'), '');
	// Trustworthy origins accept valid COOP tokens and strip parameters/unknowns.
	assert.equal(
		openerPolicy('same-origin; report-to="default"', 'https://example.com'),
		'same-origin',
	);
	assert.equal(
		openerPolicy('same-origin-allow-popups', 'http://localhost:8080'),
		'same-origin-allow-popups',
	);
	assert.equal(openerPolicy('not-a-valid-policy', 'https://example.com'), '');
	assert.equal(openerPolicy(null, 'https://example.com'), '');

	// Switching browsing context groups on COOP mismatch or cross-origin navigation.
	assert.equal(
		switchesGroup([true, '', 'https://a.example'], '', 'https://b.example'),
		false,
	);
	assert.equal(
		switchesGroup(
			[true, '', 'https://a.example'],
			'same-origin',
			'https://a.example',
		),
		true,
	);
	assert.equal(
		switchesGroup(
			[false, 'same-origin', 'https://a.example'],
			'same-origin',
			'https://a.example',
		),
		false,
	);
	assert.equal(
		switchesGroup(
			[false, 'same-origin', 'https://a.example'],
			'same-origin',
			'https://b.example',
		),
		true,
	);
	assert.equal(
		switchesGroup(
			[true, 'same-origin-allow-popups', 'https://a.example'],
			'',
			'https://b.example',
		),
		false,
	);

	// realPolicy flips between 'same-origin' and '' when switching groups.
	assert.equal(realPolicy('same-origin', true), '');
	assert.equal(realPolicy('', true), 'same-origin');
	assert.equal(realPolicy('same-origin', false), 'same-origin');
	assert.equal(realPolicy('', false), '');
});
