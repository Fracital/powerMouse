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
		getItem: (k) => (map.has(k) ? map.get(k) : null),
		setItem: (k, v) => map.set(k, String(v)),
		removeItem: (k) => map.delete(k),
		clear: () => map.clear(),
		_map: map,
	};
}

test('controller/id validates ids, persists/re-mints fingerprintSeed and keptHelperNames, and handles missing locks/storage', async () => {
	const {
		ID_PATTERN,
		controllerId,
		fingerprintSeed,
		keptHelperNames,
		keptControllerId,
		releaseControllerId,
		forgetControllerIds,
	} = await loadModule('src/controller/id.ts');

	assert.equal(controllerId('abc_DEF-123'), 'abc_DEF-123');
	assert.ok(ID_PATTERN.test('k7qx2m'));
	assert.throws(() => controllerId(''), TypeError);
	assert.throws(() => controllerId('a'.repeat(33)), TypeError);
	assert.throws(() => controllerId('bad/id'), TypeError);
	assert.throws(() => controllerId('bad id'), TypeError);
	assert.throws(() => controllerId(123), TypeError);

	// Fallback when localStorage / navigator.locks are absent
	const prevLocal = globalThis.localStorage;
	const prevSession = globalThis.sessionStorage;
	try {
		delete globalThis.localStorage;
		delete globalThis.sessionStorage;
		const noStorageSeed = fingerprintSeed();
		assert.ok(
			Number.isInteger(noStorageSeed) &&
				noStorageSeed >= 0 &&
				noStorageSeed <= 0xffffffff,
		);
		const noStorageId = await keptControllerId();
		assert.ok(ID_PATTERN.test(noStorageId));
		releaseControllerId(noStorageId);
		releaseControllerId(noStorageId);

		// With localStorage stubbed: persist & reuse seed and helper names
		const ls = makeMemoryStorage();
		const ss = makeMemoryStorage();
		globalThis.localStorage = ls;
		globalThis.sessionStorage = ss;

		const s1 = fingerprintSeed();
		const s2 = fingerprintSeed();
		assert.equal(s1, s2);

		// Corrupt stored seed re-mints cleanly
		ls.setItem('anti-fp-seed', '99999999999');
		const s3 = fingerprintSeed();
		assert.ok(Number.isInteger(s3) && s3 >= 0 && s3 <= 0xffffffff);

		const n1 = keptHelperNames();
		assert.ok(n1.access.startsWith('$'));
		assert.ok(n1.globalProxy.startsWith('$'));
		assert.ok(n1.globalName.startsWith('$'));
		assert.notEqual(n1.access, n1.globalProxy);
		assert.deepEqual(keptHelperNames(), n1);

		// Collision with taken set triggers re-mint
		const n2 = keptHelperNames([n1.access]);
		assert.notEqual(n2.access, n1.access);

		await forgetControllerIds();
		assert.equal(ls.getItem('anti-fp-seed'), null);
		assert.equal(ls.getItem('kept-names'), null);
		assert.equal(ls.getItem('kept-tab-ids'), null);
	} finally {
		if (prevLocal === undefined) delete globalThis.localStorage;
		else globalThis.localStorage = prevLocal;
		if (prevSession === undefined) delete globalThis.sessionStorage;
		else globalThis.sessionStorage = prevSession;
	}
});

