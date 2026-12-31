import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('scripts/check-remote-worker-preflight.mjs supports --help and fails on missing local binary', () => {
	const help = spawnSync(
		process.execPath,
		['scripts/check-remote-worker-preflight.mjs', '--help'],
		{ encoding: 'utf8' },
	);
	assert.equal(help.status, 0);
	assert.match(help.stdout, /Usage:/);

	const missing = spawnSync(
		process.execPath,
		[
			'scripts/check-remote-worker-preflight.mjs',
			'--binary',
			'/nonexistent/stomp-remote-worker-test-bin',
		],
		{ encoding: 'utf8' },
	);
	assert.equal(missing.status, 1);
	assert.match(missing.stderr, /local binary missing:/);
});

test('scripts/tor-fallbacks.mjs validates usage and rejects inputs with fewer than 50 addresses', (t) => {
	const usage = spawnSync(process.execPath, ['scripts/tor-fallbacks.mjs'], {
		encoding: 'utf8',
	});
	assert.equal(usage.status, 1);
	assert.match(usage.stderr, /usage:/);

	const dir = mkdtempSync(join(tmpdir(), 'stomp-tor-fb-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const src = join(dir, 'fallback_dirs.rs');
	writeFileSync(
		src,
		'const DIRS: &[&str] = &["1.2.3.4:9001", "[2001:db8::1]:443"];\n',
	);
	const few = spawnSync(
		process.execPath,
		['scripts/tor-fallbacks.mjs', src, '0.47.0', 'deadbeef'],
		{ encoding: 'utf8' },
	);
	assert.equal(few.status, 1);
	assert.match(few.stderr, /only 2 addresses/);
});
