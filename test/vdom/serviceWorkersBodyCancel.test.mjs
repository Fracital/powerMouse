import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const norm = (s) => s.replace(/\s+/g, ' ');

test('serviceWorkers.ts catches rejections on all script fetch body cancels', () => {
	const src = norm(
		readFileSync(resolve(root, 'src/server/serviceWorkers.ts'), 'utf8'),
	);
	assert.equal(
		src.includes('await response.body?.cancel();'),
		false,
		'serviceWorkers.ts must not leave uncaught await response.body?.cancel() calls',
	);
	const catches =
		src.match(/await response\.body\?\.cancel\(\)\.catch\(\(\) => \{\}\);/g)
			?.length ?? 0;
	assert.ok(
		catches >= 5,
		`expected at least 5 caught response.body?.cancel() calls, found ${catches}`,
	);
});
