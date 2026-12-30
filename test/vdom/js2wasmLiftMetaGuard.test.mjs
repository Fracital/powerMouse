import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('liftScopesWithRust catches malformed metadata JSON instead of throwing', () => {
	const src = fs.readFileSync('src/vdom/js2wasmLoader.ts', 'utf8');
	assert.match(
		src,
		/try \{\s*meta = JSON\.parse\(metaStr\)[\s\S]*?\} catch \{\s*return \{\s*code: source,\s*lifted: false,\s*fnIds: \[\],\s*reason: 'Rust\/OXC scope lift returned invalid metadata',\s*\};\s*\}/,
	);
});
