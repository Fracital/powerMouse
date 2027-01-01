import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('Cookies and Storage ordered POST builders avoid URL/searchParams allocation and preserve decoded params', () => {
	const cookiesSrc = readFileSync('src/inject/dom/modules/Cookies.ts', 'utf8');
	const storageSrc = readFileSync('src/inject/dom/modules/Storage.ts', 'utf8');

	assert.equal(
		cookiesSrc.includes('new URL(`${routedPrefix(client)}cookies/ordered`)'),
		false,
	);
	assert.equal(
		cookiesSrc.includes(
			'cookies/ordered?sender=${encodeURIComponent(this.#sender)}&seq=${seq}&base=${base}',
		),
		true,
	);
	assert.equal(
		storageSrc.includes('const url = `${routeOf(directory).href}${query}`;'),
		true,
	);

	// Differential parity via URLSearchParams decoding.
	const sender = 'doc-1/a+b c&d=e';
	const seq = 7;
	const base = 3;
	const cookieFast = `https://proxy.test/stomp/abc/cookies/ordered?sender=${encodeURIComponent(sender)}&seq=${seq}&base=${base}`;
	const cookieRef = new URL('https://proxy.test/stomp/abc/cookies/ordered');
	cookieRef.searchParams.set('sender', sender);
	cookieRef.searchParams.set('seq', String(seq));
	cookieRef.searchParams.set('base', String(base));
	const fastParsed = new URL(cookieFast).searchParams;
	const refParsed = cookieRef.searchParams;
	for (const k of ['sender', 'seq', 'base']) {
		assert.equal(fastParsed.get(k), refParsed.get(k));
	}

	const op = { name: 'setItem', sender, seq: '12', key: 'my key/1?a=b&c=d' };
	let query = '';
	for (const name in op) {
		query += query ? '&' : '?';
		query += `${encodeURIComponent(name)}=${encodeURIComponent(op[name])}`;
	}
	const storageFast = new URL(
		`https://proxy.test/stomp/abc/storage/ordered${query}`,
	).searchParams;
	for (const k of Object.keys(op)) {
		assert.equal(storageFast.get(k), op[k]);
	}
});
