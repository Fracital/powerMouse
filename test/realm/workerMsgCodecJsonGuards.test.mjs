import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('mdnIndexedDbAndWorkers guards worker codec env and transferPortIdsJson JSON.parse', async () => {
	const src = await readFile('src/realm/mdnIndexedDbAndWorkers.ts', 'utf8');
	assert.match(
		src,
		/function decode\(str, externalTable\)\s*\{\s*const env = JSON\.parse\(str\);\s*if \(!env \|\| typeof env !== 'object'\) return undefined;\s*const rawNodes = Array\.isArray\(env\.n\) \? env\.n : \[\];/,
	);
	assert.match(
		src,
		/let ids;\s*try\s*\{\s*ids = JSON\.parse\(transferPortIdsJson\);\s*\}\s*catch\s*\{\s*ids = null;\s*\}/,
	);
});
