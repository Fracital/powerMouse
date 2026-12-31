import assert from 'node:assert/strict';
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

function makeStoredZip(entries) {
	const enc = new TextEncoder();
	const locals = [];
	const centrals = [];
	let offset = 0;

	for (const [name, content] of entries) {
		const nameBytes = enc.encode(name);
		const data = content instanceof Uint8Array ? content : enc.encode(content);
		const local = new Uint8Array(30 + nameBytes.length + data.length);
		const lv = new DataView(local.buffer);
		lv.setUint32(0, 0x04034b50, true);
		lv.setUint16(4, 20, true);
		lv.setUint16(8, 0, true); // stored
		lv.setUint32(18, data.length, true);
		lv.setUint32(22, data.length, true);
		lv.setUint16(26, nameBytes.length, true);
		local.set(nameBytes, 30);
		local.set(data, 30 + nameBytes.length);
		locals.push(local);

		const central = new Uint8Array(46 + nameBytes.length);
		const cv = new DataView(central.buffer);
		cv.setUint32(0, 0x02014b50, true);
		cv.setUint16(4, 20, true);
		cv.setUint16(6, 20, true);
		cv.setUint16(10, 0, true);
		cv.setUint32(20, data.length, true);
		cv.setUint32(24, data.length, true);
		cv.setUint16(28, nameBytes.length, true);
		cv.setUint32(42, offset, true);
		central.set(nameBytes, 46);
		centrals.push(central);

		offset += local.length;
	}

	const centralSize = centrals.reduce((n, b) => n + b.length, 0);
	const eocd = new Uint8Array(22);
	const ev = new DataView(eocd.buffer);
	ev.setUint32(0, 0x06054b50, true);
	ev.setUint16(8, entries.length, true);
	ev.setUint16(10, entries.length, true);
	ev.setUint32(12, centralSize, true);
	ev.setUint32(16, offset, true);

	const out = new Uint8Array(offset + centralSize + eocd.length);
	let pos = 0;
	for (const part of [...locals, ...centrals, eocd]) {
		out.set(part, pos);
		pos += part.length;
	}
	return out;
}

test('server extensions serve: serviceWorkerDocument module and classic modes', async () => {
	const { mod, cleanup } = await loadModule(
		'src/server/extensions/serve.ts',
		'extSwDoc',
	);
	try {
		const id = 'a'.repeat(32);
		const modHtml = await mod.serviceWorkerDocument({
			record: {
				id,
				manifest: { background: { service_worker: '/sw.js', type: 'module' } },
			},
		});
		assert.equal(
			modHtml.includes('<script type="module" src="/sw.js"></script>'),
			true,
		);
		assert.equal(modHtml.includes('content="[]"'), true);

		const classicHtml = await mod.serviceWorkerDocument({
			record: {
				id,
				manifest: { background: { service_worker: 'bg/sw.js' } },
			},
		});
		assert.equal(
			classicHtml.includes('<script src="/bg/sw.js"></script>'),
			true,
		);
		assert.equal(classicHtml.includes('type="module"'), false);
	} finally {
		cleanup();
	}
});

test('server extensions packages: readPackage parses stored zip and rejects bad bytes', async () => {
	const { mod, cleanup } = await loadModule(
		'src/server/extensions/packages.ts',
		'extReadPkg',
	);
	try {
		const manifest = JSON.stringify({
			manifest_version: 3,
			name: 'ZipExt',
			version: '2.0',
		});
		const zip = makeStoredZip([
			['dir/', ''],
			['__MACOSX/._manifest.json', 'junk'],
			['manifest.json', manifest],
			['bg.js', 'console.log(1);'],
		]);
		const pkg = await mod.readPackage(zip, 'ext.zip');
		assert.equal(pkg.manifest.name, 'ZipExt');
		assert.equal(pkg.manifest.version, '2.0');
		assert.ok(pkg.index['manifest.json']);
		assert.ok(pkg.index['bg.js']);
		assert.equal(pkg.index['__MACOSX/._manifest.json'], undefined);
		assert.equal(pkg.index['dir/'], undefined);

		await assert.rejects(
			() => mod.readPackage(new Uint8Array([1, 2, 3, 4]), 'broken.zip'),
			/neither a \.crx nor a \.zip/,
		);
	} finally {
		cleanup();
	}
});
