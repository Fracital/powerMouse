import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('scripts/check-reproducible.mjs passes reproducible stub build and catches checkout path leak', (t) => {
	const root = mkdtempSync(join(tmpdir(), 'stomp-repro-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	for (const d of [
		'scripts',
		'src',
		'test',
		'docs',
		'demo',
		'.github',
		'build',
	]) {
		mkdirSync(join(root, d), { recursive: true });
	}
	copyFileSync(
		'scripts/check-reproducible.mjs',
		join(root, 'scripts/check-reproducible.mjs'),
	);

	// Reproducible stub build whose build id hashes src/.reproducible-probe presence.
	writeFileSync(
		join(root, 'build.js'),
		`
		const fs = require('node:fs');
		fs.mkdirSync('dist', { recursive: true });
		const id = fs.existsSync('src/.reproducible-probe') ? '"1.0.0+bbbbbbbb"' : '"1.0.0+aaaaaaaa"';
		const leak = process.env.STOMP_TEST_LEAK ? process.cwd() : 'clean';
		fs.writeFileSync('dist/serviceWorker.js', 'const id = ' + id + '; const x = "' + leak + '";');
		`,
	);
	writeFileSync(
		join(root, 'scripts/build-offline.mjs'),
		`
		import { mkdirSync, writeFileSync } from 'node:fs';
		mkdirSync('build', { recursive: true });
		writeFileSync('build/offline.html', '<!doctype html><title>ok</title>');
		`,
	);

	const ok = spawnSync(process.execPath, ['scripts/check-reproducible.mjs'], {
		cwd: root,
		encoding: 'utf8',
	});
	assert.equal(ok.status, 0);
	assert.match(ok.stdout, /identical across builds/);

	const leak = spawnSync(process.execPath, ['scripts/check-reproducible.mjs'], {
		cwd: root,
		encoding: 'utf8',
		env: { ...process.env, STOMP_TEST_LEAK: '1' },
	});
	assert.equal(leak.status, 1);
	assert.match(leak.stderr, /names the checkout's path/);
});

test('scripts/crate-notices.mjs fails cleanly without container engine and scripts/e2e-popular-sites.mjs requires dist driver', (t) => {
	const crateRes = spawnSync(process.execPath, ['scripts/crate-notices.mjs'], {
		encoding: 'utf8',
		env: { ...process.env, ENGINE: '/nonexistent/container-engine' },
	});
	assert.notEqual(crateRes.status, 0);

	const root = mkdtempSync(join(tmpdir(), 'stomp-e2e-cli-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, 'scripts'), { recursive: true });
	copyFileSync(
		'scripts/e2e-popular-sites.mjs',
		join(root, 'scripts/e2e-popular-sites.mjs'),
	);
	const e2eRes = spawnSync(
		process.execPath,
		[join(root, 'scripts/e2e-popular-sites.mjs')],
		{ encoding: 'utf8' },
	);
	assert.equal(e2eRes.status, 1);
	assert.match(e2eRes.stderr, /ERR_MODULE_NOT_FOUND/);
});
