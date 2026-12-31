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
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('permissionMessages formats 1, 2, 3, and 4+ host lists and wildcard capitalization', async () => {
	const { permissionMessages } = await loadPermMessages();

	const registry = (host) =>
		host === 'com' || host.endsWith('.com')
			? 'com'
			: host === 'test' || host.endsWith('.test')
				? 'test'
				: '';

	assert.deepEqual(
		permissionMessages(
			{
				manifest_version: 3,
				host_permissions: ['https://*.example.com/*'],
			},
			registry,
		),
		[
			{
				message: 'Read and change your data on all example.com sites',
				details: [],
			},
		],
	);

	assert.deepEqual(
		permissionMessages(
			{
				manifest_version: 3,
				host_permissions: ['https://a.test/*', 'https://b.test/*'],
			},
			registry,
		),
		[
			{
				message: 'Read and change your data on a.test and b.test',
				details: [],
			},
		],
	);

	assert.deepEqual(
		permissionMessages(
			{
				manifest_version: 3,
				host_permissions: [
					'https://a.test/*',
					'https://b.test/*',
					'https://c.test/*',
				],
			},
			registry,
		),
		[
			{
				message: 'Read and change your data on a.test, b.test, and c.test',
				details: [],
			},
		],
	);

	assert.deepEqual(
		permissionMessages(
			{
				manifest_version: 3,
				host_permissions: [
					'https://*.example.com/*',
					'https://a.test/*',
					'https://b.test/*',
					'https://c.test/*',
				],
			},
			registry,
		),
		[
			{
				message: 'Read and change your data on a number of websites',
				details: ['All example.com sites', 'a.test', 'b.test', 'c.test'],
			},
		],
	);
});

test('permissionMessages escalates *.com to all websites, absorbs lower warnings, and coalesces mic+camera', async () => {
	const { permissionMessages } = await loadPermMessages();

	const registry = (host) =>
		host === 'com' || host.endsWith('.com')
			? 'com'
			: host === 'test' || host.endsWith('.test')
				? 'test'
				: '';

	const msgs = permissionMessages(
		{
			manifest_version: 3,
			permissions: ['tabs', 'webNavigation', 'audioCapture', 'videoCapture'],
			host_permissions: ['https://*.com/*', 'https://a.test/*', 'file://*/*'],
		},
		registry,
	);
	assert.deepEqual(msgs, [
		{ message: 'Read and change all your data on all websites', details: [] },
		{ message: 'Use your microphone and camera', details: [] },
	]);

	// file://*/* alone yields no host warning.
	assert.deepEqual(
		permissionMessages(
			{
				manifest_version: 3,
				host_permissions: ['file://*/*'],
			},
			registry,
		),
		[],
	);

	// chrome://favicon/* triggers favicon warning when not absorbed.
	const fav = permissionMessages(
		{
			manifest_version: 2,
			permissions: ['chrome://favicon/*'],
		},
		registry,
	);
	assert.equal(fav.length, 1);
	assert.match(fav[0].message, /icons of the websites/i);
});
