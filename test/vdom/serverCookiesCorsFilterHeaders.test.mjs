import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTsModule(path) {
	const result = await esbuild.build({
		entryPoints: [path],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const cookiesMod = await loadTsModule('src/server/Cookies.ts');
const corsMod = await loadTsModule('src/server/cors.ts');
const filterMod = await loadTsModule('src/server/filterHeaders.ts');

const fakeSuffix = {
	registrable(host) {
		const parts = host.split('.');
		return parts.length >= 2 ? parts.slice(-2).join('.') : host;
	},
	isPublic(host) {
		return host === 'com' || host === 'example';
	},
};

test('parseCookie handles empty names/values, quoted values, Max-Age, and Expires', () => {
	const url = new URL('https://app.example.com/path/page');
	const now = 1_700_000_000_000;

	// empty header / whitespace
	assert.equal(cookiesMod.parseCookie('', url, fakeSuffix, { now }), null);
	assert.equal(
		cookiesMod.parseCookie('   ; Path=/', url, fakeSuffix, { now }),
		null,
	);

	// nameless cookie
	const nameless = cookiesMod.parseCookie('valonly', url, fakeSuffix, { now });
	assert.equal(nameless?.name, '');
	assert.equal(nameless?.value, 'valonly');

	// quoted value with spaces
	const quoted = cookiesMod.parseCookie(
		'sid="a b c"; Path=/; Secure; HttpOnly; SameSite=Strict',
		url,
		fakeSuffix,
		{ now },
	);
	assert.equal(quoted?.name, 'sid');
	assert.equal(quoted?.value, '"a b c"');
	assert.equal(quoted?.secure, true);
	assert.equal(quoted?.httpOnly, true);
	assert.equal(quoted?.sameSite, 'strict');

	// Max-Age=0 deletes cookie (expires <= now)
	const del = cookiesMod.parseCookie('sid=x; Max-Age=0', url, fakeSuffix, {
		now,
	});
	assert.ok(del && del.expires <= now);

	// non-integer Max-Age ignored
	const badMaxAge = cookiesMod.parseCookie(
		'sid=x; Max-Age=12.5',
		url,
		fakeSuffix,
		{ now },
	);
	assert.equal(badMaxAge?.expires, undefined);

	// invalid Expires ignored
	const badExpires = cookiesMod.parseCookie(
		'sid=x; Expires=Not-A-Date',
		url,
		fakeSuffix,
		{ now },
	);
	assert.equal(badExpires?.expires, undefined);

	// valid Max-Age takes precedence over Expires
	const both = cookiesMod.parseCookie(
		'sid=x; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=60',
		url,
		fakeSuffix,
		{ now },
	);
	assert.equal(both?.expires, now + 60_000);
});

test('cors preflightAllows enforces credentialed wildcard rules and caches safely', () => {
	const origin = 'https://origin.example.com';
	const target = 'https://api.example.com/data';
	const headers = new Headers({
		'access-control-allow-origin': origin,
		'access-control-allow-credentials': 'true',
		'access-control-allow-methods': '*',
		'access-control-allow-headers': '*',
		'access-control-max-age': '60',
	});

	// with credentials=true, wildcard '*' does NOT allow non-simple method PUT
	assert.equal(
		corsMod.preflightAllows(
			new Response(null, { status: 204, headers }),
			origin,
			target,
			true,
			'PUT',
			[],
			'part-a',
		),
		false,
	);

	// with credentials=false, wildcard '*' allows PUT and non-auth header
	const anonHeaders = new Headers({
		'access-control-allow-origin': '*',
		'access-control-allow-methods': '*',
		'access-control-allow-headers': '*',
		'access-control-max-age': '60',
	});
	assert.equal(
		corsMod.preflightAllows(
			new Response(null, { status: 204, headers: anonHeaders }),
			origin,
			target,
			false,
			'PUT',
			['x-custom'],
			'part-b',
		),
		true,
	);
	assert.equal(
		corsMod.preflightCached(
			origin,
			target,
			false,
			'PUT',
			['x-custom'],
			'part-b',
		),
		true,
	);
	// wildcard '*' NEVER covers Authorization header even without credentials
	assert.equal(
		corsMod.preflightCached(
			origin,
			target,
			false,
			'PUT',
			['authorization'],
			'part-b',
		),
		false,
	);
	// different partition misses cache
	assert.equal(
		corsMod.preflightCached(
			origin,
			target,
			false,
			'PUT',
			['x-custom'],
			'part-other',
		),
		false,
	);
});

test('filterHeaders locationURL resolves relative/high-byte URLs and returns null on invalid', () => {
	const base = new URL('https://site.example.com/dir/page');
	assert.equal(
		filterMod.locationURL('/next?a=1', base)?.href,
		'https://site.example.com/next?a=1',
	);
	assert.equal(
		filterMod.locationURL('https://other.example.com/ok', base)?.href,
		'https://other.example.com/ok',
	);
	// invalid URL scheme syntax returns null
	assert.equal(filterMod.locationURL('http://[::1', base), null);
	// high byte 0xFF escaped cleanly
	assert.equal(
		filterMod.locationURL('/x/\xff', base)?.href,
		'https://site.example.com/x/%FF',
	);
});
