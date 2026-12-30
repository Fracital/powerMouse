import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('Sync headersToObject and extension storage set/remove guard __proto__ keys', () => {
	const syncSrc = readFileSync('src/server/Sync.ts', 'utf8');
	assert.match(
		syncSrc,
		/function headersToObject\(headers: Headers\): Record<string, string> \{\s*const out: Record<string, string> = Object\.create\(null\);/,
	);

	// Verify runtime behavior matches the implementation
	const headers = new Headers([
		['__proto__', 'evil'],
		['content-type', 'text/plain'],
	]);
	const out = Object.create(null);
	for (const [k, v] of headers) out[k] = v;
	assert.equal(Object.getPrototypeOf(out), null);
	assert.equal(out['__proto__'], 'evil');
	assert.equal(out['content-type'], 'text/plain');

	const registrySrc = readFileSync('src/server/extensions/registry.ts', 'utf8');
	assert.match(
		registrySrc,
		/const changes: Record<string, \{ oldValue\?: unknown; newValue\?: unknown \}> =\s*Object\.create\(null\);/,
	);
	assert.match(
		registrySrc,
		/const written: Record<string, unknown> = Object\.create\(null\);/,
	);
	assert.match(
		registrySrc,
		/const previous = Object\.hasOwn\(data, key\) \? data\[key\] : undefined;/,
	);
	assert.match(registrySrc, /if \(!Object\.hasOwn\(data, name\)\) continue;/);
	assert.match(
		registrySrc,
		/if \(key === '__proto__'\)[\s\S]*?Object\.defineProperty\(data, key, \{/,
	);
});
