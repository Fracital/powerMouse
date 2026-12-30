import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');

function sliceAfter(source, marker, length) {
	const index = source.indexOf(marker);
	assert.notEqual(index, -1, `missing marker: ${marker}`);
	return source.slice(index, index + length);
}

test('server/serviceWorkers.ts uses then(clearCheck, clearCheck) for cookieChecks', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/server/serviceWorkers.ts'),
		'utf8',
	);
	const body = sliceAfter(source, 'const clearCheck = () => {', 200);
	assert.match(body, /next\.then\(clearCheck,\s*clearCheck\);/);
	assert.doesNotMatch(body, /\.finally\(/);
});

test('vdom/ViewportHost.ts uses then(dropSuperseded, dropSuperseded) for waitLoad', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/vdom/ViewportHost.ts'),
		'utf8',
	);
	const body = sliceAfter(source, 'const dropSuperseded = () => {', 360);
	assert.match(body, /waitLoad\.then\(dropSuperseded,\s*dropSuperseded\);/);
	assert.doesNotMatch(body, /\.finally\(/);
});

test('vdom/ShadowFrame.ts uses then(clearPending, clearPending) for pendingBodyRead', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/vdom/ShadowFrame.ts'),
		'utf8',
	);
	const body = sliceAfter(source, 'const clearPending = () => {', 200);
	assert.match(body, /promise\.then\(clearPending,\s*clearPending\);/);
	assert.doesNotMatch(body, /\.finally\(/);
});

test('extensions/runtime/api.ts uses then(finish, finish) for menus.set', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/extensions/runtime/api.ts'),
		'utf8',
	);
	const body = sliceAfter(source, "ctx\n\t\t\t\t.hub('menus.set'", 160);
	assert.match(body, /\.then\(finish,\s*finish\);/);
	assert.doesNotMatch(body, /\.finally\(/);
});

test('transport/http3/Http3Transport.ts uses then(clearLate, clearLate) for late cleanup', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/transport/http3/Http3Transport.ts'),
		'utf8',
	);
	const body = sliceAfter(source, 'const clearLate = () => {', 180);
	assert.match(body, /pending\.then\(clearLate,\s*clearLate\);/);
	assert.doesNotMatch(body, /\.finally\(/);
});

test('server/blocker.ts uses then(done, done) for unawaited #replacing reloads', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/server/blocker.ts'),
		'utf8',
	);
	const matches =
		source.match(
			/this\.#replacing = this\.#replace\(\)\.then\(done,\s*done\);/g,
		) ?? [];
	assert.equal(matches.length, 2);
	assert.doesNotMatch(source, /#replace\(\)\.finally\(/);
});

test('server/serviceWorker.ts bounded clears timer via then(clearTimer, clearTimer)', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/server/serviceWorker.ts'),
		'utf8',
	);
	const body = sliceAfter(source, 'function bounded(', 900);
	assert.match(body, /const clearTimer = \(\) => clearTimeout\(timer\);/);
	assert.match(body, /response\.then\(clearTimer,\s*clearTimer\);/);
	assert.doesNotMatch(body, /response\.finally\(/);
});
