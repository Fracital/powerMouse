import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('Cookies.invalidateCache avoids Array.from and dot-prefix concatenation with exact overlap semantics', () => {
	const src = readFileSync('src/server/Cookies.ts', 'utf8');
	const fnMatch = src.match(
		/invalidateCache\(domain: string\): void \{[\s\S]*?(?=\n\t#getDomainCookies\()/,
	);
	assert.ok(fnMatch, 'expected invalidateCache method in Cookies.ts');
	const body = fnMatch[0];
	assert.equal(body.includes('Array.from('), false);
	assert.equal(body.includes('`.${'), false);
	assert.ok(body.includes('charCodeAt(oLen - dLen - 1) === 46'));
	assert.ok(body.includes('charCodeAt(dLen - oLen - 1) === 46'));

	// Verify exact overlap equivalence against `.${domain}` / `.${other}` reference.
	const overlapsFast = (domain, other) => {
		if (other === domain) return false;
		const dLen = domain.length;
		const oLen = other.length;
		if (oLen > dLen) {
			return other.charCodeAt(oLen - dLen - 1) === 46 && other.endsWith(domain);
		}
		if (dLen > oLen) {
			return (
				domain.charCodeAt(dLen - oLen - 1) === 46 && domain.endsWith(other)
			);
		}
		return false;
	};
	const overlapsRef = (domain, other) =>
		other !== domain &&
		(other.endsWith(`.${domain}`) || domain.endsWith(`.${other}`));

	const domains = [
		'example.com',
		'sub.example.com',
		'a.sub.example.com',
		'notexample.com',
		'example.org',
		'com',
		'mycom',
	];
	for (const a of domains) {
		for (const b of domains) {
			assert.equal(
				overlapsFast(a, b),
				overlapsRef(a, b),
				`overlap mismatch for (${a}, ${b})`,
			);
		}
	}

	// Deleting from a Map during direct Map.keys() iteration drops all overlapping entries cleanly.
	const cache = new Map(domains.map((d) => [d, [d]]));
	const target = 'example.com';
	cache.delete(target);
	for (const k of cache.keys()) {
		if (overlapsFast(target, k)) cache.delete(k);
	}
	assert.deepEqual([...cache.keys()].sort(), [
		'example.org',
		'mycom',
		'notexample.com',
	]);
});
