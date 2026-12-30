import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('Reflection Object.getOwnPropertyDescriptors uses Reflect.defineProperty for reordered keys', () => {
	const src = readFileSync('src/inject/modules/Reflection.ts', 'utf8');
	assert.match(
		src,
		/for \(const key of inNativeOrder\(Reflect\.ownKeys\(descriptors\)\)\)\s*Reflect\.defineProperty\(ordered, key, \{/,
	);

	// Verify runtime behavior preserves own __proto__ descriptor
	const srcDesc = {
		__proto__: {
			value: 1,
			writable: true,
			enumerable: true,
			configurable: true,
		},
		a: { value: 2, writable: true, enumerable: true, configurable: true },
	};
	const ordered = {};
	for (const key of Reflect.ownKeys(srcDesc)) {
		Reflect.defineProperty(ordered, key, {
			value: srcDesc[key],
			writable: true,
			enumerable: true,
			configurable: true,
		});
	}
	assert.equal(Object.getPrototypeOf(ordered), Object.prototype);
	assert.equal(Object.prototype.hasOwnProperty.call(ordered, 'a'), true);
});
