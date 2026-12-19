import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let realmMod;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-w32-realm-perf-'));
	const outFile = join(tempDir, 'realm.mjs');
	await esbuild.build({
		entryPoints: [resolve('src/realm/index.ts')],
		outfile: outFile,
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		target: 'es2022',
	});
	realmMod = await import(pathToFileURL(outFile).href);
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

function makeSyntheticBundle(targetBytes, { includeDirectEval = false } = {}) {
	const header = `(self.webpackChunkapp=self.webpackChunkapp||[]).push([[42],{\n`;
	const footer = `\n}]);\n;var __count=0;for(var __k in self.webpackChunkapp[0][1]){__count++;}\n;__count;\n;undefined;`;
	const chunks = [header];
	let size = header.length + footer.length;
	let id = 1000;
	while (size < targetBytes) {
		const mod = `${id}:function(e,t,n){"use strict";var i=Object.prototype.hasOwnProperty,a=Array.isArray;function r(x,y){if(typeof x==="undefined")return null;var m=new Map();m.set("k",Math.max(1,Number(y)||0));return JSON.stringify({a:String(x),b:a(y),c:i.call(m,"size")})}t.r=r;},\n`;
		chunks.push(mod);
		size += mod.length;
		id++;
	}
	if (includeDirectEval) {
		chunks.push(`999999:function(){return eval("1+1");},\n`);
	}
	chunks.push(footer);
	return chunks.join('');
}

