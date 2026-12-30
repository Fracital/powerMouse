import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('justCallStomp go() rejects promise on invalid URL instead of throwing synchronously', () => {
	const src = fs.readFileSync('src/controller/justCallStomp.ts', 'utf8');
	const m = src.match(/go\(url: string\): Promise<void> \{[\s\S]*?\n\t\}/);
	assert.ok(m, 'go() method should exist');
	assert.match(m[0], /try\s*\{[\s\S]*new URL\(url\)\.href/);
	assert.match(
		m[0],
		/catch\s*\(error\)\s*\{\s*return Promise\.reject\(error\);/,
	);
	assert.match(
		m[0],
		/return this\.#load\(href,\s*\{\s*type:\s*'navigate'\s*\}\);/,
	);
});
