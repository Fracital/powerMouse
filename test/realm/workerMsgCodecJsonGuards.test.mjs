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
		/if \(!rn \|\| typeof rn !== 'object'\) built\[i\] = undefined;\s*else if \(rn\.t === 'A'\)\s*built\[i\] = Array\.isArray\(rn\.e\) \? new Array\(rn\.e\.length\) : \[\];/,
	);
	assert.match(
		src,
		/if \(kind === 'b'\) \{\s*try \{\s*return BigInt\(ref\[1\]\);\s*\} catch \{\s*return undefined;\s*\}\s*\}/,
	);
	assert.match(
		src,
		/Object\.prototype\.hasOwnProperty\.call\(TYPED_CTORS, ref\[1\]\)/,
	);
	assert.match(
		src,
		/try\s*\{\s*const ids = JSON\.parse\(transferPortIdsJson\);/,
	);
});
