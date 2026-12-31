import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const EM_DASH = String.fromCharCode(0x2014);

function makeTempChangelogRoot(t) {
	const root = mkdtempSync(join(tmpdir(), 'stomp-changelog-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, 'scripts'), { recursive: true });
	mkdirSync(join(root, 'changes'), { recursive: true });
	copyFileSync('scripts/changelog.mjs', join(root, 'scripts/changelog.mjs'));
	writeFileSync(
		join(root, 'CHANGELOG.md'),
		'# Changelog\n\n## 1.0.0\n\n### Fixes\n\n- Old fix.\n',
	);
	return root;
}

test('scripts/changelog.mjs check catches malformed fragments', (t) => {
	const root = makeTempChangelogRoot(t);
	writeFileSync(
		join(root, 'changes/Bad_Name.md'),
		`### Unknown\n\n- Bad entry ${EM_DASH} dash \n\n- Blank inside list.\n### Unknown\n`,
	);

	const res = spawnSync(
		process.execPath,
		[join(root, 'scripts/changelog.mjs'), 'check'],
		{ encoding: 'utf8' },
	);
	assert.equal(res.status, 1);
	assert.match(res.stderr, /name it by topic in lower case/);
	assert.match(res.stderr, /unknown section "Unknown"/);
	assert.match(res.stderr, /em dash/);
	assert.match(res.stderr, /trailing whitespace/);
	assert.match(res.stderr, /no blank lines inside a section's list/);
});

test('scripts/changelog.mjs fold creates release heading, merges entries, and deletes fragments', (t) => {
	const root = makeTempChangelogRoot(t);
	const fragPath = join(root, 'changes/new-fix.md');
	writeFileSync(fragPath, '### Fixes\n\n- New fix entry.\n');

	const dry = spawnSync(
		process.execPath,
		[
			join(root, 'scripts/changelog.mjs'),
			'fold',
			'--release',
			'2.0.0',
			'--dry-run',
		],
		{ encoding: 'utf8' },
	);
	assert.equal(dry.status, 0);
	assert.equal(existsSync(fragPath), true);

	const fold = spawnSync(
		process.execPath,
		[join(root, 'scripts/changelog.mjs'), 'fold', '--release', '2.0.0'],
		{ encoding: 'utf8' },
	);
	assert.equal(fold.status, 0);
	assert.equal(existsSync(fragPath), false);

	const log = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
	assert.ok(log.includes('## 2.0.0'));
	assert.ok(log.includes('- New fix entry.'));
	assert.ok(log.includes('- Old fix.'));
	assert.ok(log.indexOf('## 2.0.0') < log.indexOf('## 1.0.0'));
});
