import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCookies() {
	const entry = path.resolve('src/server/Cookies.ts');
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('storeCookie enforces security, prefix, domain, expiry, and partition guards', async () => {
	const { storeCookie } = await loadCookies();
	const now = 1_700_000_000_000;
	const httpsUrl = new URL('https://sub.example.com/app/');
	const httpUrl = new URL('http://sub.example.com/app/');
	const psl = (host) => (host === 'com' ? 'com' : 'com');
	const base = {
		name: 'k',
		value: 'v',
		domain: null,
		path: '/',
		sameSite: 'lax',
		partitioned: false,
		expires: null,
	};

	// Refuses non-object, null, insecure URL, non-finite expires
	assert.equal(storeCookie(null, httpsUrl, psl, now), null);
	assert.equal(storeCookie(base, httpUrl, psl, now), null);
	assert.equal(
		storeCookie({ ...base, expires: Number.NaN }, httpsUrl, psl, now),
		null,
	);

	// Empty name+value allowed only for deletion (expires <= now)
	assert.equal(
		storeCookie({ ...base, name: '', value: '' }, httpsUrl, psl, now),
		null,
	);
	assert.ok(
		storeCookie(
			{ ...base, name: '', value: '', expires: now - 1 },
			httpsUrl,
			psl,
			now,
		) !== null,
	);

	// Refuses invalid name/path/sameSite/domain
	assert.equal(storeCookie({ ...base, name: 'a=b' }, httpsUrl, psl, now), null);
	assert.equal(
		storeCookie({ ...base, path: 'no-slash' }, httpsUrl, psl, now),
		null,
	);
	assert.equal(
		storeCookie({ ...base, sameSite: 'invalid' }, httpsUrl, psl, now),
		null,
	);
	assert.equal(
		storeCookie({ ...base, domain: '.example.com' }, httpsUrl, psl, now),
		null,
	);
	assert.equal(
		storeCookie({ ...base, domain: 'other.com' }, httpsUrl, psl, now),
		null,
	);
	assert.equal(
		storeCookie({ ...base, domain: 'com' }, httpsUrl, psl, now),
		null,
	);

	// Refuses __Http- and __Host-Http- (script cannot set HttpOnly)
	assert.equal(
		storeCookie({ ...base, name: '__Http-a' }, httpsUrl, psl, now),
		null,
	);
	assert.equal(
		storeCookie({ ...base, name: '__Host-Http-a' }, httpsUrl, psl, now),
		null,
	);

	// Refuses non-none SameSite when partitioned in cross-site context
	assert.equal(storeCookie(base, httpsUrl, psl, now, 'https://top.test'), null);

	// Valid partitioned cross-site cookie
	const stored = storeCookie(
		{ ...base, sameSite: 'none', partitioned: true },
		httpsUrl,
		psl,
		now,
		'https://top.test',
	);
	assert.ok(stored !== null);
	assert.equal(stored.secure, true);
	assert.equal(stored.httpOnly, false);
	assert.equal(stored.partitioned, true);
	assert.equal(stored.partitionKey, 'https://top.test');

	// Negative expires clamped to 0
	const clamped = storeCookie({ ...base, expires: -500 }, httpsUrl, psl, now);
	assert.ok(clamped !== null);
	assert.equal(clamped.expires, 0);
});
