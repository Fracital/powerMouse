import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRpId() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { mayUsePasskeys, relyingPartyOf } from './src/passkeys/rpId.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

function makeLookups(wellKnownImpl) {
	return {
		domainOf(host) {
			const parts = host.split('.');
			if (parts.length < 2) return null;
			return parts.slice(-2).join('.');
		},
		suffixOf(host) {
			const parts = host.split('.');
			if (parts.length < 2) return null;
			return parts[parts.length - 1];
		},
		wellKnown: wellKnownImpl,
	};
}

test('mayUsePasskeys allows https and loopback http origins and rejects plain http', async () => {
	const { mayUsePasskeys } = await loadRpId();

	assert.equal(mayUsePasskeys(new URL('https://example.com/')), true);
	assert.equal(mayUsePasskeys(new URL('http://localhost:8080/')), true);
	assert.equal(mayUsePasskeys(new URL('http://app.localhost/')), true);
	assert.equal(mayUsePasskeys(new URL('http://127.0.0.1:3000/')), true);
	assert.equal(mayUsePasskeys(new URL('http://[::1]:3000/')), true);

	assert.equal(mayUsePasskeys(new URL('http://example.com/')), false);
	assert.equal(mayUsePasskeys(new URL('http://192.168.1.1/')), false);
});

test('relyingPartyOf handles default, suffix, IP host INVALID_DOMAIN, and invalid claimed IDs', async () => {
	const { relyingPartyOf } = await loadRpId();
	let fetched = 0;
	const lookups = makeLookups(async () => {
		fetched++;
		return 'failed';
	});

	assert.deepEqual(
		await relyingPartyOf(
			new URL('https://app.example.com/'),
			undefined,
			lookups,
		),
		{ rpId: 'app.example.com' },
	);
	assert.deepEqual(
		await relyingPartyOf(
			new URL('https://app.example.com/'),
			'app.example.com',
			lookups,
		),
		{ rpId: 'app.example.com' },
	);
	assert.deepEqual(
		await relyingPartyOf(
			new URL('https://app.example.com/'),
			'example.com',
			lookups,
		),
		{ rpId: 'example.com' },
	);

	// IP origins fail immediately with INVALID_DOMAIN
	assert.deepEqual(
		await relyingPartyOf(
			new URL('http://127.0.0.1:8080/'),
			'localhost',
			lookups,
		),
		{ error: ['SecurityError', 'This is an invalid domain.'] },
	);
	assert.deepEqual(
		await relyingPartyOf(new URL('http://[::1]:8080/'), 'localhost', lookups),
		{ error: ['SecurityError', 'This is an invalid domain.'] },
	);

	// Malformed claimed IDs fail immediately without fetching well-known
	for (const bad of [
		'',
		'https://example.com',
		'example.com:443',
		'127.0.0.1',
	]) {
		const res = await relyingPartyOf(
			new URL('https://app.example.com/'),
			bad,
			lookups,
		);
		assert.equal(res.error[0], 'SecurityError');
		assert.match(res.error[1], /not a registrable domain suffix/);
	}
	assert.equal(fetched, 0);
});

test('relyingPartyOf enforces the 5-label WebAuthn Level 3 related-origins cap', async () => {
	const { relyingPartyOf } = await loadRpId();
	const body = JSON.stringify({
		origins: [
			'https://one.com',
			'https://sub.one.com',
			'https://two.com',
			'https://three.com',
			'https://four.com',
			'https://five.com',
			'https://six.com',
		],
	});
	const lookups = makeLookups(async () => ({ body }));

	// 5th distinct label is accepted (sub.one.com shares label "one")
	assert.deepEqual(
		await relyingPartyOf(new URL('https://five.com/'), 'rp.example', lookups),
		{ rpId: 'rp.example' },
	);

	// 6th distinct label is ignored and produces the limit warning message
	const sixth = await relyingPartyOf(
		new URL('https://six.com/'),
		'rp.example',
		lookups,
	);
	assert.equal(sixth.error[0], 'SecurityError');
	assert.match(sixth.error[1], /limit on the number of eTLD\+1 labels/);

	// Wrong content-type, invalid JSON, and failed fetches map to distinct messages
	const wrongType = await relyingPartyOf(
		new URL('https://six.com/'),
		'rp.example',
		makeLookups(async () => 'type'),
	);
	assert.match(wrongType.error[1], /wrong content-type/);

	const badJson = await relyingPartyOf(
		new URL('https://six.com/'),
		'rp.example',
		makeLookups(async () => ({ body: '{oops' })),
	);
	assert.match(badJson.error[1], /JSON parse error/);

	const fetchFail = await relyingPartyOf(
		new URL('https://six.com/'),
		'rp.example',
		makeLookups(async () => 'failed'),
	);
	assert.match(fetchFail.error[1], /attempt to fetch/);
});
