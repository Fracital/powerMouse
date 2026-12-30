import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('WorkerDomBridge and WorkerPlatformApis guard __proto__ writes in clone and header maps', () => {
	const bridge = fs.readFileSync('src/vdom/WorkerDomBridge.ts', 'utf8');
	assert.match(
		bridge,
		/if \(key === '__proto__'\) \{\s*Object\.defineProperty\(out, key, \{/,
		'safeClone must define own __proto__ data property',
	);
	assert.match(
		bridge,
		/const out: Record<string, string> = Object\.create\(null\);\s*for \(const \[, \[k, v\]\] of byLower\)/,
		'header normalizer must use null-prototype object',
	);
	assert.match(
		bridge,
		/const headers: Record<string, string> = Object\.create\(null\);\s*for \(const \[k, v\] of this\.requestHeaders\)/,
		'XHR request headers map must use null-prototype object',
	);

	const platform = fs.readFileSync('src/vdom/WorkerPlatformApis.ts', 'utf8');
	const protoGuards = platform.match(
		/if \(k === '__proto__'\) \{\s*Object\.defineProperty\(copy, k, \{/g,
	);
	assert.equal(
		protoGuards?.length,
		2,
		'both rewriteVirtualToNative and rewriteNativeToVirtual must guard __proto__',
	);
});
