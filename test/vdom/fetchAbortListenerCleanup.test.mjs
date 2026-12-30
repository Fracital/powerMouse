import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const norm = (s) => s.replace(/\s+/g, ' ');

test('Fetch.ts removes abort listener after routedFetch settles', () => {
	const src = norm(
		readFileSync(resolve(root, 'src/inject/modules/Fetch.ts'), 'utf8'),
	);
	assert.ok(
		src.includes(
			"onAbort = () => client.abortRequest(id); signal.addEventListener('abort', onAbort, { once: true });",
		),
		'Fetch.ts must keep a reference to the abort listener',
	);
	assert.ok(
		src.includes(
			"finally { if (onAbort && signal) signal.removeEventListener('abort', onAbort); }",
		),
		'Fetch.ts must remove the abort listener in finally after routedFetch settles',
	);
});
