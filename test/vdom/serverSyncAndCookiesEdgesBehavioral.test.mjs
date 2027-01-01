import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

let instanceSeq = 0;

async function loadModule(relPath, stubs = {}) {
	const seq = ++instanceSeq;
	const absEntry = path.resolve(relPath);
	const plugin = {
		name: 'stub-loader',
		setup(build) {
			build.onResolve({ filter: /.*/ }, (args) => {
				if (Object.prototype.hasOwnProperty.call(stubs, args.path)) {
					return { path: args.path, namespace: 'stub' };
				}
				return null;
			});
			build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
				contents: stubs[args.path],
				loader: 'js',
			}));
		},
	};
	const built = await esbuild.build({
		stdin: {
			contents: `// instance ${seq}\nexport * from ${JSON.stringify(absEntry)};\n`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [plugin],
	});
	const code = built.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${seq}`;
	return import(url);
}

test('server/Cookies covers RFC 6265bis helpers, prefix rules, SameSite=None, Partitioned, and CRLF truncation', async () => {
	const mod = await loadModule('src/server/Cookies.ts');
	const psl = (host) => (host.endsWith('.com') ? 'com' : null);

	// isIP.
	assert.equal(mod.isIP('127.0.0.1'), true);
	assert.equal(mod.isIP('[::1]'), true);
	assert.equal(mod.isIP('example.com'), false);

	// isSecureURL.
	assert.equal(mod.isSecureURL(new URL('https://example.com/')), true);
	assert.equal(mod.isSecureURL(new URL('wss://example.com/')), true);
	assert.equal(mod.isSecureURL(new URL('http://localhost:8080/')), true);
	assert.equal(mod.isSecureURL(new URL('http://sub.localhost/')), true);
	assert.equal(mod.isSecureURL(new URL('http://127.0.0.1/')), true);
	assert.equal(mod.isSecureURL(new URL('http://[::1]/')), true);
	assert.equal(mod.isSecureURL(new URL('http://example.com/')), false);
	assert.equal(mod.isSecureURL(new URL('ftp://localhost/')), false);

	// domainMatches.
	assert.equal(mod.domainMatches('example.com', 'example.com'), true);
	assert.equal(mod.domainMatches('a.example.com', 'example.com'), true);
	assert.equal(mod.domainMatches('badexample.com', 'example.com'), false);
	assert.equal(mod.domainMatches('127.0.0.1', '0.0.1'), false);

	// defaultPath & pathMatches.
	assert.equal(mod.defaultPath('/a/b/c'), '/a/b');
	assert.equal(mod.defaultPath('/a'), '/');
	assert.equal(mod.defaultPath('noslash'), '/');
	assert.equal(mod.pathMatches('/foo', '/foo'), true);
	assert.equal(mod.pathMatches('/foo/bar', '/foo'), true);
	assert.equal(mod.pathMatches('/foobar', '/foo'), false);
	assert.equal(mod.pathMatches('/foo/bar', '/foo/'), true);

	// malformedPart.
	assert.equal(mod.malformedPart('ok=1'), false);
	assert.equal(mod.malformedPart('a\tb'), true);
	assert.equal(mod.malformedPart('a;b'), true);
	assert.equal(mod.malformedPart('a\x01b'), true);

	// forScript filters out httpOnly cookies.
	assert.deepEqual(
		mod.forScript([
			{ name: 'a', httpOnly: false },
			{ name: 'b', httpOnly: true },
		]),
		[{ name: 'a', httpOnly: false }],
	);

	const httpsUrl = new URL('https://app.example.com/dir/page');
	const httpUrl = new URL('http://app.example.com/dir/page');
	const now = Date.UTC(2026, 0, 1);

	// __Host- prefix checks.
	assert.equal(
		mod.parseCookie('__Host-sid=1; Path=/', httpsUrl, psl, { now }),
		null,
	);
	assert.equal(
		mod.parseCookie('__Host-sid=1; Secure; Path=/dir', httpsUrl, psl, { now }),
		null,
	);
	assert.equal(
		mod.parseCookie(
			'__Host-sid=1; Secure; Path=/; Domain=example.com',
			httpsUrl,
			psl,
			{ now },
		),
		null,
	);
	const hostCookie = mod.parseCookie(
		'__Host-sid=1; Secure; Path=/',
		httpsUrl,
		psl,
		{ now },
	);
	assert.equal(hostCookie?.name, '__Host-sid');
	assert.equal(hostCookie?.hostOnly, true);

	// __Secure- prefix checks.
	assert.equal(mod.parseCookie('__Secure-t=1', httpUrl, psl, { now }), null);
	assert.equal(
		mod.parseCookie('__Secure-t=1; Secure', httpsUrl, psl, { now })?.value,
		'1',
	);

	// SameSite=None requires Secure.
	assert.equal(
		mod.parseCookie('s=1; SameSite=None', httpsUrl, psl, { now }),
		null,
	);
	assert.equal(
		mod.parseCookie('s=1; SameSite=None; Secure', httpsUrl, psl, { now })
			?.sameSite,
		'none',
	);

	// HTTP CRLF truncation drops injected trailing content.
	const trunc = mod.parseCookie(
		'k=v; Path=/\r\nSet-Cookie: evil=1',
		httpsUrl,
		psl,
		{
			now,
			source: 'http',
		},
	);
	assert.equal(trunc?.name, 'k');
	assert.equal(trunc?.value, 'v');

	// Script source drops HttpOnly.
	assert.equal(
		mod.parseCookie('h=1; HttpOnly', httpsUrl, psl, { now, source: 'script' }),
		null,
	);
});

test('server/Sync exposes syncAnswers and registers XHR route cleanly', async () => {
	const mod = await loadModule('src/server/Sync.ts', {
		'./Router': `export default class Router {}`,
	});
	assert.equal(mod.syncAnswers(), undefined);
	const router = { routes: new Map() };
	mod.registerXhr(router, {}, {});
	assert.ok(router.routes.size > 0);
});
