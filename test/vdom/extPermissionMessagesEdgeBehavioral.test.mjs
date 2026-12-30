import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadPermMessages() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { permissionMessages } from './src/extensions/permissionMessages.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

const registry = (host) => {
	if (host.endsWith('.co.uk') || host === 'co.uk') return 'co.uk';
	const parts = host.split('.');
	return parts[parts.length - 1] ?? '';
};

test('permissionMessages handles MV2 vs MV3 host permissions, public-suffix wildcards, and overrides', async () => {
	const { permissionMessages } = await loadPermMessages();

	// MV3 drops URL patterns from permissions, MV2 keeps them.
	const mv3Dropped = permissionMessages(
		{ manifest_version: 3, permissions: ['https://example.com/*'] },
		registry,
	);
	assert.deepEqual(mv3Dropped, []);

	const mv2Kept = permissionMessages(
		{ manifest_version: 2, permissions: ['https://example.com/*'] },
		registry,
	);
	assert.deepEqual(mv2Kept, [
		{ message: 'Read and change your data on example.com', details: [] },
	]);

	// Wildcard directly over a public suffix (*.co.uk) escalates to all websites.
	const wildcardSuffix = permissionMessages(
		{
			manifest_version: 3,
			host_permissions: ['*://*.co.uk/*'],
			permissions: ['tabs'],
		},
		registry,
	);
	assert.deepEqual(wildcardSuffix, [
		{ message: 'Read and change all your data on all websites', details: [] },
	]);

	// chrome_url_overrides and chrome_settings_overrides.
	const overrides = permissionMessages(
		{
			manifest_version: 3,
			chrome_url_overrides: { newtab: 'newtab.html' },
			chrome_settings_overrides: {
				homepage: 'https://home.example/start',
				search_provider: {
					search_url: 'https://search.example/?q={searchTerms}',
				},
				startup_pages: ['https://boot.example/'],
			},
		},
		registry,
	);
	assert.deepEqual(
		overrides.map((m) => m.message),
		[
			'Replace the page you see when opening a new tab',
			'Change your home page to: home.example',
			'Change your search settings to: search.example',
			'Change your start page to: boot.example',
		],
	);
});

test('permissionMessages formats 1, 2, 3, and 4+ hosts and merges registries by com > net > org', async () => {
	const { permissionMessages } = await loadPermMessages();

	const merged = permissionMessages(
		{
			manifest_version: 3,
			host_permissions: [
				'https://foo.org/*',
				'https://foo.net/*',
				'https://foo.com/*',
			],
		},
		registry,
	);
	assert.deepEqual(merged, [
		{ message: 'Read and change your data on foo.com', details: [] },
	]);

	const two = permissionMessages(
		{
			manifest_version: 3,
			host_permissions: ['https://a.com/*', 'https://*.b.com/*'],
		},
		registry,
	);
	assert.equal(
		two[0].message,
		'Read and change your data on all b.com sites and a.com',
	);

	const three = permissionMessages(
		{
			manifest_version: 3,
			host_permissions: [
				'https://a.com/*',
				'https://b.com/*',
				'https://c.com/*',
			],
		},
		registry,
	);
	assert.equal(
		three[0].message,
		'Read and change your data on a.com, b.com, and c.com',
	);

	const four = permissionMessages(
		{
			manifest_version: 3,
			host_permissions: [
				'https://a.com/*',
				'https://b.com/*',
				'https://c.com/*',
				'https://*.d.com/*',
			],
		},
		registry,
	);
	assert.equal(
		four[0].message,
		'Read and change your data on a number of websites',
	);
	assert.deepEqual(four[0].details, [
		'All d.com sites',
		'a.com',
		'b.com',
		'c.com',
	]);
});
