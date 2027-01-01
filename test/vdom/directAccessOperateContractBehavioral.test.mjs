import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadDirectAccess() {
	const outDir = join(
		tmpdir(),
		`stomp-direct-access-op-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'access.mjs');
	await esbuild.build({
		entryPoints: ['src/direct/access.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

function makeAccess(createDirectAccess, createVirtualLocation) {
	const navCalls = [];
	const topWin = { parent: null };
	topWin.parent = topWin;
	const nativeLoc = { href: 'http://proxy.local/shell' };
	const nativeDoc = {};
	const win = {
		location: nativeLoc,
		document: nativeDoc,
		top: topWin,
		parent: topWin,
		HashChangeEvent: class HashChangeEvent {
			constructor(type, init) {
				this.type = type;
				this.oldURL = init.oldURL;
				this.newURL = init.newURL;
			}
		},
		dispatchEvent: () => {},
	};
	const windowLocations = new WeakMap();
	const windowEvals = new WeakMap();
	const ctx = {
		win,
		virtualUrl: new URL('https://example.com/path/page'),
		topWin,
		rawEval: () => undefined,
		rewriteScript: (code) => code,
		navigate: (url, replace = false) => navCalls.push({ url, replace }),
		importDynamic: async () => ({}),
		apiName: '$direct',
		windowLocations,
		windowEvals,
	};
	const vLoc = createVirtualLocation(ctx);
	windowLocations.set(win, vLoc);
	const api = createDirectAccess(ctx, vLoc);
	return { api, win, nativeLoc, navCalls };
}

test('direct access set1, set2 location, and sset follow rwjs 3-arg operate contract (E1178)', async () => {
	const { mod, cleanup } = await loadDirectAccess();
	try {
		const { api, win, nativeLoc, navCalls } = makeAccess(
			mod.createDirectAccess,
			mod.createVirtualLocation,
		);
		const assignOp = (o, p, v) => (o[p] = v);
		const addOp = (o, p, v) => (o[p] += v);
		const orAssignOp = (o, p, v) => (o[p] ||= v);
		const nullishAssignOp = (o, p, v) => (o[p] ??= v);
		const postIncOp = (o, p) => o[p]++;

		// set1 basic assign & compound assign
		{
			let x = 10;
			const writes = [];
			const r1 = api.set1(
				x,
				'x',
				assignOp,
				(v) => {
					writes.push(v);
					x = v;
				},
				42,
			);
			assert.equal(r1, 42);
			assert.equal(x, 42);
			assert.deepEqual(writes, [42]);

			const r2 = api.set1(
				x,
				'x',
				addOp,
				(v) => {
					writes.push(v);
					x = v;
				},
				5,
			);
			assert.equal(r2, 47);
			assert.equal(x, 47);
			assert.deepEqual(writes, [42, 47]);

			const r3 = api.set1(
				x,
				'x',
				orAssignOp,
				(v) => {
					writes.push(v);
					x = v;
				},
				99,
			);
			assert.equal(r3, 47);
			assert.equal(x, 47);
			assert.deepEqual(writes, [42, 47]);

			const r4 = api.set1(
				0,
				'x',
				nullishAssignOp,
				(v) => {
					writes.push(v);
					x = v;
				},
				99,
			);
			assert.equal(r4, 0);
			assert.deepEqual(writes, [42, 47]);
		}

		// set1 on location: ||= / ??= must not navigate; = must navigate
		{
			const orRes = api.set1(
				nativeLoc,
				'location',
				orAssignOp,
				() => {},
				'https://should-not-nav.example/',
			);
			assert.equal(orRes.href, 'https://example.com/path/page');
			assert.equal(navCalls.length, 0);

			api.set1(
				nativeLoc,
				'location',
				nullishAssignOp,
				() => {},
				'https://should-not-nav.example/',
			);
			assert.equal(navCalls.length, 0);

			api.set1(
				nativeLoc,
				'location',
				assignOp,
				() => {},
				'https://next.example/a',
			);
			assert.equal(navCalls.length, 1);
			assert.equal(navCalls[0].url, 'https://next.example/a');
		}

		// set2 on win.location: ||= / ??= must not navigate; = must navigate
		{
			navCalls.length = 0;
			const orRes = api.set2(
				win,
				'location',
				orAssignOp,
				'https://should-not-nav.example/',
			);
			assert.equal(orRes.href, 'https://example.com/path/page');
			assert.equal(navCalls.length, 0);

			api.set2(
				win,
				'location',
				nullishAssignOp,
				'https://should-not-nav.example/',
			);
			assert.equal(navCalls.length, 0);

			api.set2(win, 'location', assignOp, 'https://next.example/b');
			assert.equal(navCalls.length, 1);
			assert.equal(navCalls[0].url, 'https://next.example/b');

			const plain = { a: 1 };
			assert.equal(api.set2(plain, 'a', addOp, 4), 5);
			assert.equal(plain.a, 5);
		}

		// sset: super.x += 1, super.x++, super.x ||= 99, direct write
		{
			const obj = { x: 10 };
			const writes = [];
			const read = (k) => obj[k];
			const write = (k, v) => {
				writes.push([k, v]);
				obj[k] = v;
				return v;
			};

			assert.equal(api.sset('x', obj, read, write, addOp, 1), 11);
			assert.equal(obj.x, 11);
			assert.equal(api.sset('x', obj, read, write, postIncOp, undefined), 11);
			assert.equal(obj.x, 12);
			assert.equal(api.sset('x', obj, read, write, orAssignOp, 99), 12);
			assert.equal(writes.length, 2);
			assert.equal(api.sset('x', obj, read, write, null, 7), 7);
			assert.equal(obj.x, 7);
		}
	} finally {
		cleanup();
	}
});
