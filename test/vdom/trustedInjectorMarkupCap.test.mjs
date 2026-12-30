import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('ownInjectorMarkup enforces an eviction cap in markOwnInjector', () => {
	const src = fs.readFileSync('src/inject/trusted.ts', 'utf8');
	assert.match(src, /const MAX_OWN_INJECTOR_MARKUP = 256;/);
	assert.match(
		src,
		/else if \(ownInjectorMarkup\.size >= MAX_OWN_INJECTOR_MARKUP\) \{\s*const oldest = ownInjectorMarkup\.values\(\)\.next\(\)\.value;\s*if \(oldest !== undefined\) ownInjectorMarkup\.delete\(oldest\);\s*\}/,
	);
});
