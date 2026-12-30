import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule(entry, name) {
	const outDir = join(
		tmpdir(),
		`stomp-${name}-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, `${name}.mjs`);
	await esbuild.build({
		entryPoints: [entry],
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

const b64url = (alg, bytes) =>
	createHash(alg)
		.update(bytes)
		.digest('base64')
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=+$/, '');

test('server integrity: integrityHolds matches strongest algorithm and falls back without crypto.subtle', async () => {
	const { mod, cleanup } = await loadModule(
		'src/server/integrity.ts',
		'integrity',
	);
	try {
		const bytes = new TextEncoder().encode('hello sri');
		const h256 = b64url('sha256', bytes);
		const h384 = b64url('sha384', bytes);
		const h512 = b64url('sha512', bytes);
		const bad384 = b64url('sha384', new Uint8Array([0, 1, 2]));
		const bad512 = b64url('sha512', new Uint8Array([0, 1, 2]));

		assert.equal(await mod.integrityHolds(bytes, ''), true);
		assert.equal(await mod.integrityHolds(bytes, 'invalid-mark'), true);
		assert.equal(await mod.integrityHolds(bytes, `256-${h256}`), true);
		assert.equal(
			await mod.integrityHolds(
				bytes,
				`256-${b64url('sha256', new Uint8Array([9]))}`,
			),
			false,
		);
		// multiple digests of strongest algorithm: any match succeeds
		assert.equal(
			await mod.integrityHolds(bytes, `384-${bad384}.384-${h384}`),
			true,
		);
		// stronger algorithm overrides weaker matching digest
		assert.equal(
			await mod.integrityHolds(bytes, `256-${h256}.512-${bad512}`),
			false,
		);
		assert.equal(
			await mod.integrityHolds(bytes, `256-${h256}.512-${h512}`),
			true,
		);

		// fallback when crypto.subtle is unavailable
		const desc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
		Object.defineProperty(globalThis, 'crypto', {
			value: undefined,
			configurable: true,
		});
		try {
			assert.equal(await mod.integrityHolds(bytes, `256-${h256}`), true);
			assert.equal(await mod.integrityHolds(bytes, `512-${bad512}`), false);
		} finally {
			if (desc) Object.defineProperty(globalThis, 'crypto', desc);
		}
	} finally {
		cleanup();
	}
});

test('server fieldList: returns lowercased sorted header entries', async () => {
	const { mod, cleanup } = await loadModule(
		'src/server/fieldList.ts',
		'fieldList',
	);
	try {
		const headers = new Headers();
		headers.append('X-Beta', '1');
		headers.append('X-Alpha', '2');
		headers.append('X-Alpha', '3');
		assert.deepEqual(mod.fieldList(headers), [
			['x-alpha', '2, 3'],
			['x-beta', '1'],
		]);
		assert.deepEqual(mod.fieldList(new Headers()), []);
	} finally {
		cleanup();
	}
});
