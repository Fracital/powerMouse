import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadCspSources() {
	const result = await esbuild.build({
		entryPoints: ['src/cspSources.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { sourcesMatch } = await loadCspSources();

describe('src/cspSources sourcesMatch hoisted facts fast path', () => {
	test('matches plain hosts, wildcards, schemes, self, keywords, and rejects misses', () => {
		const self = new URL('https://app.example.com/index.html');
		const list = [
			"'none'",
			'data:',
			'cdn.one.example',
			'*.assets.example',
			'https://api.example.com:8443/v1/',
		];
		assert.equal(
			sourcesMatch(list, new URL('https://cdn.one.example/a.js'), self),
			true,
		);
		assert.equal(
			sourcesMatch(list, new URL('https://CDN.ONE.EXAMPLE/a.js'), self),
			true,
		);
		assert.equal(
			sourcesMatch(list, new URL('https://sub.assets.example/img.png'), self),
			true,
		);
		assert.equal(
			sourcesMatch(list, new URL('https://api.example.com:8443/v1/me'), self),
			true,
		);
		assert.equal(
			sourcesMatch(list, new URL('data:image/png;base64,AA=='), self),
			true,
		);
		assert.equal(
			sourcesMatch(list, new URL('https://evil.example/x.js'), self),
			false,
		);
		assert.equal(
			sourcesMatch(["'self'"], new URL('wss://app.example.com/ws'), self),
			true,
		);
		assert.equal(
			sourcesMatch(["'self'"], new URL('ws://app.example.com/ws'), self),
			false,
		);
		assert.equal(
			sourcesMatch(
				["'SELF'"],
				new URL('https://app.example.com/other.js'),
				self,
			),
			true,
		);
		assert.equal(
			sourcesMatch([''], new URL('https://app.example.com/'), self),
			false,
		);
	});
});
