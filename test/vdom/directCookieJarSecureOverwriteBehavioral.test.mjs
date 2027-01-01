import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadJar() {
	const result = await esbuild.build({
		entryPoints: ['src/direct/cookieJar.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { DirectCookieJar } = await loadJar();

describe('DirectCookieJar Secure cookie overwrite protection', () => {
	test('blocks plain http from overwriting or deleting an existing Secure cookie', () => {
		const jar = new DirectCookieJar();
		const httpsUrl = new URL('https://example.com/');
		const httpUrl = new URL('http://example.com/');

		jar.setFromHeader(httpsUrl, 's=secure; Path=/; Secure');
		jar.setFromHeader(httpUrl, 's=downgraded; Path=/');
		jar.setFromHeader(httpUrl, 's=gone; Path=/; Max-Age=0');

		assert.equal(jar.getHeader(httpsUrl), 's=secure');
		assert.equal(jar.getHeader(httpUrl), '');

		// Overwrite from https succeeds.
		jar.setFromHeader(httpsUrl, 's=rotated; Path=/; Secure');
		assert.equal(jar.getHeader(httpsUrl), 's=rotated');
	});
});
