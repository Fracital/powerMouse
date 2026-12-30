import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('demo/server.js parses ports with radix 10 and bounds them to 1..65535', () => {
	const src = fs.readFileSync('demo/server.js', 'utf8');
	assert.ok(
		!src.includes('parseInt(text)'),
		'demo/server.js must pass radix 10 to parseInt(text)',
	);
	assert.ok(
		src.includes("let port = parseInt(process.env.PORT || '', 10);"),
		'demo/server.js must pass radix 10 to PORT parseInt',
	);
	assert.ok(
		src.includes('if (!Number.isFinite(port) || port < 1 || port > 65535)'),
		'demo/server.js must bound PORT to 1..65535',
	);
});
