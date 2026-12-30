import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('demo/public/pm/main.js', 'utf8');

test('demo pm main.js fromB64URL restores base64 padding', () => {
	assert.ok(
		source.includes('const pad = std.length % 4;') &&
			source.includes("const padded = pad ? std + '='.repeat(4 - pad) : std;"),
		'expected explicit base64 padding restoration in fromB64URL()',
	);
});
