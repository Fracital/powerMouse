import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-hsts-cors-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { hstsURL, ipLiteral, parseHsts } from './src/server/hsts.ts';
					export {
						corsCheck,
						needsPreflight,
						unsafeHeaderNames,
					} from './src/server/cors.ts';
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

test('hsts parseHsts, ipLiteral, and hstsURL enforce RFC 6797 and Chrome limits', async () => {
	const { mod, dir } = await loadModules();
	try {
		assert.equal(mod.parseHsts(null), null);
		assert.deepEqual(mod.parseHsts('max-age=60; IncludeSubDomains; foo=bar'), {
			maxAge: 60,
			includeSubDomains: true,
		});
		assert.deepEqual(mod.parseHsts('max-age="\\3\\600"'), {
			maxAge: 3600,
			includeSubDomains: false,
		});
		assert.deepEqual(mod.parseHsts('max-age=999999999'), {
			maxAge: 86400 * 365,
			includeSubDomains: false,
		});
		assert.deepEqual(mod.parseHsts('max-age=0'), {
			maxAge: 0,
			includeSubDomains: false,
		});

		assert.equal(mod.parseHsts('max-age=1; max-age=2'), null);
		assert.equal(mod.parseHsts('max-age=1; includeSubDomains=true'), null);
		assert.equal(
			mod.parseHsts('max-age=1; includeSubDomains; includeSubDomains'),
			null,
		);
		assert.equal(mod.parseHsts('max-age=1, max-age=2'), null);
		assert.equal(mod.parseHsts('includeSubDomains'), null);
		assert.equal(mod.parseHsts('max-age=-1'), null);

		assert.equal(mod.ipLiteral('[::1]'), true);
		assert.equal(mod.ipLiteral('127.0.0.1'), true);
		assert.equal(mod.ipLiteral('example.com'), false);
		assert.equal(mod.ipLiteral('1.example.com'), false);

		const alreadyHttps = new URL('https://app.example/x');
		assert.equal(mod.hstsURL(alreadyHttps), alreadyHttps);
		assert.equal(
			mod.hstsURL(new URL('http://app.example:80/x')).href,
			'https://app.example/x',
		);
		assert.equal(
			mod.hstsURL(new URL('http://app.example:8080/x')).href,
			'https://app.example:8080/x',
		);
		assert.equal(
			mod.hstsURL(new URL('ws://app.example/ws')).href,
			'wss://app.example/ws',
		);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('cors unsafeHeaderNames, needsPreflight, and corsCheck enforce Fetch CORS rules', async () => {
	const { mod, dir } = await loadModules();
	try {
		const simple = new Headers({
			Accept: 'text/html',
			'Content-Type': 'text/plain; charset=utf-8',
			Range: 'bytes=0-10',
			'X-Internal': 'skip',
		});
		assert.deepEqual(
			mod.unsafeHeaderNames(simple, (n) => n === 'x-internal'),
			[],
		);

		const unsafe = new Headers({
			'X-B': '1',
			'Content-Type': 'application/json',
			Range: 'bytes=10-5',
			'Accept-Language': 'a'.repeat(129),
		});
		assert.deepEqual(
			mod.unsafeHeaderNames(unsafe, () => false),
			['accept-language', 'content-type', 'range', 'x-b'],
		);

		const huge = new Headers();
		for (let i = 0; i < 10; i++) {
			huge.set(`accept-language`, `${'a'.repeat(110)}`);
		}
		// 10 distinct headers totaling > 1024 bytes promotes all safelisted headers.
		const many = new Headers();
		many.set('accept', 'a'.repeat(120));
		many.set('accept-language', 'b'.repeat(120));
		many.set('content-language', 'c'.repeat(120));
		many.set('content-type', `text/plain;${'d'.repeat(100)}`);
		assert.equal(
			mod.unsafeHeaderNames(many, () => false).includes('content-type'),
			false,
		);

		assert.equal(mod.needsPreflight('GET', []), false);
		assert.equal(mod.needsPreflight('HEAD', []), false);
		assert.equal(mod.needsPreflight('POST', []), false);
		assert.equal(mod.needsPreflight('PUT', []), true);
		assert.equal(mod.needsPreflight('GET', ['x-custom']), true);

		const star = new Headers({ 'Access-Control-Allow-Origin': '*' });
		assert.equal(mod.corsCheck(star, 'https://a.example', false), true);
		assert.equal(mod.corsCheck(star, 'https://a.example', true), false);

		const exact = new Headers({
			'Access-Control-Allow-Origin': 'https://a.example',
			'Access-Control-Allow-Credentials': 'true',
		});
		assert.equal(mod.corsCheck(exact, 'https://a.example', true), true);
		assert.equal(mod.corsCheck(exact, 'https://b.example', true), false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
