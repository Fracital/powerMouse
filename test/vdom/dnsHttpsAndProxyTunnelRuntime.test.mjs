import assert from 'node:assert/strict';
import test from 'node:test';
import {
	base64url,
	httpsQuery,
	parseHttpsAnswer,
} from '../../src/transport/http3/dnsHttps.ts';
import { parseProxyConfig } from '../../src/transport/proxyTunnel.ts';

function buildHttpsAnswer({
	rcode = 0,
	alpn = ['h3'],
	port = undefined,
	priority = 1,
} = {}) {
	const rdata = [];
	rdata.push((priority >> 8) & 0xff, priority & 0xff);
	rdata.push(0); // root target name (uncompressed)
	if (alpn !== undefined) {
		const alpnBytes = [];
		for (const id of alpn) {
			alpnBytes.push(id.length);
			for (let i = 0; i < id.length; i++) alpnBytes.push(id.charCodeAt(i));
		}
		rdata.push(0, 1, (alpnBytes.length >> 8) & 0xff, alpnBytes.length & 0xff);
		rdata.push(...alpnBytes);
	}
	if (port !== undefined) {
		rdata.push(0, 3, 0, 2, (port >> 8) & 0xff, port & 0xff);
	}
	const out = [
		0,
		0,
		0x81,
		0x80 | (rcode & 0x0f),
		0,
		0, // questions
		0,
		1, // answers
		0,
		0,
		0,
		0,
		0, // root answer name
		0,
		65, // TYPE HTTPS
		0,
		1, // CLASS IN
		0,
		0,
		0x01,
		0x2c, // TTL 300
		(rdata.length >> 8) & 0xff,
		rdata.length & 0xff,
		...rdata,
	];
	return new Uint8Array(out).buffer;
}

test('dnsHttps httpsQuery handles trailing dot and rejects empty labels', () => {
	const q1 = httpsQuery('example.com');
	const q2 = httpsQuery('example.com.');
	assert.deepEqual(q1, q2);
	assert.throws(() => httpsQuery(''), /bad DNS name/);
	assert.throws(() => httpsQuery('a..b'), /bad DNS name/);
	assert.throws(() => httpsQuery('.example.com'), /bad DNS name/);
});

test('dnsHttps base64url strips padding and replaces + and /', () => {
	assert.equal(base64url(new Uint8Array([0xfb, 0xff, 0xfe])), '-__-');
	assert.equal(base64url(new Uint8Array([0x01])), 'AQ');
});

test('dnsHttps parseHttpsAnswer ignores zero-length ALPN id and port 0', () => {
	const emptyAlpn = buildHttpsAnswer({ alpn: ['', 'h3'] });
	assert.deepEqual(parseHttpsAnswer(emptyAlpn), { h3: false, ttl: 300 });

	const portZero = buildHttpsAnswer({ alpn: ['h3'], port: 0 });
	assert.deepEqual(parseHttpsAnswer(portZero), { h3: true, ttl: 300 });

	const validPort = buildHttpsAnswer({ alpn: ['h3'], port: 8443 });
	assert.deepEqual(parseHttpsAnswer(validPort), {
		h3: true,
		port: 8443,
		ttl: 300,
	});
});

test('dnsHttps parseHttpsAnswer rejects truncated and non-zero rcode buffers', () => {
	assert.equal(parseHttpsAnswer(new ArrayBuffer(0)), null);
	assert.equal(parseHttpsAnswer(new ArrayBuffer(11)), null);
	assert.equal(parseHttpsAnswer(buildHttpsAnswer({ rcode: 3 })), null);
	assert.equal(parseHttpsAnswer(buildHttpsAnswer({ priority: 0 })), null);
});

test('proxyTunnel parseProxyConfig preserves malformed credential encoding and validates ports', () => {
	assert.equal(
		parseProxyConfig('socks5://%E0%A4%A:pw@127.0.0.1:1080').username,
		'%E0%A4%A',
	);
	assert.equal(
		parseProxyConfig('http://user:%ZZ@127.0.0.1:8080').password,
		'%ZZ',
	);
	assert.throws(() => parseProxyConfig('socks5://127.0.0.1:0'), RangeError);
	assert.throws(() => parseProxyConfig('socks5://127.0.0.1:70000'), TypeError);
});
