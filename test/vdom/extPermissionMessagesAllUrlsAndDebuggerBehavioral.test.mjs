import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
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
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { permissionMessages } = await loadPermMessages();

const registry = (host) => {
	const dot = host.lastIndexOf('.');
	return dot === -1 ? '' : host.slice(dot + 1);
};

describe('permissionMessages <all_urls>, debugger, host counts, and optional permissions', () => {
	test('<all_urls> absorbs tabs/webNavigation/dnr/hosts and debugger implies full URL access', () => {
		const allRes = permissionMessages(
			{
				manifest_version: 3,
				permissions: ['tabs', 'webNavigation', 'declarativeNetRequest'],
				host_permissions: ['<all_urls>', 'https://example.com/*'],
			},
			registry,
		);
		assert.deepEqual(allRes, [
			{
				message: 'Read and change all your data on all websites',
				details: [],
			},
		]);

		const dbgRes = permissionMessages(
			{
				manifest_version: 3,
				permissions: ['debugger', 'tabs'],
			},
			registry,
		);
		assert.deepEqual(dbgRes, [
			{ message: 'Access the page debugger backend', details: [] },
			{
				message: 'Read and change all your data on all websites',
				details: [],
			},
		]);
	});

	test('formats 1, 2, and 4 host wording with details list and ignores optional permissions', () => {
		const one = permissionMessages(
			{
				manifest_version: 3,
				host_permissions: ['https://a.test/*'],
				optional_permissions: ['history', 'geolocation'],
				optional_host_permissions: ['<all_urls>'],
			},
			registry,
		);
		assert.equal(one.length, 1);
		assert.match(one[0].message, /a\.test/);
		assert.deepEqual(one[0].details, []);

		const two = permissionMessages(
			{
				manifest_version: 3,
				host_permissions: ['https://a.test/*', 'https://b.test/*'],
			},
			registry,
		);
		assert.equal(two.length, 1);
		assert.match(two[0].message, /a\.test/);
		assert.match(two[0].message, /b\.test/);

		const four = permissionMessages(
			{
				manifest_version: 3,
				host_permissions: [
					'https://a.test/*',
					'https://b.test/*',
					'https://c.test/*',
					'https://d.test/*',
				],
			},
			registry,
		);
		assert.equal(four.length, 1);
		assert.match(four[0].message, /number of websites/);
		assert.equal(four[0].details.length, 4);
	});
});
