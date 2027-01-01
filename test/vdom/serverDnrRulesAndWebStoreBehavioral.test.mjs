import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadDnr() {
	const result = await esbuild.build({
		entryPoints: ['src/server/dnr.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { webStoreRequest, DnrHost, resourceTypeOf, hostPermissionMatches } =
	await loadDnr();

describe('server/dnr webStore boundary, helpers, and DnrHost matching', () => {
	test('webStoreRequest, resourceTypeOf, and hostPermissionMatches enforce expected rules', () => {
		assert.equal(
			webStoreRequest(new URL('https://chrome.google.com/webstore')),
			true,
		);
		assert.equal(
			webStoreRequest(new URL('https://chrome.google.com/webstore/detail/abc')),
			true,
		);
		assert.equal(
			webStoreRequest(
				new URL('https://chrome.google.com/webstore2/detail/abc'),
			),
			false,
		);
		assert.equal(
			webStoreRequest(new URL('https://chromewebstore.google.com/detail/abc')),
			true,
		);
		assert.equal(
			webStoreRequest(new URL('https://example.com/webstore')),
			false,
		);

		assert.equal(
			resourceTypeOf({
				url: 'https://example.test/a.js',
				method: 'GET',
				destination: 'script',
				navigation: false,
				topLevel: false,
				source: 'https://example.test/',
			}),
			'script',
		);
		assert.equal(
			resourceTypeOf({
				url: 'https://example.test/',
				method: 'GET',
				destination: 'document',
				navigation: true,
				topLevel: true,
				source: 'https://example.test/',
			}),
			'main_frame',
		);
		assert.equal(
			hostPermissionMatches(
				'https://*.example.com/*',
				new URL('https://a.example.com/x'),
			),
			true,
		);
		assert.equal(
			hostPermissionMatches(
				'https://*.example.com/*',
				new URL('https://other.org/x'),
			),
			false,
		);
	});

	test('DnrHost installs block rules, matches beforeRequest, and cleans up on uninstall', () => {
		const host = new DnrHost({
			tabOf: () => 1,
			frameIdOf: () => 0,
			topOriginOf: () => 'https://site.example',
			persist: () => {},
		});
		const id = 'a'.repeat(32);
		host.command({
			op: 'install',
			extension: {
				id,
				rulesets: [
					{
						id: 'r1',
						enabled: true,
						rules: [
							{
								id: 1,
								priority: 1,
								action: { type: 'block' },
								condition: {
									urlFilter: '||blocked.example/',
									resourceTypes: ['script'],
								},
							},
						],
					},
				],
			},
		});

		const blocked = host.beforeRequest({
			url: 'https://blocked.example/app.js',
			method: 'GET',
			destination: 'script',
			navigation: false,
			topLevel: false,
			source: 'https://site.example/',
		});
		assert.equal(blocked?.outcome.type, 'block');

		const allowed = host.beforeRequest({
			url: 'https://allowed.example/app.js',
			method: 'GET',
			destination: 'script',
			navigation: false,
			topLevel: false,
			source: 'https://site.example/',
		});
		assert.equal(allowed?.outcome.type, 'none');

		host.command({ op: 'uninstall', id });
		const afterUninstall = host.beforeRequest({
			url: 'https://blocked.example/app.js',
			method: 'GET',
			destination: 'script',
			navigation: false,
			topLevel: false,
			source: 'https://site.example/',
		});
		assert.equal(afterUninstall, null);
	});
});
