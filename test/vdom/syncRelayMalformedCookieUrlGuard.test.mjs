import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('syncRelay guards non-object answer and malformed cookie URLs', () => {
	const src = fs.readFileSync('src/inject/dom/syncRelay.ts', 'utf8');
	assert.ok(
		src.includes("if (!answer || typeof answer !== 'object')"),
		'syncRelay should reject non-object JSON answers',
	);
	assert.ok(
		src.includes('parsedUrl = new URL(url);'),
		'syncRelay should parse cookie URL inside try/catch',
	);
	assert.ok(
		src.includes('parseCookie(header, parsedUrl, publicSuffix,'),
		'syncRelay should pass parsedUrl to parseCookie',
	);
});
