import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadOriginFrom() {
	const outDir = join(
		tmpdir(),
		`stomp-origin-from-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'originFrom.mjs');
	await esbuild.build({
		entryPoints: ['src/inject/originFrom.ts'],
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

test('originFrom: handles own global, Window, Anchor/Area, MessageEvent, and opaque caching', async () => {
	const { mod, cleanup } = await loadOriginFrom();
	try {
		class FakeOrigin {
			constructor() {
				this.opaque = true;
			}
		}
		const fromCalls = [];
		const nativeFrom = function (value) {
			fromCalls.push(value);
			if (value === null) throw new TypeError('cannot extract origin');
			return { extractedFrom: value };
		};
		const globalObj = {};
		const client = {
			global: globalObj,
			url: { url: new URL('https://app.example/page') },
			names: { client: '$client' },
		};
		const hook = mod.originFrom(client, nativeFrom, FakeOrigin);

		// Own global returns real origin.
		assert.deepEqual(hook(nativeFrom, FakeOrigin, [globalObj]), {
			extractedFrom: 'https://app.example',
		});

		// Opaque global returns stable cached new Origin().
		const opaqueGlobal = {};
		const opaqueClient = {
			global: opaqueGlobal,
			origin: 'null',
			url: { url: new URL('https://app.example/') },
			names: { client: '$client' },
		};
		const opaqueHook = mod.originFrom(opaqueClient, nativeFrom, FakeOrigin);
		const o1 = opaqueHook(nativeFrom, FakeOrigin, [opaqueGlobal]);
		const o2 = opaqueHook(nativeFrom, FakeOrigin, [opaqueGlobal]);
		assert.equal(o1, o2);
		assert.ok(o1 instanceof FakeOrigin);

		// [object Window]: same-origin succeeds; cross-origin/opaque/missing client refuse.
		const sameWin = {
			[Symbol.toStringTag]: 'Window',
		};
		sameWin.$client = {
			global: sameWin,
			url: { url: new URL('https://app.example/frame') },
		};
		assert.deepEqual(hook(nativeFrom, FakeOrigin, [sameWin]), {
			extractedFrom: 'https://app.example',
		});

		const crossWin = { [Symbol.toStringTag]: 'Window' };
		crossWin.$client = {
			global: crossWin,
			url: { url: new URL('https://other.example/') },
		};
		assert.throws(() => hook(nativeFrom, FakeOrigin, [crossWin]), TypeError);

		const foreignWin = { [Symbol.toStringTag]: 'Window' };
		assert.throws(() => hook(nativeFrom, FakeOrigin, [foreignWin]), TypeError);

		// [object HTMLAnchorElement] and [object HTMLAreaElement] read href from prototype getter.
		class FakeAnchor {
			get [Symbol.toStringTag]() {
				return 'HTMLAnchorElement';
			}
			get href() {
				return 'https://target.example/path';
			}
		}
		assert.deepEqual(hook(nativeFrom, FakeOrigin, [new FakeAnchor()]), {
			extractedFrom: 'https://target.example/path',
		});

		class ThrowingArea {
			get [Symbol.toStringTag]() {
				return 'HTMLAreaElement';
			}
			get href() {
				throw new Error('boom');
			}
		}
		assert.throws(
			() => hook(nativeFrom, FakeOrigin, [new ThrowingArea()]),
			TypeError,
		);

		// [object MessageEvent]: empty returns native extracted; 'null' caches opaque; origin calls from().
		class FakeMsg {
			constructor(orig) {
				this._o = orig;
			}
			get [Symbol.toStringTag]() {
				return 'MessageEvent';
			}
			get origin() {
				return this._o;
			}
		}
		assert.deepEqual(hook(nativeFrom, FakeOrigin, [new FakeMsg('')]), {
			extractedFrom: new FakeMsg(''),
		});
		const nullMsg = new FakeMsg('null');
		assert.equal(
			hook(nativeFrom, FakeOrigin, [nullMsg]),
			hook(nativeFrom, FakeOrigin, [nullMsg]),
		);
		assert.deepEqual(
			hook(nativeFrom, FakeOrigin, [new FakeMsg('https://sender.example')]),
			{ extractedFrom: 'https://sender.example' },
		);

		// Unrelated values return native extracted.
		assert.deepEqual(hook(nativeFrom, FakeOrigin, ['https://x.example']), {
			extractedFrom: 'https://x.example',
		});
	} finally {
		cleanup();
	}
});
