import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('controller shadow localStorage serialization and readback use null-prototype objects', () => {
	const src = readFileSync('src/controller/index.ts', 'utf8');
	assert.match(
		src,
		/const payload: Record<string, Record<string, string>> =\s*Object\.create\(null\);/,
	);
	assert.match(
		src,
		/const obj: Record<string, string> = Object\.create\(null\);\s*for \(const \[k, v\] of bucket\.entries\(\)\) obj\[k\] = v;/,
	);
	assert.match(
		src,
		/const out: Record<string, string> = Object\.create\(null\);\s*for \(const \[k, v\] of bucket\.entries\(\)\) out\[k\] = v;/,
	);

	// Verify null-prototype map preserves __proto__ through JSON.stringify
	const bucket = new Map([
		['__proto__', 'value'],
		['normal', 'ok'],
	]);
	const obj = Object.create(null);
	for (const [k, v] of bucket.entries()) obj[k] = v;
	assert.equal(Object.getPrototypeOf(obj), null);
	assert.equal(obj['__proto__'], 'value');
	const parsed = JSON.parse(JSON.stringify(obj));
	assert.equal(Object.prototype.hasOwnProperty.call(parsed, '__proto__'), true);
	assert.equal(parsed['__proto__'], 'value');
	assert.equal(parsed.normal, 'ok');
});