test('controller/suggest parses OpenSearch/DDG answers, bounds query/size/redirects, and honors abort signals', async () => {
	const { parseSuggestions, suggestUrl, untilAborted, suggestThrough } =
		await loadModule('src/controller/suggest.ts');

	// parseSuggestions
	assert.deepEqual(
		parseSuggestions(
			['test', ['Test', '  test  alpha ', 'TEST ALPHA', 'beta', 'gamma']],
			'test',
			2,
		),
		['test alpha', 'beta'],
	);
	assert.deepEqual(
		parseSuggestions(
			[{ phrase: 'one' }, { phrase: 'two' }, { phrase: 'query' }],
			'query',
			8,
		),
		['one', 'two'],
	);
	assert.deepEqual(parseSuggestions(['q', ['a']], 'q', 0), []);
	assert.deepEqual(parseSuggestions({ bad: true }, 'q', 8), []);

	// suggestUrl
	assert.equal(
		suggestUrl('hello world', {
			endpoint: 'https://search.example/s?q=%s',
		}).href,
		'https://search.example/s?q=hello%20world',
	);
	assert.throws(
		() => suggestUrl('x', { endpoint: 'ftp://bad.example/?q=%s' }),
		TypeError,
	);
	assert.throws(
		() => suggestUrl('x', { endpoint: 'https://bad.example/no-placeholder' }),
		TypeError,
	);

	// untilAborted
	const acDone = new AbortController();
	acDone.abort(new Error('pre-aborted'));
	await assert.rejects(
		() => untilAborted(Promise.resolve('ok'), acDone.signal),
		/pre-aborted/,
	);
	const acMid = new AbortController();
	const midPromise = untilAborted(new Promise(() => {}), acMid.signal);
	acMid.abort(new Error('mid-abort'));
	await assert.rejects(() => midPromise, /mid-abort/);

	// suggestThrough: empty query & already-aborted signal skip transport
	let calls = 0;
	let lastUrl = '';
	const transport = {
		ready: true,
		fieldSupport: {},
		async init() {},
		async request(url) {
			calls++;
			lastUrl = url.href;
			if (url.pathname === '/redir') {
				return {
					status: 302,
					statusText: 'Found',
					headers: [['location', 'https://search.example/final']],
					body: null,
				};
			}
			if (url.pathname === '/huge') {
				return {
					status: 200,
					statusText: 'OK',
					headers: [['content-length', String(512 * 1024)]],
					body: null,
				};
			}
			if (url.pathname === '/err') {
				let cancelled = false;
				return {
					status: 500,
					statusText: 'Err',
					headers: [],
					body: new ReadableStream({
						cancel() {
							cancelled = true;
						},
					}),
					_cancelled: () => cancelled,
				};
			}
			return {
				status: 200,
				statusText: 'OK',
				headers: [['content-type', 'application/json; charset=utf-8']],
				body: `)]}'\n${JSON.stringify(['q', ['alpha', 'beta']])}`,
			};
		},
		connect() {
			throw new Error('unused');
		},
	};

	assert.deepEqual(await suggestThrough(transport, '   '), []);
	assert.equal(calls, 0);

	await assert.rejects(
		() =>
			suggestThrough(transport, 'abc', {
				endpoint: 'https://search.example/ok?q=%s',
				signal: acDone.signal,
			}),
		/pre-aborted/,
	);
	assert.equal(calls, 0);

	// Long query clamped to 200 chars, XSSI prefix stripped
	const longQuery = 'a'.repeat(250);
	const got = await suggestThrough(transport, longQuery, {
		endpoint: 'https://search.example/ok?q=%s',
	});
	assert.deepEqual(got, ['alpha', 'beta']);
	assert.equal(new URL(lastUrl).searchParams.get('q').length, 200);

	// Redirect followed
	const redirGot = await suggestThrough(transport, 'q', {
		endpoint: 'https://search.example/redir?q=%s',
	});
	assert.deepEqual(redirGot, ['alpha', 'beta']);

	// Oversized Content-Length returns []
	assert.deepEqual(
		await suggestThrough(transport, 'q', {
			endpoint: 'https://search.example/huge?q=%s',
		}),
		[],
	);

	// Non-2xx status rejects
	await assert.rejects(
		() =>
			suggestThrough(transport, 'q', {
				endpoint: 'https://search.example/err?q=%s',
			}),
		/answered 500/,
	);
});

test('controller/history bounds tellAcross and resolves framePath safely', async () => {
	const { tellAcross, framePath, clientView } = await loadModule(
		'src/controller/history.ts',
	);

	const fakeWin = {
		$c: {
			historyAcross: 9,
			url: { url: new URL('https://site.example/p') },
			historyActivation: {
				start: false,
				activated: () => true,
				token: 't-1',
			},
		},
	};
	tellAcross(fakeWin, '$c', -10);
	assert.equal(fakeWin.$c.historyAcross, 0);
	tellAcross(fakeWin, '$c', 7.8);
	assert.equal(fakeWin.$c.historyAcross, 7);
	assert.deepEqual(clientView(fakeWin, '$c'), {
		origin: 'https://site.example',
		activatedAtStart: false,
		activated: true,
		token: 't-1',
	});

	const child = {};
	const top = { length: 1, 0: child };
	assert.deepEqual(framePath(top, top), []);
	// In Node without window.parent getter, framePath returns null safely
	assert.equal(framePath(top, child), null);
	assert.equal(framePath(top, {}), null);
});
