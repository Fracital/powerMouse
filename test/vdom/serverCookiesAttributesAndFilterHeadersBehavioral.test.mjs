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
const filterMod = await loadTsModule('src/server/filterHeaders.ts');

test('Cookies parseCookie SameSite, Secure, HttpOnly, Max-Age, Expires, and malformed attributes', () => {
	const httpsUrl = new URL('https://app.example.com/v1/items');
	const httpUrl = new URL('http://app.example.com/v1/items');
	const publicSuffix = (host) =>
		host === 'com' || host.endsWith('.com') ? 'com' : null;
	const now = 1_700_000_000_000;
	const opts = { source: 'http', now };

	// SameSite=None requires Secure
	assert.equal(
		cookiesMod.parseCookie('a=1; SameSite=None', httpsUrl, publicSuffix, opts),
		null,
	);
	const noneSecure = cookiesMod.parseCookie(
		'a=1; SameSite=None; Secure',
		httpsUrl,
		publicSuffix,
		opts,
	);
	assert.equal(noneSecure.sameSite, 'none');
	assert.equal(noneSecure.secure, true);

	// Unknown SameSite falls back to lax
	const badSameSite = cookiesMod.parseCookie(
		'a=1; SameSite=bogus',
		httpsUrl,
		publicSuffix,
		opts,
	);
	assert.equal(badSameSite.sameSite, 'lax');

	// HttpOnly and Partitioned
	const partitioned = cookiesMod.parseCookie(
		'p=1; HttpOnly; Secure; Partitioned; Path=/',
		httpsUrl,
		publicSuffix,
		opts,
	);
	assert.equal(partitioned.httpOnly, true);
	assert.equal(partitioned.partitioned, true);

	// __Host-Http- prefix requires Secure, HttpOnly, Path=/, and no Domain
	assert.equal(
		cookiesMod.parseCookie(
			'__Host-Http-s=1; Secure; Path=/',
			httpsUrl,
			publicSuffix,
			opts,
		),
		null,
	);
	const hostHttp = cookiesMod.parseCookie(
		'__Host-Http-s=1; Secure; HttpOnly; Path=/',
		httpsUrl,
		publicSuffix,
		opts,
	);
	assert.ok(hostHttp && hostHttp.httpOnly && hostHttp.hostOnly);

	// Insecure origin cannot set Secure cookie
	assert.equal(
		cookiesMod.parseCookie('s=1; Secure', httpUrl, publicSuffix, opts),
		null,
	);

	// Max-Age overflow clamped to 400 days (34_560_000_000 ms), negative deletes
	const maxClamped = cookiesMod.parseCookie(
		'm=1; Max-Age=9999999999',
		httpsUrl,
		publicSuffix,
		opts,
	);
	assert.equal(maxClamped.expires, now + 400 * 86_400_000);

	const negMax = cookiesMod.parseCookie(
		'm=1; Max-Age=-10',
		httpsUrl,
		publicSuffix,
		opts,
	);
	assert.ok(negMax && negMax.expires <= now);

	// Malformed Max-Age is ignored; malformed Expires is ignored
	const badMax = cookiesMod.parseCookie(
		'm=1; Max-Age=abc',
		httpsUrl,
		publicSuffix,
		opts,
	);
	assert.equal(badMax.expires, undefined);
	const badExp = cookiesMod.parseCookie(
		'm=1; Expires=not-a-date',
		httpsUrl,
		publicSuffix,
		opts,
	);
	assert.equal(badExp.expires, undefined);

	// Duplicate Domain attribute: last wins; leading dot stripped
	const dupDom = cookiesMod.parseCookie(
		'd=1; Domain=app.example.com; Domain=.example.com',
		httpsUrl,
		publicSuffix,
		opts,
	);
	assert.equal(dupDom.domain, 'example.com');
	assert.equal(dupDom.hostOnly, false);

	// cookieMatches enforces Secure and SameSite cross-site rules
	const strictCookie = cookiesMod.parseCookie(
		'st=1; SameSite=Strict; Secure; Path=/v1',
		httpsUrl,
		publicSuffix,
		opts,
	);
	assert.equal(
		cookiesMod.cookieMatches(strictCookie, httpsUrl, {
			site: 'same-origin',
		}),
		true,
	);
	assert.equal(
		cookiesMod.cookieMatches(strictCookie, httpsUrl, {
			site: 'cross-site',
		}),
		false,
	);
	assert.equal(cookiesMod.cookieMatches(strictCookie, httpUrl, {}), false);

	// forScript filters out httpOnly cookies
	assert.deepEqual(
		cookiesMod.forScript([strictCookie, hostHttp]).map((c) => c.name),
		['st'],
	);

	// helpers: isIP, isSecureURL, malformedPart
	assert.equal(cookiesMod.isIP('127.0.0.1'), true);
	assert.equal(cookiesMod.isIP('[::1]'), true);
	assert.equal(cookiesMod.isIP('example.com'), false);
	assert.equal(cookiesMod.isSecureURL(httpsUrl), true);
	assert.equal(cookiesMod.isSecureURL(httpUrl), false);
	assert.equal(cookiesMod.malformedPart('bad;val'), true);
	assert.equal(cookiesMod.malformedPart('good'), false);
});

test('filterHeaders REDIRECT_STATUSES, locationURL, and filterNativeRequestHeaders', () => {
	assert.deepEqual(filterMod.REDIRECT_STATUSES, [301, 302, 303, 307, 308]);

	const base = new URL('https://example.com/dir/page.html');
	assert.equal(
		filterMod.locationURL('/next?a=1', base)?.href,
		'https://example.com/next?a=1',
	);
	assert.equal(
		filterMod.locationURL('//cdn.example.com/file.js', base)?.href,
		'https://cdn.example.com/file.js',
	);
	assert.equal(filterMod.locationURL('http://[::1', base), null);

	const src = new Headers({ accept: 'text/html', 'x-test': '1' });
	const out = filterMod.filterNativeRequestHeaders(
		src,
		{ url: base.href },
		(_orig, filtered) => {
			filtered.delete('x-test');
		},
	);
	assert.equal(out.get('accept'), 'text/html');
	assert.equal(out.get('x-test'), null);
});
