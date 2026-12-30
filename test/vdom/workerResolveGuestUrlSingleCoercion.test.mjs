import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('WorkerPlatformApis resolveGuestUrl coerces input only once', () => {
	const src = fs.readFileSync('src/vdom/WorkerPlatformApis.ts', 'utf8');
	const match = src.match(/function resolveGuestUrl\(u\)\{[^`]+/);
	assert.ok(match, 'resolveGuestUrl helper should exist');
	assert.ok(
		!match[0].includes('catch(_){return String(u);}'),
		'resolveGuestUrl must not coerce u a second time in catch',
	);
	const fn = new Function('baseUrl', `return (${match[0]});`)(
		'https://example.com/',
	);
	let calls = 0;
	const input = {
		toString() {
			calls++;
			return calls === 1 ? 'http://[::1' : 'https://other.invalid/';
		},
	};
	const out = fn(input);
	assert.equal(calls, 1);
	assert.equal(out, 'http://[::1');
});
