import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w601-beh-'));
	const out = path.join(dir, 'wp.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualDOMException maps legacy codes, defaults fields, and resists prototype key lookups', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const def = new mod.VirtualDOMException();
		assert.equal(def instanceof Error, true);
		assert.equal(def.message, '');
		assert.equal(def.name, 'Error');
		assert.equal(def.code, 0);

		const known = [
			['IndexSizeError', 1],
			['HierarchyRequestError', 3],
			['WrongDocumentError', 4],
			['InvalidCharacterError', 5],
			['NoModificationAllowedError', 7],
			['NotFoundError', 8],
			['NotSupportedError', 9],
			['InvalidStateError', 11],
			['SyntaxError', 12],
			['InvalidModificationError', 13],
			['NamespaceError', 14],
			['InvalidAccessError', 15],
			['TypeMismatchError', 17],
			['SecurityError', 18],
			['NetworkError', 19],
			['AbortError', 20],
			['URLMismatchError', 21],
			['QuotaExceededError', 22],
			['TimeoutError', 23],
			['InvalidNodeTypeError', 24],
			['DataCloneError', 25],
		];
		for (const [name, code] of known) {
			const ex = new mod.VirtualDOMException('msg', name);
			assert.equal(ex.name, name);
			assert.equal(ex.message, 'msg');
			assert.equal(ex.code, code);
		}

		for (const unknown of [
			'CustomError',
			'toString',
			'__proto__',
			'constructor',
		]) {
			const ex = new mod.VirtualDOMException('x', unknown);
			assert.equal(ex.code, 0);
		}
	} finally {
		await cleanup();
	}
});
