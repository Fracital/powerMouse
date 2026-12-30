import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('demo/public/error.html guards titles lookup against prototype keys', () => {
	const html = fs.readFileSync('demo/public/error.html', 'utf8');
	assert.match(html, /Object\.hasOwn\(titles,\s*info\.kind\)/);
});
