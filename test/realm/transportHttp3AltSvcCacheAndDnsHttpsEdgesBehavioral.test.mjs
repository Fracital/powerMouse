import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-h3-edges-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { AltSvcCache } from './src/transport/http3/altSvc.ts';
					export {
						base64url,
						httpsQuery,
						parseHttpsAnswer,
					} from './src/transport/http3/dnsHttps.ts';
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

function buildHttpsAnswer({ rcode = 0, priority = 1, ttl = 300, alpn, port }) {
	const svc = [
		(priority >> 8) & 0xff,
		priority & 0xff,
		0x00, // target name "."
	];
	if (alpn) {
		const encoded = [...Buffer.from(alpn, 'ascii')];
		const val = [encoded.length, ...encoded];
		svc.push(0x00, 0x01, 0x00, val.length, ...val);
	}
	if (port !== undefined) {
		svc.push(0x00, 0x03, 0x00, 0x02, (port >> 8) & 0xff, port & 0xff);
	}
	const bytes = [
		0x00,
		0x00, // id
		0x81,
		0x80 | (rcode & 0x0f), // flags
		0x00,
		0x01, // qdcount = 1
		0x00,
		0x01, // ancount = 1
		0x00,
		0x00, // nscount
		0x00,
		0x00, // arcount
		0x03,
		0x77,
		0x77,
		0x77,
		0x00, // question: www.
		0x00,
		65,
		0x00,
		0x01, // QTYPE=HTTPS, QCLASS=IN
		0xc0,
		0x0c, // name pointer to question
		0x00,
		65,
		0x00,
		0x01, // TYPE=HTTPS, CLASS=IN
		(ttl >>> 24) & 0xff,
		(ttl >>> 16) & 0xff,
		(ttl >>> 8) & 0xff,
		ttl & 0xff,
		(svc.length >> 8) & 0xff,
		svc.length & 0xff,
		...svc,
	];
	return new Uint8Array(bytes).buffer;
}

test('AltSvcCache handles learn, expiration, precedence, backoff, forgetRefused, and confirm', async () => {
	const { mod, dir } = await loadModules();
	try {
		let now = 1000;
		const cache = new mod.AltSvcCache(() => now);
		const origin = 'https://cdn.example';

		cache.learn(origin, 'cdn.example', []);
		assert.equal(cache.known(origin), false);

		cache.learn(origin, 'cdn.example', [
			'h3=":443"; ma=10',
			'h3=":8443"; ma=60',
		]);
		assert.equal(cache.known(origin), true);
		assert.deepEqual(cache.lookup(origin), {
			host: 'cdn.example',
			port: 443,
			expires: 11000,
			source: 'alt-svc',
		});

		// Shorter-lived DNS entry does not overwrite longer-lived alt-svc entry.
		cache.add(origin, {
			host: 'cdn.example',
			port: 9443,
			expires: 5000,
			source: 'dns',
		});
		assert.equal(cache.lookup(origin).port, 443);

		// Refused failure backs off and is cleared by forgetRefused.
		const d1 = cache.markBroken(origin, true);
		assert.equal(d1, 5 * 60 * 1000);
		assert.equal(cache.lookup(origin), null);
		assert.equal(cache.known(origin), true);
		assert.equal(cache.entries()[0].refused, true);
		cache.forgetRefused();
		assert.equal(cache.lookup(origin).port, 443);

		// Non-refused failure doubles each time and is cleared by confirm.
		const b1 = cache.markBroken(origin, false);
		const b2 = cache.markBroken(origin, false);
		assert.equal(b2, b1 * 2);
		cache.forgetRefused();
		assert.equal(cache.lookup(origin), null);
		cache.confirm(origin);
		assert.equal(cache.lookup(origin).port, 443);

		// Non-h3 Alt-Svc removes alt-svc entry but keeps dns entry.
		cache.learn(origin, 'cdn.example', ['h2=":443"']);
		assert.equal(cache.known(origin), false);
		cache.add(origin, {
			host: 'cdn.example',
			port: 443,
			expires: now + 5000,
			source: 'dns',
		});
		cache.learn(origin, 'cdn.example', ['h2=":443"']);
		assert.equal(cache.known(origin), true);

		// Entry expires once clock passes expires.
		now += 5000;
		assert.equal(cache.lookup(origin), null);
		assert.equal(cache.known(origin), false);

		// clear removes entry immediately.
		cache.learn(origin, 'cdn.example', ['h3=":443"; ma=60']);
		assert.equal(cache.known(origin), true);
		cache.learn(origin, 'cdn.example', ['clear']);
		assert.equal(cache.known(origin), false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('dnsHttps encodes queries/base64url and parses ServiceMode HTTPS answers', async () => {
	const { mod, dir } = await loadModules();
	try {
		assert.throws(() => mod.httpsQuery('a..b'), /bad DNS name/);
		assert.throws(
			() => mod.httpsQuery(`${'a'.repeat(64)}.example`),
			/bad DNS name/,
		);
		const q1 = mod.httpsQuery('a.example.');
		const q2 = mod.httpsQuery('a.example');
		assert.deepEqual(q1, q2);

		const utf8Query = mod.httpsQuery('é.example');
		assert.equal(utf8Query[12], 2);

		assert.equal(mod.base64url(new Uint8Array([0xfb, 0xff, 0xfe])), '-__-');
		assert.equal(mod.base64url(new Uint8Array([0x61])), 'YQ');

		assert.equal(mod.parseHttpsAnswer(new ArrayBuffer(4)), null);
		assert.equal(
			mod.parseHttpsAnswer(buildHttpsAnswer({ rcode: 3, alpn: 'h3' })),
			null,
		);
		assert.equal(
			mod.parseHttpsAnswer(buildHttpsAnswer({ priority: 0, alpn: 'h3' })),
			null,
		);
		assert.deepEqual(
			mod.parseHttpsAnswer(
				buildHttpsAnswer({ priority: 1, ttl: 120, alpn: 'h3', port: 8443 }),
			),
			{ h3: true, port: 8443, ttl: 120 },
		);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
