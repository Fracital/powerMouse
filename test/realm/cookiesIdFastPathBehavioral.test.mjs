import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);

async function loadCookies() {
	const res = await esbuild.build({
		entryPoints: ['src/server/Cookies.ts'],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', res.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

const publicSuffix = (host) => host.split('.').slice(-1).join('.');

function expectedId(domain, path, name, partitioned, partitionKey) {
	const id = `${JSON.stringify(domain)}@@${JSON.stringify(path)}@@${JSON.stringify(name)}`;
	if (!partitioned) return id;
	return partitionKey === undefined
		? `${id}@@partitioned`
		: `${id}@@partitioned@@${JSON.stringify(partitionKey)}`;
}

test('parseCookie and storeCookie preserve exact cookieID format across plain, partitioned, and escaped inputs', async () => {
	const { parseCookie, storeCookie } = await loadCookies();
	const url = new URL('https://sub.example.com/api/v1/items');
	const now = 1_700_000_000_000;

	const plain = parseCookie('session=abc; Path=/api', url, publicSuffix, {
		now,
	});
	assert.ok(plain !== null);
	assert.equal(
		plain.id,
		expectedId('sub.example.com', '/api', 'session', false, undefined),
	);

	const partUndef = parseCookie(
		'csrf=123; Secure; Path=/api; Partitioned',
		url,
		publicSuffix,
		{ now },
	);
	assert.ok(partUndef !== null);
	assert.equal(
		partUndef.id,
		expectedId('sub.example.com', '/api', 'csrf', true, undefined),
	);

	const partKey = parseCookie(
		'sid=xyz; Secure; Path=/; Partitioned',
		url,
		publicSuffix,
		{ now, partitionKey: 'https://top.example' },
	);
	assert.ok(partKey !== null);
	assert.equal(
		partKey.id,
		expectedId('sub.example.com', '/', 'sid', true, 'https://top.example'),
	);

	// Characters requiring JSON.stringify escaping (quote, backslash, control char, surrogate).
	const escapedKey = 'https://top.example/"a\\b\n\ud800';
	const partEscaped = parseCookie(
		'esc=1; Secure; Path=/; Partitioned',
		url,
		publicSuffix,
		{ now, partitionKey: escapedKey },
	);
	assert.ok(partEscaped !== null);
	assert.equal(
		partEscaped.id,
		expectedId('sub.example.com', '/', 'esc', true, escapedKey),
	);

	const stored = storeCookie(
		{
			name: 'pref',
			value: 'dark',
			domain: null,
			path: '/app',
			expires: now + 60_000,
			sameSite: 'none',
			partitioned: true,
		},
		url,
		publicSuffix,
		now,
		'https://top.example',
	);
	assert.ok(stored !== null);
	assert.equal(
		stored.id,
		expectedId('sub.example.com', '/app', 'pref', true, 'https://top.example'),
	);

	const storedEsc = storeCookie(
		{
			name: 'k"\\1',
			value: 'v',
			domain: null,
			path: '/p\\q',
			expires: now + 60_000,
			sameSite: 'lax',
			partitioned: false,
		},
		url,
		publicSuffix,
		now,
	);
	assert.ok(storedEsc !== null);
	assert.equal(
		storedEsc.id,
		expectedId('sub.example.com', '/p\\q', 'k"\\1', false, undefined),
	);
});
