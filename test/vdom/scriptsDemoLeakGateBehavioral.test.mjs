import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';

test('scripts/demo-leak-gate.mjs validates usage and detects plain, url-encoded, base64, gzip leaks and unprotected JS', (t) => {
	const usage = spawnSync(process.execPath, ['scripts/demo-leak-gate.mjs'], {
		encoding: 'utf8',
	});
	assert.equal(usage.status, 2);
	assert.match(usage.stderr, /Usage:/);

	const dir = mkdtempSync(join(tmpdir(), 'stomp-leak-gate-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const site = join(dir, 'site');
	const native = `${site}.native`;
	mkdirSync(site, { recursive: true });
	mkdirSync(native, { recursive: true });

	const canaries = join(dir, 'canaries.json');
	writeFileSync(
		canaries,
		JSON.stringify({
			canaries: [
				{ value: 'SecretTokenX', reason: 'test token' },
				{ value: 'GzipNeedleY', reason: 'gzip test' },
			],
		}),
	);

	writeFileSync(join(site, 'plain.txt'), 'contains secrettokenx inline');
	writeFileSync(
		join(site, 'url.txt'),
		'encoded %53%65%63%72%65%74%54%6f%6b%65%6e%58 value',
	);
	writeFileSync(
		join(site, 'b64.txt'),
		`data ${Buffer.from('xxSecretTokenXyy').toString('base64')}`,
	);
	writeFileSync(join(site, 'gz.bin'), gzipSync(Buffer.from('hi GzipNeedleY')));
	writeFileSync(join(site, 'app.js'), 'console.log("unprotected");');
	writeFileSync(join(native, 'app.js'), 'console.log("original");');

	const reportPath = join(dir, 'report.json');
	const res = spawnSync(
		process.execPath,
		['scripts/demo-leak-gate.mjs', site, canaries, '--json', reportPath],
		{ encoding: 'utf8' },
	);
	assert.equal(res.status, 1);
	assert.match(res.stdout, /demo-leak-gate: FAIL/);

	const report = JSON.parse(readFileSync(reportPath, 'utf8'));
	assert.equal(report.canaries, 2);
	assert.equal(report.vm.unprotected, 1);

	const leakedFiles = new Map(
		report.failures
			.filter((f) => f.check === 'canary')
			.map((f) => [f.file, f.leaks]),
	);
	assert.ok(leakedFiles.get('plain.txt')?.['secrettokenx (plain)']);
	assert.ok(leakedFiles.get('url.txt')?.['secrettokenx (url-encoded)']);
	assert.ok(leakedFiles.get('b64.txt')?.['SecretTokenX (base64)']);
	assert.ok(leakedFiles.get('gz.bin')?.['gzipneedley (gzip+plain)']);
});
