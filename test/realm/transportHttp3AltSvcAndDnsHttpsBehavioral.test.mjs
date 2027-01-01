import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

function loadTs(relPath) {
	const result = esbuild.buildSync({
		entryPoints: [path.join(root, relPath)],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', result.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('altSvc parseAltSvc and AltSvcCache handle h3 filtering, expiry, and broken backoff', () => {
	const { AltSvcCache, parseAltSvc } = loadTs('src/transport/http3/altSvc.ts');

	assert.equal(parseAltSvc('clear', 'example.com'), 'clear');
	assert.equal(parseAltSvc('  CLEAR  ', 'example.com'), 'clear');
	assert.deepEqual(
		parseAltSvc(
			'h3-29=":443", h3=":8443"; ma=120, h3="evil.com:443"',
			'example.com',
		),
		[{ port: 8443, maxAge: 120 }],
	);
	assert.deepEqual(
		parseAltSvc('h3="example.com:443"; ma="60"', 'EXAMPLE.COM'),
		[{ port: 443, maxAge: 60 }],
	);
	assert.deepEqual(parseAltSvc('h3="[::1]:443"', '[::1]'), [
		{ port: 443, maxAge: 86400 },
	]);
	assert.equal(parseAltSvc('h3=":0"', 'example.com'), null);
	assert.equal(parseAltSvc('h3=":70000"', 'example.com'), null);
	assert.equal(parseAltSvc('h3="other.test:443"', 'example.com'), null);
	assert.equal(parseAltSvc('h2=":443"', 'example.com'), null);

	let now = 1000;
	const cache = new AltSvcCache(() => now);
	const origin = 'https://example.com';

	cache.learn(origin, 'example.com', ['h3=":443"; ma=10']);
	assert.equal(cache.known(origin), true);
	assert.equal(cache.lookup(origin)?.port, 443);

	const delay1 = cache.markBroken(origin, true);
	assert.equal(delay1, 5 * 60 * 1000);
	assert.equal(cache.lookup(origin), null);
	assert.equal(cache.known(origin), true);

	cache.forgetRefused();
	assert.equal(cache.lookup(origin)?.port, 443);

	const d1 = cache.markBroken(origin, false);
	const d2 = cache.markBroken(origin, false);
	assert.equal(d2, d1 * 2);
	cache.forgetRefused();
	assert.equal(cache.lookup(origin), null);

	now += 20_000;
	assert.equal(cache.known(origin), false);

	cache.learn(origin, 'example.com', ['h3=":443"; ma=60']);
	cache.learn(origin, 'example.com', ['clear']);
	assert.equal(cache.lookup(origin), null);
});

test('dnsHttps httpsQuery, base64url, and parseHttpsAnswer round-trip', () => {
	const { base64url, httpsQuery, parseHttpsAnswer } = loadTs(
		'src/transport/http3/dnsHttps.ts',
	);

	const q = httpsQuery('example.com.');
	assert.equal(q[0], 0);
	assert.equal(q[1], 0);
	assert.equal(q[q.length - 4], 0);
	assert.equal(q[q.length - 3], 65);
	assert.equal(q[q.length - 2], 0);
	assert.equal(q[q.length - 1], 1);
	assert.throws(() => httpsQuery('bad..name'), /bad DNS name/);
	assert.throws(() => httpsQuery(''), /bad DNS name/);

	assert.equal(base64url(new Uint8Array([0xfb, 0xff, 0xfe])), '-__-');

	const buildAnswer = ({
		rcode = 0,
		priority = 1,
		alpn = ['h2', 'h3'],
		port,
	}) => {
		const alpnBytes = [];
		for (const proto of alpn) {
			alpnBytes.push(proto.length);
			for (const ch of proto) alpnBytes.push(ch.charCodeAt(0));
		}
		const rdata = [
			(priority >> 8) & 0xff,
			priority & 0xff,
			0,
			0,
			1,
			(alpnBytes.length >> 8) & 0xff,
			alpnBytes.length & 0xff,
			...alpnBytes,
		];
		if (port !== undefined) {
			rdata.push(0, 3, 0, 2, (port >> 8) & 0xff, port & 0xff);
		}
		const msg = [
			0,
			0,
			0x81,
			0x80 | rcode,
			0,
			1,
			0,
			1,
			0,
			0,
			0,
			0,
			7,
			...'example'.split('').map((c) => c.charCodeAt(0)),
			3,
			...'com'.split('').map((c) => c.charCodeAt(0)),
			0,
			0,
			65,
			0,
			1,
			0xc0,
			0x0c,
			0,
			65,
			0,
			1,
			0,
			0,
			1,
			44,
			(rdata.length >> 8) & 0xff,
			rdata.length & 0xff,
			...rdata,
		];
		return new Uint8Array(msg).buffer;
	};

	assert.deepEqual(parseHttpsAnswer(buildAnswer({ port: 8443 })), {
		h3: true,
		port: 8443,
		ttl: 300,
	});
	assert.deepEqual(parseHttpsAnswer(buildAnswer({ alpn: ['h2'] })), {
		h3: false,
		ttl: 300,
	});
	assert.equal(parseHttpsAnswer(buildAnswer({ priority: 0 })), null);
	assert.equal(parseHttpsAnswer(buildAnswer({ rcode: 3 })), null);
	assert.equal(parseHttpsAnswer(new ArrayBuffer(4)), null);
});
