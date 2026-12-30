import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAltSvc } from '../../src/transport/http3/altSvc.ts';

test('parseAltSvc requires pure ASCII digits for ma parameter per RFC 7838', () => {
	assert.deepEqual(parseAltSvc('h3=":443"; ma=3600', 'example.com'), [
		{ port: 443, maxAge: 3600 },
	]);
	assert.deepEqual(parseAltSvc('h3=":443"; ma="120"', 'example.com'), [
		{ port: 443, maxAge: 120 },
	]);
	assert.deepEqual(parseAltSvc('h3=":443"; ma=""', 'example.com'), [
		{ port: 443, maxAge: 86400 },
	]);
	assert.deepEqual(parseAltSvc('h3=":443"; ma=   ', 'example.com'), [
		{ port: 443, maxAge: 86400 },
	]);
	assert.deepEqual(parseAltSvc('h3=":443"; ma=0x10', 'example.com'), [
		{ port: 443, maxAge: 86400 },
	]);
	assert.deepEqual(parseAltSvc('h3=":443"; ma=1e3', 'example.com'), [
		{ port: 443, maxAge: 86400 },
	]);
	assert.deepEqual(parseAltSvc('h3=":443"; ma=-5', 'example.com'), [
		{ port: 443, maxAge: 86400 },
	]);
	assert.deepEqual(parseAltSvc('h3=":443"; ma=12.5', 'example.com'), [
		{ port: 443, maxAge: 86400 },
	]);
});
