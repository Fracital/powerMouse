import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('Fetch MessageEvent.origin getter guards new URL(url)', () => {
	const src = readFileSync(
		new URL('../../src/inject/modules/Fetch.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		src,
		/if \(url === undefined\) return origin;[\s\S]*?try \{\s*return new URL\(url\)\.origin;\s*\} catch \{\s*return origin;\s*\}/,
	);
});