describe('Wave 32 StompRealm.evaluate() perf & semantic invariants', () => {
	test('fastRewriteTypeofDocumentAll preserves all typeof *.all edge cases in vm and compartment fallback modes', () => {
		for (const mode of ['vm', 'compartment']) {
			const realm = new realmMod.StompRealm({
				isolationMode: mode,
				prelowerCompartment: false,
				allowSloppyScripts: true,
			});
			try {
				realm.installGlobals({
					document: { all: Number.NaN },
				});
				assert.equal(realm.evaluate('typeof document.all'), 'undefined');
				assert.equal(realm.evaluate('typeof document?.all'), 'undefined');
				assert.equal(realm.evaluate('typeof document["all"]'), 'undefined');
				assert.equal(realm.evaluate("typeof document['all']"), 'undefined');
				assert.equal(realm.evaluate('typeof (document).all'), 'undefined');
				assert.equal(
					realm.evaluate('typeof (true ? document : null).all'),
					'undefined',
				);
				assert.equal(
					realm.evaluate('typeof document\n/* comment */\n.all'),
					'undefined',
				);
				assert.equal(
					realm.evaluate('const other = { all: 123 }; typeof other.all'),
					'number',
				);
				assert.equal(realm.evaluate('typeof Promise.all'), 'function');
			} finally {
				realm.dispose();
			}
		}
	});

	test('direct compartmentGlobal preserves descriptors, deletion, CRIT-5 isolation, and does not mutate initialSandbox', () => {
		const realm = new realmMod.StompRealm({ isolationMode: 'compartment' });
		try {
			assert.equal(
				realm.evaluate('globalThis === window && window === self'),
				true,
			);
			for (const locked of ['NaN', 'Infinity', 'undefined']) {
				assert.equal(
					realm.evaluate(
						`const d = Object.getOwnPropertyDescriptor(globalThis, ${JSON.stringify(locked)}); Boolean(d && d.writable === false && d.configurable === false && d.enumerable === false)`,
					),
					true,
				);
			}
			assert.equal(
				realm.evaluate(
					`const d = Object.getOwnPropertyDescriptor(globalThis, 'Map'); Boolean(d && d.value === Map && d.writable === true && d.configurable === true && d.enumerable === false)`,
				),
				true,
			);
			assert.equal(
				realm.evaluate('Object.keys(globalThis).includes("Array")'),
				false,
			);
			assert.equal(
				realm.evaluate('Reflect.ownKeys(globalThis).includes("Array")'),
				true,
			);
			assert.equal(
				realm.evaluate(
					'delete globalThis.Map && !("Map" in globalThis) && globalThis.Map === undefined',
				),
				true,
			);
			assert.equal(
				realm.evaluate('globalThis.__w32_test__ = 99; globalThis.__w32_test__'),
				99,
			);
			assert.equal('__w32_test__' in globalThis, false);
		} finally {
			realm.dispose();
		}

		// When an explicit initialSandbox is passed to createRealmBackend('compartment', sandbox),
		// it must NOT be mutated with non-enumerable intrinsics.
		const sandbox = { count: 1 };
		const backend = realmMod.createRealmBackend('compartment', sandbox);
		try {
			assert.equal(
				Object.prototype.hasOwnProperty.call(sandbox, 'Array'),
				false,
			);
			assert.equal(
				backend.evalRaw('Array.isArray([1, 2]) && count === 1'),
				true,
			);
		} finally {
			backend.dispose();
		}
	});

	test('static with(Proxy) fallback runner handles direct eval, re-entrant eval, and hides internal payload name', () => {
		const realm = new realmMod.StompRealm({
			isolationMode: 'compartment',
			allowSloppyScripts: true,
			prelowerCompartment: false,
		});
		try {
			assert.equal(realm.evaluate('typeof __stomp_eval_src__'), 'undefined');
			assert.equal(realm.evaluate('eval("20 + 22")'), 42);
			assert.equal(realm.evaluate('eval("eval(\\"6 * 7\\")")'), 42);
			assert.equal(realm.evaluate('typeof process'), 'undefined');
			realm.evaluate('var w32FallbackVar = 123;\n;undefined;');
			assert.equal(realm.evaluate('w32FallbackVar'), 123);
		} finally {
			realm.dispose();
		}
	});

	test('large-script cache key distinguishes identical-length scripts differing only in the middle and hits cache on repeat', () => {
		const realm = new realmMod.StompRealm({
			isolationMode: 'compartment',
			allowSloppyScripts: true,
		});
		try {
			const pad = '/*'.padEnd(40000, 'a') + '*/\n';
			const s1 = `${pad}var __mid = 111; __mid;\n${pad}`;
			const s2 = `${pad}var __mid = 222; __mid;\n${pad}`;
			assert.equal(s1.length, s2.length);
			assert.ok(s1.length > 65536);
			assert.equal(realm.evaluate(s1), 111);
			assert.equal(realm.evaluate(s1), 111);
			assert.equal(realm.evaluate(s2), 222);
			assert.equal(realm.evaluate(s2), 222);
			const st = realm.stats();
			assert.equal(st.evaluations, 4);
			assert.equal(st.cacheHits, 2);
			assert.equal(st.cacheMisses, 2);
		} finally {
			realm.dispose();
		}
	});

	test('perf sanity: 2 MB bundle evaluates quickly in vm cold, compartment warm, and fallback modes', () => {
		const bundle2MB = makeSyntheticBundle(2 * 1024 * 1024);

		// 1. vm cold (fastRewriteTypeofDocumentAll skips full JS tokenizer)
		const vmRealm = new realmMod.StompRealm({
			isolationMode: 'vm',
			allowSloppyScripts: true,
		});
		try {
			const t0 = performance.now();
			vmRealm.evaluate(bundle2MB);
			const vmColdMs = performance.now() - t0;
			assert.ok(
				vmColdMs < 1500,
				`Expected 2 MB vm cold evaluate < 1500ms, got ${vmColdMs.toFixed(1)}ms`,
			);
		} finally {
			vmRealm.dispose();
		}

		// 2. compartment cold + warm (fast sampled hash + zero-Proxy global)
		const compRealm = new realmMod.StompRealm({
			isolationMode: 'compartment',
			allowSloppyScripts: true,
		});
		try {
			compRealm.evaluate(bundle2MB);
			const t0 = performance.now();
			compRealm.evaluate(bundle2MB);
			const compWarmMs = performance.now() - t0;
			assert.ok(
				compWarmMs < 100,
				`Expected 2 MB compartment warm evaluate < 100ms, got ${compWarmMs.toFixed(1)}ms`,
			);
		} finally {
			compRealm.dispose();
		}

		// 3. compartment fallback (with(Proxy)) on 2 MB bundle with direct eval
		const fallbackBundle = makeSyntheticBundle(2 * 1024 * 1024, {
			includeDirectEval: true,
		});
		const fbRealm = new realmMod.StompRealm({
			isolationMode: 'compartment',
			allowSloppyScripts: true,
		});
		try {
			const t0 = performance.now();
			fbRealm.evaluate(fallbackBundle);
			const fbMs = performance.now() - t0;
			assert.ok(
				fbMs < 1500,
				`Expected 2 MB compartment fallback evaluate < 1500ms, got ${fbMs.toFixed(1)}ms`,
			);
		} finally {
			fbRealm.dispose();
		}
	});
});
