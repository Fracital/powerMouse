import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('DocumentClient guards new URL(named) for decoded refusal markers', () => {
	const src = readFileSync(
		new URL('../../src/inject/dom/Client.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		src,
		/if \(named !== null\) \{\s*let url: URL;\s*try \{\s*url = new URL\(named\);\s*\} catch \{\s*return null;\s*\}/,
	);
});
