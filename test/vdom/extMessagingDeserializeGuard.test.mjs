import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('extensions messaging deserialize() catches malformed JSON instead of throwing', () => {
	const src = fs.readFileSync('src/extensions/runtime/messaging.ts', 'utf8');
	assert.match(
		src,
		/const deserialize = \(json: unknown\): unknown => \{\s*if \(typeof json !== 'string'\) return undefined;\s*try \{\s*return natives\.JSON\.parse\(json\);\s*\} catch \{\s*return undefined;\s*\}\s*\};/,
	);
});
