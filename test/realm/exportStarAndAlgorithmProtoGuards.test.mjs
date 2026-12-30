import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('export* lowering uses hasOwnProperty and __proto__ defineProperty, sanitizeAlgorithmForHost guards __proto__', async () => {
	const [idbSrc, scSrc] = await Promise.all([
		readFile('src/realm/mdnIndexedDbAndWorkers.ts', 'utf8'),
		readFile('src/realm/mdnStreamsCrypto.ts', 'utf8'),
	]);
	assert.match(
		idbSrc,
		/for \(const __stomp_k in \$\{tmp\}\) \{ if \(__stomp_k !== 'default' && Object\.prototype\.hasOwnProperty\.call\(\$\{tmp\}, __stomp_k\)\)/,
	);
	assert.match(
		idbSrc,
		/if \(__stomp_k === '__proto__'\) Object\.defineProperty\(exports, __stomp_k/,
	);
	assert.match(
		scSrc,
		/function sanitizeAlgorithmForHost[\s\S]*?if \(key === '__proto__'\) \{\s*Object\.defineProperty\(copy, key,/,
	);
});
