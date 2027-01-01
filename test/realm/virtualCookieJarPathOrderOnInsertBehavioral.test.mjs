import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/realm/environment.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { VirtualCookieJar } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#vcj-order-w788`
);

test('VirtualCookieJar keeps cookies sorted by descending path length on insert', () => {
	const jar = new VirtualCookieJar();
	const origin = new URL('https://example.com/');

	jar.setCookie('short=1; Path=/', origin, true);
	jar.setCookie('mid=2; Path=/app', origin, true);
	jar.setCookie('long=3; Path=/app/dashboard', origin, true);
	jar.setCookie('mid=2b; Path=/app', origin, true);

	assert.equal(
		jar.getCookieHeader(new URL('https://example.com/app/dashboard/home')),
		'long=3; mid=2b; short=1',
	);
	assert.equal(
		jar.getCookieHeader(new URL('https://example.com/app/settings')),
		'mid=2b; short=1',
	);
	assert.equal(
		jar.getCookieHeader(new URL('https://example.com/other')),
		'short=1',
	);
});
