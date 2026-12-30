import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule(entryPoint) {
	const result = await build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('altSvc parses Alt-Svc headers, rejects malformed/foreign entries, and manages AltSvcCache backoff', async () => {
	const { parseAltSvc, AltSvcCache } = await loadModule(
		'src/transport/http3/altSvc.ts',
	);

	assert.equal(parseAltSvc('clear', 'example.com'), 'clear');
	assert.equal(parseAltSvc('  CLEAR ', 'example.com'), 'clear');
	assert.deepEqual(
		parseAltSvc('h3=":443"; ma=3600, h3-29=":443"', 'example.com'),
		[{ port: 443, maxAge: 3600 }],
	);
	assert.deepEqual(parseAltSvc('h3="EXAMPLE.COM:8443"', 'example.com'), [
		{ port: 8443, maxAge: 86400 },
	]);
	// Foreign host, draft, invalid ports, bad percent-escape, invalid ma
	assert.equal(parseAltSvc('h3="evil.example:443"', 'example.com'), null);
	assert.equal(parseAltSvc('h3-29=":443"', 'example.com'), null);
	assert.equal(parseAltSvc('h3=":0"', 'example.com'), null);
	assert.equal(parseAltSvc('h3=":65536"', 'example.com'), null);
	assert.equal(parseAltSvc('h3=":abc"', 'example.com'), null);
	assert.equal(parseAltSvc('h%ZZ=":443"', 'example.com'), null);
	assert.deepEqual(parseAltSvc('h3=":443"; ma=-5', 'example.com'), [
		{ port: 443, maxAge: 86400 },
	]);
	assert.deepEqual(parseAltSvc('h%33=":443"; ma=120', 'example.com'), [
		{ port: 443, maxAge: 120 },
	]);

	// AltSvcCache expiry, clear, backoff, and forgetRefused
	let now = 1_000_000;
	const cache = new AltSvcCache(() => now);
	const origin = 'https://example.com';

	cache.learn(origin, 'example.com', ['h3=":443"; ma=60']);
	assert.equal(cache.known(origin), true);
	assert.equal(cache.lookup(origin)?.port, 443);

	// Does not let a shorter dns entry replace a fresher alt-svc entry
	cache.add(origin, {
		host: 'example.com',
		port: 8443,
		expires: now + 10_000,
		source: 'dns',
	});
	assert.equal(cache.lookup(origin)?.port, 443);

	// Backoff doubles on consecutive failures and forgets refused only
	const d1 = cache.markBroken(origin, true);
	const d2 = cache.markBroken(origin, true);
	assert.equal(d1, 5 * 60 * 1000);
	assert.equal(d2, 10 * 60 * 1000);
	assert.equal(cache.lookup(origin), null);
	assert.equal(cache.known(origin), true);
	cache.forgetRefused();
	assert.equal(cache.lookup(origin)?.port, 443);

	// Non-refused failure is not cleared by forgetRefused, only by confirm
	cache.markBroken(origin, false);
	cache.forgetRefused();
	assert.equal(cache.lookup(origin), null);
	cache.confirm(origin);
	assert.equal(cache.lookup(origin)?.port, 443);

	// Expiry removes entry
	now += 61_000;
	assert.equal(cache.lookup(origin), null);
	assert.equal(cache.known(origin), false);

	// Clear deletes entry
	cache.learn(origin, 'example.com', ['h3=":443"; ma=60']);
	cache.learn(origin, 'example.com', ['clear']);
	assert.equal(cache.entries().length, 0);
});

test('dnsHttps encodes base64url and wire HTTPS queries and parses ServiceMode answers', async () => {
	const { base64url, httpsQuery, parseHttpsAnswer } = await loadModule(
		'src/transport/http3/dnsHttps.ts',
	);

	assert.equal(base64url(new Uint8Array([0xfb, 0xff, 0xfe])), '-__-');
	assert.equal(base64url(new Uint8Array([1])), 'AQ');

	const query = httpsQuery('example.com.');
	// id=0, RD=1, QDCOUNT=1
	assert.deepEqual(Array.from(query.subarray(0, 6)), [0, 0, 1, 0, 0, 1]);
	// QTYPE=65 (HTTPS), QCLASS=1 (IN)
	assert.deepEqual(Array.from(query.subarray(query.length - 4)), [0, 65, 0, 1]);

	assert.throws(() => httpsQuery('bad..example'), /bad DNS name/);
	assert.throws(() => httpsQuery(`${'a'.repeat(64)}.example`), /bad DNS name/);

	// Truncated and non-zero RCODE return null
	assert.equal(parseHttpsAnswer(new ArrayBuffer(4)), null);
	const nxDomain = new Uint8Array(12);
	nxDomain[3] = 3;
	assert.equal(parseHttpsAnswer(nxDomain.buffer), null);

	// Build a minimal DNS answer with ServiceMode HTTPS record: priority=1, target=., alpn=h3, port=8443
	const rdata = new Uint8Array([
		0,
		1, // priority = 1
		0, // target = root "."
		0,
		1,
		0,
		3,
		2,
		0x68,
		0x33, // KEY_ALPN len=3 ["h3"]
		0,
		3,
		0,
		2,
		0x20,
		0xfb, // KEY_PORT len=2 (8443)
	]);
	const qSection = query.subarray(12);
	const ans = new Uint8Array(12 + qSection.length + 2 + 10 + rdata.length);
	ans[7] = 1; // ANCOUNT=1
	ans[5] = 1; // QDCOUNT=1
	ans.set(qSection, 12);
	let off = 12 + qSection.length;
	ans[off++] = 0xc0; // compressed pointer to offset 12
	ans[off++] = 12;
	ans[off++] = 0; // TYPE_HTTPS = 65
	ans[off++] = 65;
	ans[off++] = 0; // CLASS IN = 1
	ans[off++] = 1;
	new DataView(ans.buffer).setUint32(off, 300, false); // TTL=300
	off += 4;
	new DataView(ans.buffer).setUint16(off, rdata.length, false);
	off += 2;
	ans.set(rdata, off);

	assert.deepEqual(parseHttpsAnswer(ans.buffer), {
		h3: true,
		port: 8443,
		ttl: 300,
	});

	// AliasMode (priority=0) is skipped -> returns null
	ans[off + 1] = 0;
	assert.equal(parseHttpsAnswer(ans.buffer), null);
});
