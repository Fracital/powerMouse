import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadDnsHttps() {
	const result = await esbuild.build({
		entryPoints: ['src/transport/http3/dnsHttps.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('httpsQuery validates labels and encodes trailing dots cleanly', async () => {
	const { httpsQuery, base64url } = await loadDnsHttps();
	const a = httpsQuery('example.com');
	const b = httpsQuery('example.com.');
	assert.deepEqual(a, b);
	assert.throws(() => httpsQuery(''), /bad DNS name/);
	assert.throws(() => httpsQuery('a..b'), /bad DNS name/);
	assert.throws(() => httpsQuery(`${'a'.repeat(64)}.com`), /bad DNS name/);

	const encoded = base64url(new Uint8Array([0xfb, 0xff, 0xfe]));
	assert.equal(encoded, '-__-');
	assert.equal(encoded.includes('='), false);
});

test('parseHttpsAnswer handles truncated, non-zero rcode, AliasMode, and ServiceMode packets', async () => {
	const { parseHttpsAnswer } = await loadDnsHttps();
	assert.equal(parseHttpsAnswer(new ArrayBuffer(0)), null);
	assert.equal(parseHttpsAnswer(new ArrayBuffer(11)), null);

	// Header with rcode=3 (NXDOMAIN).
	const nx = new Uint8Array(12);
	nx[3] = 0x03;
	assert.equal(parseHttpsAnswer(nx.buffer), null);

	// Valid ServiceMode HTTPS record with alpn="h3" and port=8443.
	const packet = new Uint8Array([
		// Header: 0 questions, 1 answer
		0, 0, 0x81, 0x80, 0, 0, 0, 1, 0, 0, 0, 0,
		// Answer name: root (0), type HTTPS (65), class IN (1), ttl (60)
		0, 0, 65, 0, 1, 0, 0, 0, 60,
		// RDLENGTH = 2 (priority) + 1 (target=root) + 7 (alpn=h3) + 6 (port=8443) = 16
		0,
		16,
		// Priority 1 (ServiceMode), target root
		0, 1, 0,
		// SvcParam alpn (key 1, len 3, "\x02h3")
		0, 1, 0, 3, 2, 0x68, 0x33,
		// SvcParam port (key 3, len 2, 8443 = 0x20fb)
		0, 3, 0, 2, 0x20, 0xfb,
	]);
	assert.deepEqual(parseHttpsAnswer(packet.buffer), {
		h3: true,
		ttl: 60,
		port: 8443,
	});

	// Priority 0 (AliasMode) returns null.
	const alias = packet.slice();
	alias[24] = 0;
	assert.equal(parseHttpsAnswer(alias.buffer), null);
});
