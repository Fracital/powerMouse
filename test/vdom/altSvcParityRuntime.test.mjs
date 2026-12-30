import assert from 'node:assert/strict';
import test from 'node:test';
import { AltSvcCache, parseAltSvc } from '../../src/transport/http3/altSvc.ts';

test('altSvc parseAltSvc handles clear, malformed quotes, and invalid ports', () => {
	assert.equal(parseAltSvc('clear', 'example.com'), 'clear');
	assert.equal(parseAltSvc('  CLEAR  ', 'example.com'), 'clear');
	assert.equal(parseAltSvc('', 'example.com'), null);
	assert.equal(parseAltSvc('h3=":0"', 'example.com'), null);
	assert.equal(parseAltSvc('h3=":65536"', 'example.com'), null);
	assert.equal(parseAltSvc('h3=":abc"', 'example.com'), null);
	assert.equal(parseAltSvc('h3="other.example:443"', 'example.com'), null);
	assert.equal(parseAltSvc('h2=":443"', 'example.com'), null);
	assert.equal(parseAltSvc('h3%ZZ=":443"', 'example.com'), null);
});

test('altSvc parseAltSvc parses valid h3 alternatives and ma parameter', () => {
	assert.deepEqual(
		parseAltSvc('h3=":443"; ma=3600, h3="[::1]:8443"; ma=60', '::1'),
		[
			{ port: 443, maxAge: 3600 },
			{ port: 8443, maxAge: 60 },
		],
	);
	assert.deepEqual(parseAltSvc('h3=":443"; ma=-5', 'example.com'), [
		{ port: 443, maxAge: 86400 },
	]);
	assert.deepEqual(parseAltSvc('h3=":443"; ma="0"', 'example.com'), [
		{ port: 443, maxAge: 0 },
	]);
	assert.deepEqual(parseAltSvc('h3=":443"; ma="abc"', 'example.com'), [
		{ port: 443, maxAge: 86400 },
	]);
});

test('altSvc AltSvcCache expires entries and respects broken backoff', () => {
	let now = 1000;
	const cache = new AltSvcCache(() => now);
	const origin = 'https://example.com';

	cache.learn(origin, 'example.com', ['h3=":443"; ma=10']);
	assert.equal(cache.known(origin), true);
	assert.deepEqual(cache.lookup(origin), {
		host: 'example.com',
		port: 443,
		expires: 11000,
		source: 'alt-svc',
	});

	cache.markBroken(origin, true);
	assert.equal(cache.lookup(origin), null);
	assert.equal(cache.known(origin), true);
	cache.forgetRefused();
	assert.equal(cache.lookup(origin)?.port, 443);

	cache.learn(origin, 'example.com', ['clear']);
	assert.equal(cache.known(origin), false);
	assert.equal(cache.lookup(origin), null);

	cache.learn(origin, 'example.com', ['h3=":8443"; ma=1']);
	now = 2001;
	assert.equal(cache.lookup(origin), null);
	assert.equal(cache.known(origin), false);
});
