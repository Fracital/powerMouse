import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const mainSource = fs.readFileSync('demo/public/pm/main.js', 'utf8');
const pageBundleSource = fs.readFileSync('demo/pageBundle.js', 'utf8');

test('demo pm main.js chunks String.fromCharCode in toB64URL', () => {
	assert.ok(
		!mainSource.includes('btoa(String.fromCharCode(...new Uint8Array(bytes)))'),
		'expected unchunked String.fromCharCode spread to be removed from toB64URL',
	);
	assert.ok(
		mainSource.includes('arr.subarray(at, at + 0x8000)'),
		'expected 0x8000 chunked loop in toB64URL',
	);
});

test('demo pageBundle.js pushes filtered headers without spread', () => {
	assert.ok(
		!pageBundleSource.includes('docHeaders.push(...filtered);') &&
			pageBundleSource.includes(
				'for (const pair of filtered) docHeaders.push(pair);',
			),
		'expected loop push instead of spread in pageBundle.js',
	);
});
