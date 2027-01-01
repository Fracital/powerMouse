import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

test('edgeBundle and remote TTL sweeps break early and preserve monotonic insertion order', () => {
	const edgeSrc = fs.readFileSync('src/server/edgeBundle.ts', 'utf8');
	assert.equal(edgeSrc.includes('this.redirectHtml.entries()'), false);
	assert.equal(edgeSrc.includes('this.subresources.entries()'), false);
	assert.equal(
		edgeSrc.includes('this.redirectHtml.keys().next().value'),
		false,
	);

	const remoteSrc = fs.readFileSync('src/controller/remote.ts', 'utf8');
	assert.match(
		remoteSrc,
		/for \(const \[key, opened\] of this\.#opened\)\s*\{\s*if \(now - opened\.at > OPENED_TTL_MS\) this\.#opened\.delete\(key\);\s*else break;\s*\}\s*this\.#opened\.delete\(url\);\s*this\.#opened\.set\(url,/,
	);
});

test('early-break TTL sweep removes expired prefix and preserves fresh entries after re-insert', () => {
	const map = new Map();
	const ttl = 1000;
	const put = (key, now) => {
		for (const [k, v] of map) {
			if (now - v.at > ttl) map.delete(k);
			else break;
		}
		map.delete(key);
		map.set(key, { at: now });
	};
	put('a', 100);
	put('b', 200);
	put('a', 1201); // 1201 - 100 > 1000 and 1201 - 200 > 1000, so both swept before fresh 'a'
	assert.deepEqual([...map.keys()], ['a']);
	assert.equal(map.get('a').at, 1201);

	put('c', 1500);
	put('a', 1800); // refreshes 'a' to tail after 'c'
	assert.deepEqual([...map.keys()], ['c', 'a']);
	put('d', 2600); // 'c' expired (1100 > 1000), 'a' still fresh (800 <= 1000)
	assert.deepEqual([...map.keys()], ['a', 'd']);
});
