import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('demo/syncRelay.js removes abort listener after current.ready settles', () => {
	const src = fs.readFileSync('demo/syncRelay.js', 'utf8');
	const start = src.indexOf('const current = connection;');
	assert.notEqual(start, -1);
	const body = src.slice(start, start + 360);
	assert.match(body, /signal\.addEventListener\('abort', onAbort/);
	assert.match(body, /signal\.removeEventListener\('abort', onAbort\)/);
});
