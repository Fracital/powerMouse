import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('transport worker construct() rejects promise on invalid descriptor module URL', () => {
	const src = fs.readFileSync('src/transport/worker.ts', 'utf8');
	const m = src.match(
		/function construct\(descriptor: TransportModule\): Promise<ProxyTransport> \{[\s\S]*?\n\}/,
	);
	assert.ok(m, 'construct() function should exist');
	assert.match(
		m[0],
		/try\s*\{[\s\S]*new URL\(descriptor\.module,\s*location\.href\)\.href/,
	);
	assert.match(
		m[0],
		/catch\s*\(error\)\s*\{\s*return Promise\.reject\(error\);/,
	);
	assert.match(m[0], /module:\s*moduleUrl,/);
});
