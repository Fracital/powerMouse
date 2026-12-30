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

function makeMemoryStorage() {
	const map = new Map();
	return {
		get length() {
			return map.size;
		},
		key: (i) => Array.from(map.keys())[i] ?? null,
		getItem: (k) => (map.has(k) ? map.get(k) : null),
		setItem: (k, v) => map.set(k, String(v)),
		removeItem: (k) => map.delete(k),
		clear: () => map.clear(),
	};
}

test('profile helpers validate ids, preserve bare hashes, and isolate store names', async () => {
	const {
		checkProfile,
		profileStoreName,
		profileOfName,
		profileOfScript,
		profileScriptURL,
		useProfile,
		realmProfile,
		releaseProfile,
	} = await loadModule('src/profile.ts');

	assert.equal(checkProfile(''), '');
	assert.equal(checkProfile(null), '');
	assert.equal(checkProfile(undefined), '');
	assert.equal(checkProfile('tor1'), 'tor1');
	assert.throws(() => checkProfile('BAD'), TypeError);
	assert.throws(() => checkProfile('1abc'), TypeError);
	assert.throws(() => checkProfile('a|b'), TypeError);
	assert.throws(() => checkProfile('a'.repeat(17)), TypeError);

	assert.equal(profileStoreName('cookies', ''), 'cookies');
	assert.equal(profileStoreName('cookies', 'tor'), 'cookies|tor');
	assert.equal(profileOfName('cookies'), '');
	assert.equal(profileOfName('cookies|tor'), 'tor');
	assert.equal(profileOfName('cookies|BAD'), '');

	assert.equal(profileOfScript(''), '');
	assert.equal(profileOfScript('?profile=tor'), 'tor');
	assert.equal(profileOfScript('?%70rofile=tor'), 'tor');
	assert.throws(() => profileOfScript('?profile=INVALID'), TypeError);

	const hashUrl = profileScriptURL(
		new URL('https://host.example/sw.js?abc123&profile=old'),
		'tor',
	);
	assert.equal(hashUrl.search, '?abc123&profile=tor');

	releaseProfile();
	assert.equal(useProfile('tor'), 'tor');
	assert.equal(realmProfile(), 'tor');
	assert.throws(() => useProfile('other'), /already opened profile/);
	releaseProfile();
	assert.equal(useProfile('other'), 'other');
	releaseProfile();
});

test('controller/profiles manages profileWorker queries and forgetProfile deletes only matching stores', async () => {
	const { profileWorker, serviceWorkerScript, forgetProfile } =
		await loadModule('src/controller/profiles.ts');

	assert.equal(profileWorker(''), '');
	assert.throws(() => profileWorker('INVALID'), TypeError);
	await assert.rejects(() => forgetProfile(''), /default profile/);

	const prevLocal = globalThis.localStorage;
	const prevSession = globalThis.sessionStorage;
	try {
		const ls = makeMemoryStorage();
		const ss = makeMemoryStorage();
		globalThis.localStorage = ls;
		globalThis.sessionStorage = ss;

		const q1 = profileWorker('tor');
		const q2 = profileWorker('tor');
		assert.equal(q1, q2);
		const params = new URLSearchParams(q1);
		assert.equal(params.get('profile'), 'tor');
		assert.match(params.get('worker'), /^[a-z0-9]{8,32}$/);

		// Corrupt stored worker name re-mints
		ls.setItem('stomp-profile-worker|tor', 'BAD!');
		const q3 = profileWorker('tor');
		assert.match(new URLSearchParams(q3).get('worker'), /^[a-z0-9]{8,32}$/);

		const swUrl = serviceWorkerScript(
			'https://host.example/stomp/',
			undefined,
			'tor',
		);
		assert.equal(swUrl.searchParams.get('profile'), 'tor');

		// Seed localStorage and sessionStorage with default, tor, and other profile keys
		ls.setItem('cookies', 'default');
		ls.setItem('cookies|tor', 'tor-val');
		ls.setItem('cookies|other', 'other-val');
		ss.setItem('tab|tor', 'tor-tab');
		ss.setItem('tab|other', 'other-tab');

		const forgotten = await forgetProfile('tor');
		// stomp-profile-worker|tor, cookies|tor, tab|tor
		assert.equal(forgotten.keys, 3);
		assert.equal(ls.getItem('cookies'), 'default');
		assert.equal(ls.getItem('cookies|other'), 'other-val');
		assert.equal(ls.getItem('cookies|tor'), null);
		assert.equal(ss.getItem('tab|tor'), null);
		assert.equal(ss.getItem('tab|other'), 'other-tab');
	} finally {
		if (prevLocal === undefined) delete globalThis.localStorage;
		else globalThis.localStorage = prevLocal;
		if (prevSession === undefined) delete globalThis.sessionStorage;
		else globalThis.sessionStorage = prevSession;
	}
});

test('controller/sites answerDecorate and decorateOver round-trip decorate and admit over MessageChannel', async () => {
	const { answerDecorate, decorateOver } = await loadModule(
		'src/controller/sites.ts',
	);

	const ch = new MessageChannel();
	answerDecorate(
		ch.port1,
		async (url, headers) => [...headers, ['x-host', url.hostname]],
		async (url, origin) =>
			url.protocol === 'https:' && origin === 'https://ok.example',
	);
	const client = decorateOver(ch.port2);

	const headers = await client.decorate(new URL('https://api.example/ws'), [
		['x-init', '1'],
	]);
	assert.deepEqual(headers, [
		['x-init', '1'],
		['x-host', 'api.example'],
	]);
	assert.equal(
		await client.admit(new URL('https://wt.example/'), 'https://ok.example'),
		true,
	);
	assert.equal(
		await client.admit(new URL('http://wt.example/'), 'https://ok.example'),
		false,
	);

	ch.port1.close();
	ch.port2.close();
});
