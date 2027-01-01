import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadHsts() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { hstsURL } from './src/server/hsts.ts';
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

const { hstsURL } = await loadHsts();

describe('hstsURL protocol preservation and upgrade', () => {
	test('returns already-secure https and wss URLs untouched without cloning', () => {
		const httpsUrl = new URL('https://example.test:8443/app?a=1');
		const wssUrl = new URL('wss://example.test/socket?token=x');
		assert.equal(hstsURL(httpsUrl), httpsUrl);
		assert.equal(hstsURL(httpsUrl).href, 'https://example.test:8443/app?a=1');
		assert.equal(hstsURL(wssUrl), wssUrl);
		assert.equal(hstsURL(wssUrl).href, 'wss://example.test/socket?token=x');
	});

	test('upgrades http and ws URLs, dropping default port 80 and keeping non-default ports', () => {
		assert.equal(
			hstsURL(new URL('http://example.test/path')).href,
			'https://example.test/path',
		);
		assert.equal(
			hstsURL(new URL('http://example.test:80/path')).href,
			'https://example.test/path',
		);
		assert.equal(
			hstsURL(new URL('http://example.test:8080/path')).href,
			'https://example.test:8080/path',
		);
		assert.equal(
			hstsURL(new URL('ws://example.test:80/live')).href,
			'wss://example.test/live',
		);
		assert.equal(
			hstsURL(new URL('ws://example.test:8080/live')).href,
			'wss://example.test:8080/live',
		);
	});
});
