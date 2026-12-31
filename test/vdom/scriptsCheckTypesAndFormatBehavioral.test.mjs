import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
	chmodSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('scripts/check-types.mjs exits 1 when dist/types is missing', (t) => {
	const root = mkdtempSync(join(tmpdir(), 'stomp-check-types-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	mkdirSync(join(root, 'scripts'), { recursive: true });
	copyFileSync(
		'scripts/check-types.mjs',
		join(root, 'scripts/check-types.mjs'),
	);
	writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'tmp' }));

	const res = spawnSync(
		process.execPath,
		[join(root, 'scripts/check-types.mjs')],
		{ encoding: 'utf8' },
	);
	assert.equal(res.status, 1);
	assert.match(res.stderr, /dist\/types is missing/);
});

test('scripts/format-check.mjs filters skip lists and forwards --check/--write to estrogen', (t) => {
	const root = mkdtempSync(join(tmpdir(), 'stomp-fmt-check-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	mkdirSync(join(root, 'scripts'), { recursive: true });
	mkdirSync(join(root, 'node_modules/.bin'), { recursive: true });
	mkdirSync(join(root, 'demo'), { recursive: true });
	mkdirSync(join(root, 'dist'), { recursive: true });
	mkdirSync(join(root, 'test/wpt/sub'), { recursive: true });

	copyFileSync(
		'scripts/format-check.mjs',
		join(root, 'scripts/format-check.mjs'),
	);
	const argsLog = join(root, 'args.json');
	const fakeEstrogen = join(root, 'node_modules/.bin/estrogen');
	writeFileSync(
		fakeEstrogen,
		`#!/usr/bin/env node\nconst fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));\n`,
	);
	chmodSync(fakeEstrogen, 0o755);

	writeFileSync(join(root, 'good.js'), 'export const a = 1;\n');
	writeFileSync(join(root, 'demo/server.js'), 'export const skip = 1;\n');
	writeFileSync(join(root, 'dist/bundle.js'), 'export const skip = 2;\n');
	writeFileSync(join(root, 'test/wpt/sub/t.js'), 'export const skip = 3;\n');
	writeFileSync(join(root, 'test/wpt/README.md'), '# keep\n');
	writeFileSync(join(root, 'notes.txt'), 'skip ext\n');

	execFileSync('git', ['init', '-q'], { cwd: root });
	execFileSync('git', ['add', '-f', '.'], { cwd: root });

	const checkRes = spawnSync(process.execPath, ['scripts/format-check.mjs'], {
		cwd: root,
		encoding: 'utf8',
	});
	assert.equal(checkRes.status, 0);
	const checkArgs = JSON.parse(readFileSync(argsLog, 'utf8'));
	assert.deepEqual(checkArgs.slice(0, 3), ['fmt', '--check', '--quiet']);
	assert.ok(checkArgs.includes('good.js'));
	assert.ok(checkArgs.includes('test/wpt/README.md'));
	assert.ok(!checkArgs.includes('demo/server.js'));
	assert.ok(!checkArgs.includes('dist/bundle.js'));
	assert.ok(!checkArgs.includes('test/wpt/sub/t.js'));
	assert.ok(!checkArgs.includes('notes.txt'));

	const writeRes = spawnSync(
		process.execPath,
		['scripts/format-check.mjs', '--write'],
		{ cwd: root, encoding: 'utf8' },
	);
	assert.equal(writeRes.status, 0);
	const writeArgs = JSON.parse(readFileSync(argsLog, 'utf8'));
	assert.deepEqual(writeArgs.slice(0, 3), ['fmt', '--write', '--quiet']);
});
