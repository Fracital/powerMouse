import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-sniff-auth-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export {
						SNIFF_BYTES,
						unknownMime,
						sniffDocument,
						saysNosniff,
						nosniffType,
						firstBytes,
					} from './src/server/sniff.ts';
					export {
						requestIdentity,
						authorizationAhead,
						authenticate,
						refused,
						forgetAuthorizations,
					} from './src/server/httpAuth.ts';
				`,
				resolveDir: process.cwd(),
				loader: 'ts',
			},
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outFile,
			logLevel: 'silent',
		});
		const mod = await import(pathToFileURL(outFile).href);
		return { mod, dir };
	} catch (error) {
		fs.rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

test('sniff classifies unknown MIME, documents, nosniff headers, and reads firstBytes without consuming response', async () => {
	const { mod, dir } = await loadModules();
	try {
		assert.equal(mod.SNIFF_BYTES, 512);
		assert.equal(mod.unknownMime(''), true);
		assert.equal(mod.unknownMime('unknown/unknown'), true);
		assert.equal(mod.unknownMime('application/unknown'), true);
		assert.equal(mod.unknownMime('*/*'), true);
		assert.equal(mod.unknownMime('noslash'), true);
		assert.equal(mod.unknownMime('text/plain'), false);

		const enc = new TextEncoder();
		assert.equal(
			mod.sniffDocument(enc.encode('  \r\n<?XML version="1.0"?>')),
			'xml',
		);
		assert.equal(mod.sniffDocument(enc.encode('\t<!DOCTYPE html>')), 'html');
		assert.equal(mod.sniffDocument(enc.encode('<htmlx>')), 'html');
		assert.equal(mod.sniffDocument(enc.encode('plain text')), null);
		assert.equal(mod.sniffDocument(enc.encode('\0<html>')), null);

		assert.equal(
			mod.saysNosniff(new Headers({ 'x-content-type-options': 'nosniff' })),
			true,
		);
		assert.equal(
			mod.saysNosniff(
				new Headers({ 'x-content-type-options': ' NoSniff , foo' }),
			),
			true,
		);
		assert.equal(
			mod.saysNosniff(new Headers({ 'x-content-type-options': 'other' })),
			false,
		);

		assert.equal(
			mod.nosniffType('', '; charset=utf-8'),
			'text/plain; charset=utf-8',
		);
		assert.equal(mod.nosniffType('*/*', null), 'text/plain');
		assert.equal(
			mod.nosniffType('noslash', 'noslash; charset=iso-8859-1'),
			'text/plain; charset=iso-8859-1',
		);
		assert.equal(mod.nosniffType('unknown/unknown', 'unknown/unknown'), null);
		assert.equal(mod.nosniffType('text/html', 'text/html'), null);

		const res = new Response('0123456789abcdef');
		const head = await mod.firstBytes(res, 6);
		assert.equal(new TextDecoder().decode(head), '012345');
		assert.equal(await res.text(), '0123456789abcdef');
		assert.equal((await mod.firstBytes(new Response(null), 6)).byteLength, 0);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('httpAuth handles requestIdentity upgrades, Basic auth cache, Digest stale nonce retry, and forget', async () => {
	const { mod, dir } = await loadModules();
	try {
		const httpsUrl = new URL('https://auth.example/dir/page');
		assert.equal(mod.requestIdentity(null, httpsUrl), null);
		assert.deepEqual(
			mod.requestIdentity(
				'al%20ice:s%3Aec https://auth.example/dir/page',
				httpsUrl,
			),
			{ user: 'al ice', password: 's:ec' },
		);
		assert.deepEqual(
			mod.requestIdentity('alice:pw http://auth.example/dir/page', httpsUrl),
			{ user: 'alice', password: 'pw' },
		);
		assert.equal(
			mod.requestIdentity('alice:pw https://other.example/dir/page', httpsUrl),
			null,
		);

		mod.forgetAuthorizations();
		const challenge401 = new Response('no', {
			status: 401,
			headers: { 'www-authenticate': 'Basic realm="Area"' },
		});
		const sentHeaders = [];
		const okRes = await mod.authenticate(
			challenge401,
			httpsUrl,
			'GET',
			null,
			{ user: 'u', password: 'p' },
			async (auth) => {
				sentHeaders.push(auth);
				return new Response('ok', { status: 200 });
			},
		);
		assert.equal(okRes.status, 200);
		assert.equal(sentHeaders[0], `Basic ${btoa('u:p')}`);

		const ahead = mod.authorizationAhead(
			new URL('https://auth.example/dir/sub/x'),
			'GET',
		);
		assert.equal(ahead?.scheme, 'basic');
		assert.equal(ahead?.authorization, `Basic ${btoa('u:p')}`);

		// Refused clears cached realm.
		mod.refused(
			new Response('no', {
				status: 401,
				headers: { 'www-authenticate': 'Basic realm="Area"' },
			}),
			httpsUrl,
		);
		assert.equal(mod.authorizationAhead(httpsUrl, 'GET'), null);

		// Digest challenge + stale=true retry.
		const digestUrl = new URL('https://dig.example/api/data');
		const digestSent = [];
		const d1 = new Response('no', {
			status: 401,
			headers: {
				'www-authenticate':
					'Digest realm="API", nonce="n1", qop="auth", algorithm=MD5',
			},
		});
		const dRes = await mod.authenticate(
			d1,
			digestUrl,
			'GET',
			null,
			{ user: 'bob', password: 'secret' },
			async (auth) => {
				digestSent.push(auth);
				if (digestSent.length === 1) {
					return new Response('stale', {
						status: 401,
						headers: {
							'www-authenticate':
								'Digest realm="API", nonce="n2", qop="auth", stale=true',
						},
					});
				}
				return new Response('ok', { status: 200 });
			},
		);
		assert.equal(dRes.status, 200);
		assert.equal(digestSent.length, 2);
		assert.ok(digestSent[0].includes('nonce="n1"'));
		assert.ok(digestSent[1].includes('nonce="n2"'));
		assert.ok(
			mod
				.authorizationAhead(digestUrl, 'GET')
				?.authorization.includes('nc=00000002'),
		);

		mod.forgetAuthorizations((host) => host === 'dig.example');
		assert.equal(mod.authorizationAhead(digestUrl, 'GET'), null);
	} finally {
		mod.forgetAuthorizations();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
