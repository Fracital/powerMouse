import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadCookies() {
	const result = await esbuild.build({
		entryPoints: ['src/server/Cookies.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { parseCookie } = await loadCookies();

describe('server/Cookies parseCookie RFC 6265bis edge cases', () => {
	const httpsUrl = new URL('https://app.example.com/dir/page');
	const publicSuffix = (host) =>
		host === 'com' || host.endsWith('.com') ? 'com' : null;

	test('handles public suffix rejection, leading-dot Domain, SameSite, Partitioned, and 400-day Max-Age cap', () => {
		assert.equal(parseCookie('a=1; Domain=com', httpsUrl, publicSuffix), null);

		const dotted = parseCookie(
			'b=2; Domain=.example.com',
			httpsUrl,
			publicSuffix,
		);
		assert.equal(dotted?.domain, 'example.com');
		assert.equal(dotted?.hostOnly, false);

		assert.equal(
			parseCookie('c=3; SameSite=None', httpsUrl, publicSuffix),
			null,
		);
		assert.equal(
			parseCookie('c=3; SameSite=None; Secure', httpsUrl, publicSuffix)
				?.sameSite,
			'none',
		);

		assert.equal(parseCookie('p=1; Partitioned', httpsUrl, publicSuffix), null);
		assert.equal(
			parseCookie('p=1; Partitioned; Secure', httpsUrl, publicSuffix)
				?.partitioned,
			true,
		);

		const now = Date.now();
		const capped = parseCookie('m=1; Max-Age=99999999', httpsUrl, publicSuffix);
		assert.ok(capped && typeof capped.expires === 'number');
		const maxMs = 400 * 86_400_000;
		assert.ok(capped.expires <= now + maxMs + 5_000);
		assert.ok(capped.expires >= now + maxMs - 5_000);
	});
});
