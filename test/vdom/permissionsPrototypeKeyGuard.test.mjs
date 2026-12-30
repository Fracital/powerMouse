import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

test('Permissions module prevents prototype-key collisions on known and features maps', () => {
	const src = readFileSync(
		resolve('src/inject/dom/modules/Permissions.ts'),
		'utf8',
	);
	assert.match(
		src,
		/let known: Record<string, PermissionState> = Object\.create\(null\);/,
	);
	assert.match(
		src,
		/if \(features && hasOwn\(features, name\)\) return features\[name\];/,
	);
	assert.match(
		src,
		/features && hasOwn\(features, feature\)\s*\?\s*features\[feature\]/,
	);
});
