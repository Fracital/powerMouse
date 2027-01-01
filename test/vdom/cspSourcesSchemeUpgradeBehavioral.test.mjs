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

describe('cspSources CSP3 scheme-part upgrades', () => {
	const self = new URL('https://app.example.com/');

	test('http and https host expressions match ws and wss upgrades', () => {
		assert.equal(
			sourcesMatch(
				['http://app.example.com'],
				new URL('https://app.example.com/p'),
				self,
			),
			true,
		);
		assert.equal(
			sourcesMatch(
				['http://app.example.com'],
				new URL('ws://app.example.com/s'),
				self,
			),
			true,
		);
		assert.equal(
			sourcesMatch(
				['http://app.example.com'],
				new URL('wss://app.example.com/s'),
				self,
			),
			true,
		);
		assert.equal(
			sourcesMatch(
				['https://app.example.com'],
				new URL('wss://app.example.com/s'),
				self,
			),
			true,
		);
		assert.equal(
			sourcesMatch(
				['ws://app.example.com'],
				new URL('wss://app.example.com/s'),
				self,
			),
			true,
		);
		assert.equal(
			sourcesMatch(
				['ws://app.example.com'],
				new URL('http://app.example.com/p'),
				self,
			),
			false,
		);
		assert.equal(
			sourcesMatch(
				['ws://app.example.com'],
				new URL('https://app.example.com/p'),
				self,
			),
			false,
		);
	});

	test('http: and https: scheme-only expressions match ws: and wss: upgrades', () => {
		assert.equal(
			sourcesMatch(['http:'], new URL('ws://app.example.com/s'), self),
			true,
		);
		assert.equal(
			sourcesMatch(['http:'], new URL('wss://app.example.com/s'), self),
			true,
		);
		assert.equal(
			sourcesMatch(['https:'], new URL('wss://app.example.com/s'), self),
			true,
		);
		assert.equal(
			sourcesMatch(['ws:'], new URL('http://app.example.com/p'), self),
			false,
		);
		assert.equal(
			sourcesMatch(['ws:'], new URL('https://app.example.com/p'), self),
			false,
		);
	});
});
