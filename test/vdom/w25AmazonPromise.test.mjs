import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const bundlePath = `${outDir}w25-amazon-promise-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export { StompRealm } from './src/realm/StompRealm.ts';
			export { createRestrictedWindowProxy } from './src/vdom/WindowProxy.ts';
		`,
		resolveDir: root,
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	outfile: bundlePath,
	logLevel: 'silent',
});

const { StompRealm, createRestrictedWindowProxy } = await import(
	pathToFileURL(bundlePath).href
);

function createCompartmentRealm() {
	return new StompRealm({
		isolationMode: 'compartment',
		origin: 'https://www.amazon.com',
		url: 'https://www.amazon.com/',
		allowSloppyScripts: false,
	});
}

describe('w25 Amazon Promise Proxy set trap', () => {
	test('repeated globalThis.Promise assignment keeps writable/configurable descriptor', () => {
		const realm = createCompartmentRealm();
		try {
			const g = realm.globalThis;
			const P1 = class Promise1 {};
			const P2 = class Promise2 {};

			g.Promise = P1;
			assert.equal(g.Promise, P1);
			assert.deepEqual(Object.getOwnPropertyDescriptor(g, 'Promise'), {
				value: P1,
				writable: true,
				enumerable: false,
				configurable: true,
			});

			g.Promise = P2;
			assert.equal(g.Promise, P2);
			assert.deepEqual(Object.getOwnPropertyDescriptor(g, 'Promise'), {
				value: P2,
				writable: true,
				enumerable: false,
				configurable: true,
			});
		} finally {
			realm.dispose();
		}
	});

	test('repeated bare Promise assignment inside compartment scripts succeeds', () => {
		const realm = createCompartmentRealm();
		try {
			const raw = realm.evaluate(`
				'use strict';
				class FirstPromise {}
				class SecondPromise {}
				Promise = FirstPromise;
				const firstDesc = Object.getOwnPropertyDescriptor(globalThis, 'Promise');
				Promise = SecondPromise;
				const secondDesc = Object.getOwnPropertyDescriptor(globalThis, 'Promise');
				JSON.stringify({
					firstWritable: firstDesc && firstDesc.writable,
					firstConfigurable: firstDesc && firstDesc.configurable,
					firstEnumerable: firstDesc && firstDesc.enumerable,
					secondWritable: secondDesc && secondDesc.writable,
					secondConfigurable: secondDesc && secondDesc.configurable,
					isSecond: Promise === SecondPromise,
				});
			`);
			const res = JSON.parse(raw);
			assert.equal(res.firstWritable, true);
			assert.equal(res.firstConfigurable, true);
			assert.equal(res.firstEnumerable, false);
			assert.equal(res.secondWritable, true);
			assert.equal(res.secondConfigurable, true);
			assert.equal(res.isSecond, true);
		} finally {
			realm.dispose();
		}
	});

	test('repeated Promise assignment via createRestrictedWindowProxy delegates cleanly', () => {
		const realm = createCompartmentRealm();
		try {
			const proxy = createRestrictedWindowProxy({
				getCallerOrigin: () => 'https://www.amazon.com',
				getTargetOrigin: () => 'https://www.amazon.com',
				getSameOriginWindow: () => realm.globalThis,
				navigateFn: () => {},
			});
			const P1 = class Promise1 {};
			const P2 = class Promise2 {};

			proxy.Promise = P1;
			assert.equal(realm.globalThis.Promise, P1);
			proxy.Promise = P2;
			assert.equal(realm.globalThis.Promise, P2);
		} finally {
			realm.dispose();
		}
	});

	test('Object.defineProperty preserves intrinsic defaults and respects explicit non-writable lock', () => {
		const realm = createCompartmentRealm();
		try {
			const g = realm.globalThis;
			const P1 = class Promise1 {};
			const P2 = class Promise2 {};
			const P3 = class Promise3 {};

			Object.defineProperty(g, 'Promise', { value: P1 });
			assert.deepEqual(Object.getOwnPropertyDescriptor(g, 'Promise'), {
				value: P1,
				writable: true,
				enumerable: false,
				configurable: true,
			});

			g.Promise = P2;
			assert.equal(g.Promise, P2);

			// Explicitly lock as non-writable and non-configurable.
			Object.defineProperty(g, 'Promise', {
				value: P2,
				writable: false,
				configurable: false,
			});
			assert.throws(() => {
				'use strict';
				g.Promise = P3;
			}, TypeError);
			assert.equal(g.Promise, P2);
		} finally {
			realm.dispose();
		}
	});

	test('locked intrinsics (NaN, Infinity, undefined) remain non-writable and non-configurable', () => {
		const realm = createCompartmentRealm();
		try {
			const g = realm.globalThis;
			for (const name of ['NaN', 'Infinity', 'undefined']) {
				const desc = Object.getOwnPropertyDescriptor(g, name);
				assert.equal(desc?.writable, false);
				assert.equal(desc?.configurable, false);
				assert.throws(() => {
					'use strict';
					g[name] = 123;
				}, TypeError);
			}
			// Re-defining with identical attributes succeeds per ECMA-262.
			assert.equal(
				Reflect.defineProperty(g, 'NaN', {
					value: NaN,
					writable: false,
					enumerable: false,
					configurable: false,
				}),
				true,
			);
		} finally {
			realm.dispose();
		}
	});

	test('repeated assignment to other intrinsics and self-aliases stays writable', () => {
		const realm = createCompartmentRealm();
		try {
			const g = realm.globalThis;
			const M1 = class Map1 {};
			const M2 = class Map2 {};
			g.Map = M1;
			g.Map = M2;
			assert.equal(g.Map, M2);
			assert.equal(Object.getOwnPropertyDescriptor(g, 'Map')?.writable, true);

			// Writing a custom object to `backing.URL` twice also works.
			const U1 = class URL1 {};
			const U2 = class URL2 {};
			g.URL = U1;
			g.URL = U2;
			assert.equal(g.URL, U2);
			assert.equal(Object.getOwnPropertyDescriptor(g, 'URL')?.writable, true);
		} finally {
			realm.dispose();
		}
	});
});
