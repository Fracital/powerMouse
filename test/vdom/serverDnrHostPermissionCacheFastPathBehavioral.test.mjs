import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { hostPermissionMatches } = await loadModule('src/server/dnr.ts');

describe('src/server/dnr hostPermissionMatches pattern cache', () => {
	test('matches <all_urls>, wildcards, ports, socket schemes, and invalid patterns consistently', () => {
		assert.equal(
			hostPermissionMatches('<all_urls>', new URL('https://example.com/a')),
			true,
		);
		assert.equal(
			hostPermissionMatches('<all_urls>', new URL('wss://example.com/ws')),
			true,
		);
		assert.equal(
			hostPermissionMatches('<all_urls>', new URL('data:text/plain,hi')),
			false,
		);

		// Repeated calls exercise the bounded hostPatternCache.
		for (let i = 0; i < 2; i++) {
			assert.equal(
				hostPermissionMatches(
					'*://*.example.com/*',
					new URL('https://sub.example.com/x'),
				),
				true,
			);
			assert.equal(
				hostPermissionMatches(
					'*://*.example.com/*',
					new URL('https://example.com/x'),
				),
				true,
			);
			assert.equal(
				hostPermissionMatches(
					'*://*.example.com/*',
					new URL('https://badexample.com/x'),
				),
				false,
			);
			assert.equal(
				hostPermissionMatches(
					'HTTPS://API.EXAMPLE.ORG:8443/*',
					new URL('wss://api.example.org/ws'),
				),
				true,
			);
			assert.equal(
				hostPermissionMatches(
					'http://example.org/*',
					new URL('https://example.org/'),
				),
				false,
			);
			assert.equal(
				hostPermissionMatches('not-a-pattern', new URL('https://example.org/')),
				false,
			);
			assert.equal(
				hostPermissionMatches('https://*/*', new URL('https://any.example/')),
				true,
			);
		}
	});
});
