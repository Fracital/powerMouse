import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('edgeBundle plainGlobals check and SSR bootstrap script guard own properties and __proto__', () => {
	const src = readFileSync('src/server/edgeBundle.ts', 'utf8');
	assert.match(
		src,
		/if \(!Object\.prototype\.hasOwnProperty\.call\(plainGlobals, key\)\)/,
	);
	assert.match(src, /var h=Object\.prototype\.hasOwnProperty;/);
	assert.match(
		src,
		/if\(!h\.call\(d\.g,k\)\|\|k==='__proto__'\|\|k==='constructor'\|\|k==='prototype'\)continue;/,
	);
	assert.match(src, /if\(!h\.call\(d\.l,k\)\)continue;/);
	assert.match(src, /if\(!h\.call\(d\.s,k\)\)continue;/);
});
