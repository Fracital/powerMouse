import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('VirtualCookieStore.set and Cookies export guard timestamps against +/-8.64e15', () => {
	const idbSrc = readFileSync('src/realm/mdnIndexedDbAndWorkers.ts', 'utf8');
	assert.match(
		idbSrc,
		/if \(Number\.isFinite\(ts\) && Math\.abs\(ts\) <= 8\.64e15\)/,
	);

	const cookiesSrc = readFileSync('src/server/Cookies.ts', 'utf8');
	assert.match(
		cookiesSrc,
		/cookie\.expires === undefined \|\|\s*!Number\.isFinite\(cookie\.expires\) \|\|\s*Math\.abs\(cookie\.expires\) > 8\.64e15/,
	);
});
