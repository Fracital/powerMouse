import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { lockedPackages } from '../../scripts/offline-notices.mjs';

test('lockedPackages resolves transitive deps, deduplicates diamonds, handles version qualifiers, and excludes roots', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'stomp-cargo-lock-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const lockPath = join(dir, 'Cargo.lock');
	writeFileSync(
		lockPath,
		[
			'[[package]]',
			'name = "root_crate"',
			'version = "0.1.0"',
			'dependencies = [',
			' "mid_a",',
			' "mid_b",',
			']',
			'',
			'[[package]]',
			'name = "mid_a"',
			'version = "1.0.0"',
			'source = "registry+https://example.invalid/index"',
			'dependencies = [',
			' "leaf 1.0.0",',
			']',
			'',
			'[[package]]',
			'name = "mid_b"',
			'version = "2.0.0"',
			'dependencies = [',
			' "leaf 2.0.0",',
			' "mid_a",',
			']',
			'',
			'[[package]]',
			'name = "leaf"',
			'version = "1.0.0"',
			'source = "registry+https://example.invalid/index"',
			'',
			'[[package]]',
			'name = "leaf"',
			'version = "2.0.0"',
			'source = "registry+https://example.invalid/index"',
			'',
			'[[package]]',
			'name = "unused_pkg"',
			'version = "9.9.9"',
			'',
		].join('\n'),
	);

	const resolved = lockedPackages(lockPath, ['root_crate'])
		.map((p) => `${p.name}@${p.version}`)
		.sort();
	assert.deepEqual(resolved, [
		'leaf@1.0.0',
		'leaf@2.0.0',
		'mid_a@1.0.0',
		'mid_b@2.0.0',
	]);

	// Missing root throws with count 0.
	assert.throws(
		() => lockedPackages(lockPath, ['no_such_crate']),
		/names 0 packages/,
	);

	// Unqualified ambiguous package name throws with count 2.
	assert.throws(() => lockedPackages(lockPath, ['leaf']), /names 2 packages/);
});
