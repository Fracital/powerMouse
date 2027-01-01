import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRpId() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/passkeys/rpId.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

function makeLookups(wellKnown) {
	const suffixOf = (host) => {
		const parts = host.split('.');
		if (parts.length < 2) return null;
		return parts.at(-1);
	};
	const domainOf = (host) => {
		if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.startsWith('[')) return null;
		const parts = host.split('.');
		if (parts.length < 2) return null;
		return parts.slice(-2).join('.');
	};
	return {
		suffixOf,
		domainOf,
		wellKnown: wellKnown ?? (async () => 'failed'),
	};
}

test('mayUsePasskeys allows https and loopback http origins only', async () => {
	const { mayUsePasskeys } = await loadRpId();

	assert.equal(mayUsePasskeys(new URL('https://example.com/')), true);
	assert.equal(mayUsePasskeys(new URL('http://localhost:3000/')), true);
	assert.equal(mayUsePasskeys(new URL('http://a.localhost/')), true);
	assert.equal(mayUsePasskeys(new URL('http://127.0.0.1/')), true);
	assert.equal(mayUsePasskeys(new URL('http://[::1]:8080/')), true);
	assert.equal(mayUsePasskeys(new URL('http://example.com/')), false);
	assert.equal(mayUsePasskeys(new URL('ftp://example.com/')), false);
});

test('relyingPartyOf validates defaults, suffixes, public suffixes, IPs, ports, and related origins 5-label cap', async () => {
	const { relyingPartyOf } = await loadRpId();
	const origin = new URL('https://sub.example.com/');

	// Default RP ID is origin hostname.
	assert.deepEqual(await relyingPartyOf(origin, undefined, makeLookups()), {
		rpId: 'sub.example.com',
	});

	// Exact host and registrable suffix succeed.
	assert.deepEqual(await relyingPartyOf(origin, 'example.com', makeLookups()), {
		rpId: 'example.com',
	});

	// Public suffix, IPv4, IPv6, and port are refused with SecurityError.
	const suffixRes = await relyingPartyOf(origin, 'com', makeLookups());
	assert.equal(suffixRes.error?.[0], 'SecurityError');

	const ipv4Res = await relyingPartyOf(
		new URL('https://127.0.0.1/'),
		'127.0.0.1',
		makeLookups(),
	);
	assert.equal(ipv4Res.error?.[0], 'SecurityError');

	const ipv4Mismatch = await relyingPartyOf(origin, '1.2.3.4', makeLookups());
	assert.equal(ipv4Mismatch.error?.[0], 'SecurityError');

	const portRes = await relyingPartyOf(
		origin,
		'example.com:443',
		makeLookups(),
	);
	assert.equal(portRes.error?.[0], 'SecurityError');

	// Related origins accepts listed caller within 5 distinct labels.
	const okLookups = makeLookups(async () => ({
		body: JSON.stringify({
			origins: [
				'https://one.com',
				'https://two.com',
				'https://three.com',
				'https://four.com',
				'https://sub.example.com',
			],
		}),
	}));
	assert.deepEqual(await relyingPartyOf(origin, 'partner.org', okLookups), {
		rpId: 'partner.org',
	});

	// Sixth distinct label is ignored and produces the LABELS_FULL SecurityError.
	const fullLookups = makeLookups(async () => ({
		body: JSON.stringify({
			origins: [
				'https://one.com',
				'https://two.com',
				'https://three.com',
				'https://four.com',
				'https://five.com',
				'https://sub.example.com',
			],
		}),
	}));
	const fullRes = await relyingPartyOf(origin, 'partner.org', fullLookups);
	assert.equal(fullRes.error?.[0], 'SecurityError');
	assert.match(fullRes.error?.[1] ?? '', /eTLD\+1 labels/);
});
