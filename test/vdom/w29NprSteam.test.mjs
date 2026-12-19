import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

let tmpDir;
let realmMod;

before(async () => {
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'w29-npr-steam-'));
	const outFile = path.join(tmpDir, 'StompRealm.mjs');
	await esbuild.build({
		entryPoints: [path.join(REPO_ROOT, 'src/realm/StompRealm.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: outFile,
		logLevel: 'silent',
	});
	realmMod = await import(pathToFileURL(outFile).href);
});

after(async () => {
	if (tmpDir) {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

describe('Wave 29 Steam console.assert + WHATWG console surface in StompRealm', () => {
	test('Steam store/main.js console.assert wrapper works without TypeError reading apply (compartment mode)', () => {
		const calls = [];
		const realm = new realmMod.StompRealm({
			id: 'w29-steam-compartment',
			origin: 'https://store.steampowered.com',
			isolationMode: 'compartment',
			consoleHook: (level, args) => calls.push({ level, args }),
		});
		try {
			const res = realm.evaluate(`
				(() => {
					const origAssert = console.assert;
					const origError = console.error;
					const captured = [];
					console.assert = (t, n, ...r) => {
						if (!t) captured.push(n);
						origAssert.apply(console, [t, n, ...r]);
					};
					console.error = (e, ...r) => {
						origError.apply(console, [e, ...r]);
					};
					function N(cond, msg, ...rest) {
						if (console.assert) {
							rest.length === 0
								? console.assert(!!cond, msg)
								: console.assert(!!cond, msg, ...rest);
						}
					}
					N(true, "Couldn't find head element");
					N(false, "Expected failure", 42);
					return JSON.stringify({
						origAssertType: typeof origAssert,
						captured,
					});
				})()
			`);
			const parsed = JSON.parse(res);
			assert.equal(parsed.origAssertType, 'function');
			assert.deepEqual(parsed.captured, ['Expected failure']);
			assert.equal(calls.length, 1);
			assert.equal(calls[0].level, 'error');
			assert.deepEqual(calls[0].args, [
				'Assertion failed: Expected failure',
				42,
			]);
		} finally {
			realm.dispose();
		}
	});

	test('console.assert handles empty, string, and non-string data per WHATWG Console standard', () => {
		const calls = [];
		const realm = new realmMod.StompRealm({
			id: 'w29-console-assert-variants',
			origin: 'https://store.steampowered.com',
			isolationMode: 'compartment',
			consoleHook: (level, args) => calls.push({ level, args }),
		});
		try {
			realm.evaluate(`
				console.assert(true, 'should not log');
				console.assert();
				console.assert(false, 'boom', 'extra');
				console.assert(false, 123, 'num');
			`);
			assert.equal(calls.length, 3);
			assert.deepEqual(calls[0], {
				level: 'error',
				args: ['Assertion failed'],
			});
			assert.deepEqual(calls[1], {
				level: 'error',
				args: ['Assertion failed: boom', 'extra'],
			});
			assert.deepEqual(calls[2], {
				level: 'error',
				args: ['Assertion failed:', 123, 'num'],
			});
		} finally {
			realm.dispose();
		}
	});

	test('exposes full WHATWG Console methods (count, time, group, trace, dir, table, clear, profile)', () => {
		const calls = [];
		const realm = new realmMod.StompRealm({
			id: 'w29-console-full-surface',
			origin: 'https://store.steampowered.com',
			isolationMode: 'compartment',
			consoleHook: (level, args) => calls.push({ level, args }),
		});
		try {
			const missing = JSON.parse(
				realm.evaluate(`
					(() => {
						const expected = [
							'log', 'info', 'warn', 'error', 'debug',
							'assert', 'trace', 'dir', 'dirxml', 'table',
							'group', 'groupCollapsed', 'groupEnd',
							'time', 'timeLog', 'timeEnd',
							'count', 'countReset', 'clear',
							'timeStamp', 'profile', 'profileEnd',
						];
						return JSON.stringify(expected.filter((k) => typeof console[k] !== 'function'));
					})()
				`),
			);
			assert.deepEqual(missing, []);

			realm.evaluate(`
				console.count('toString');
				console.count('toString');
				console.countReset('toString');
				console.count('toString');
				console.countReset('missing-counter');
				console.time('render');
				console.timeLog('render', 'mid');
				console.timeEnd('render');
				console.timeEnd('render');
				console.group('g1');
				console.groupCollapsed('g2');
				console.groupEnd();
				console.trace('t1');
				console.dir({ a: 1 });
				console.dirxml({ b: 2 });
				console.table([1, 2]);
				console.clear();
				console.timeStamp('ts');
				console.profile('p');
				console.profileEnd('p');
			`);

			assert.ok(
				calls.some((c) => c.level === 'log' && c.args[0] === 'toString: 1'),
			);
			assert.ok(
				calls.some((c) => c.level === 'log' && c.args[0] === 'toString: 2'),
			);
			assert.ok(
				calls.some(
					(c) =>
						c.level === 'warn' && String(c.args[0]).includes('missing-counter'),
				),
			);
			assert.ok(
				calls.some(
					(c) =>
						c.level === 'log' &&
						/^render: \d+ms$/.test(String(c.args[0])) &&
						c.args[1] === 'mid',
				),
			);
			assert.ok(
				calls.some(
					(c) =>
						c.level === 'warn' &&
						String(c.args[0]).includes('Timer render does not exist'),
				),
			);
			assert.ok(calls.some((c) => c.level === 'debug' && c.args[0] === 't1'));
		} finally {
			realm.dispose();
		}
	});
});
