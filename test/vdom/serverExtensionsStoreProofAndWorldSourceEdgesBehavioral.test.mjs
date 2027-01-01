import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

let instanceSeq = 0;

async function loadModule(relPath, stubs = {}) {
	const seq = ++instanceSeq;
	const absEntry = path.resolve(relPath);
	const plugin = {
		name: 'stub-loader',
		setup(build) {
			build.onResolve({ filter: /.*/ }, (args) => {
				if (Object.prototype.hasOwnProperty.call(stubs, args.path)) {
					return { path: args.path, namespace: 'stub' };
				}
				return null;
			});
			build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
				contents: stubs[args.path],
				loader: 'js',
			}));
		},
	};
	const built = await esbuild.build({
		stdin: {
			contents: `// instance ${seq}\nexport * from ${JSON.stringify(absEntry)};\n`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [plugin],
	});
	const code = built.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${seq}`;
	return import(url);
}

function encodeVarint(n) {
	const out = [];
	let v = n;
	do {
		let b = v & 0x7f;
		v = Math.floor(v / 128);
		if (v > 0) b |= 0x80;
		out.push(b);
	} while (v > 0);
	return Uint8Array.from(out);
}

function concatBytes(...parts) {
	const total = parts.reduce((sum, p) => sum + p.length, 0);
	const out = new Uint8Array(total);
	let off = 0;
	for (const p of parts) {
		out.set(p, off);
		off += p.length;
	}
	return out;
}

function pbField(fieldNum, data) {
	return concatBytes(
		encodeVarint(fieldNum * 8 + 2),
		encodeVarint(data.length),
		data,
	);
}

function makeCrx3(headerBytes, zipBytes, version = 3, magic = 0x34327243) {
	const prefix = new Uint8Array(12);
	const dv = new DataView(prefix.buffer);
	dv.setUint32(0, magic, true);
	dv.setUint32(4, version, true);
	dv.setUint32(8, headerBytes.length, true);
	return concatBytes(prefix, headerBytes, zipBytes);
}

test('extensions/storeProof rejects malformed headers, embedded ZIP markers, bad signatures, and missing publisher proof', async () => {
	const [{ verifyStorePackage }, { idFromBytes }] = await Promise.all([
		loadModule('src/server/extensions/storeProof.ts'),
		loadModule('src/extensions/crx.ts'),
	]);

	const errRe = /Invalid Chrome Web Store package signature/;

	// Header shape checks.
	await assert.rejects(
		() => verifyStorePackage(new Uint8Array(4), 'a'.repeat(32)),
		errRe,
	);
	await assert.rejects(
		() =>
			verifyStorePackage(
				makeCrx3(new Uint8Array(4), new Uint8Array([1]), 2),
				'a'.repeat(32),
			),
		errRe,
	);
	await assert.rejects(
		() =>
			verifyStorePackage(
				makeCrx3(new Uint8Array(4), new Uint8Array([1]), 3, 0x12345678),
				'a'.repeat(32),
			),
		errRe,
	);
	await assert.rejects(
		() =>
			verifyStorePackage(
				makeCrx3(new Uint8Array(10), new Uint8Array(0)),
				'a'.repeat(32),
			),
		errRe,
	);

	// Embedded EOCD signature inside CRX3 header is rejected.
	const evilHeader = new Uint8Array([0x50, 0x4b, 0x05, 0x06, 0x00]);
	await assert.rejects(
		() =>
			verifyStorePackage(
				makeCrx3(evilHeader, new Uint8Array([1])),
				'a'.repeat(32),
			),
		errRe,
	);

	// Invalid protobuf wire type.
	await assert.rejects(
		() =>
			verifyStorePackage(
				makeCrx3(new Uint8Array([0x08, 0x01]), new Uint8Array([1])),
				'a'.repeat(32),
			),
		errRe,
	);

	// Real RSA-2048 developer signature, valid CRX id, missing publisher proof -> rejected.
	const keyPair = await crypto.subtle.generateKey(
		{
			name: 'RSASSA-PKCS1-v1_5',
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: 'SHA-256',
		},
		true,
		['sign', 'verify'],
	);
	const spki = new Uint8Array(
		await crypto.subtle.exportKey('spki', keyPair.publicKey),
	);
	const spkiHash = new Uint8Array(await crypto.subtle.digest('SHA-256', spki));
	const crxIdBytes = spkiHash.subarray(0, 16);
	const crxId = idFromBytes(spkiHash);
	const signedHeader = pbField(1, crxIdBytes);
	const zipBytes = new TextEncoder().encode('PK\x03\x04fakezip');
	const lenPrefix = new Uint8Array(4);
	new DataView(lenPrefix.buffer).setUint32(0, signedHeader.length, true);
	const signedData = concatBytes(
		new TextEncoder().encode('CRX3 SignedData\0'),
		lenPrefix,
		signedHeader,
		zipBytes,
	);
	const sig = new Uint8Array(
		await crypto.subtle.sign(
			{ name: 'RSASSA-PKCS1-v1_5' },
			keyPair.privateKey,
			signedData,
		),
	);
	const proof = concatBytes(pbField(1, spki), pbField(2, sig));
	const header = concatBytes(pbField(2, proof), pbField(10000, signedHeader));
	const crx = makeCrx3(header, zipBytes);

	// Missing publisher proof is rejected.
	await assert.rejects(() => verifyStorePackage(crx, crxId), errRe);

	// Wrong expected ID is rejected.
	await assert.rejects(() => verifyStorePackage(crx, 'b'.repeat(32)), errRe);

	// Tampered ZIP byte is rejected.
	const tampered = crx.slice();
	tampered[tampered.length - 1] ^= 0xff;
	await assert.rejects(() => verifyStorePackage(tampered, crxId), errRe);
});

test('extensions/worldSource covers tokenize, worldScript, and worldModule rewriting', async () => {
	const mod = await loadModule('src/server/extensions/worldSource.ts');

	// tokenize: regex vs division, templates, comments, optional chaining before digit.
	const tokens = mod.tokenize(
		'return /a\\/b[c/d]/gi; const x = a / b; const t = `hi ${1 + `nested ${2}`}!`; const y = o?.1:2;',
	);
	assert.equal(
		tokens.find((t) => t.kind === 'o' && t.text.startsWith('/a')).text,
		'/a\\/b[c/d]/gi',
	);
	assert.ok(tokens.some((t) => t.kind === 'p' && t.text === '/'));
	assert.ok(tokens.some((t) => t.kind === 'p' && t.text === '?'));
	assert.equal(tokens.filter((t) => t.kind === 't').length, 4);

	// worldScript: rewrites import() call only, leaves member calls, method defs, strings, and comments alone.
	const ws = mod.worldScript(
		'import("a.js"); obj.import("b.js"); obj?.import("c.js"); class C { import() {} } // import("d.js")\n"import(e)"',
	);
	assert.equal(ws.startsWith('$world$import("a.js");'), true);
	assert.ok(ws.includes('obj.import("b.js")'));
	assert.ok(ws.includes('obj?.import("c.js")'));
	assert.ok(ws.includes('class C { import() {} }'));
	assert.ok(ws.includes('// import("d.js")'));
	assert.ok(ws.includes('"import(e)"'));

	// worldModule: static imports, re-exports, local exports, import.meta, dynamic import, with($world$scope), sourceURL escaping.
	const src = [
		"import 'side';",
		"import def, { a as a1 }, * as ns from 'dep' with { type: 'json' };",
		"export * from 're1';",
		"export * as reNs from 're2';",
		"export { x as y } from 're3';",
		'export const { p, q: r = 1, ...rest } = obj;',
		'export async function* gen() { return import.meta.url; }',
		'export default function myDef() { return import("./dyn.js"); }',
		'export { p as "p space" };',
	].join('\n');
	const out = mod.worldModule(src, 'chrome-extension://abc/my file.js');
	assert.ok(out.includes('//# sourceURL=chrome-extension://abc/my%20file.js'));
	const descText = out.slice(0, out.lastIndexOf('\n//# sourceURL='));
	const desc = (0, eval)(descText);
	assert.deepEqual(desc.i, ['side', 'dep', 're1', 're2', 're3']);
	assert.deepEqual(desc.b, [
		[1, 'default', 'def'],
		[1, 'a', 'a1'],
		[1, '*', 'ns'],
	]);
	assert.deepEqual(desc.r, [
		[2, '*', null],
		[3, '*', 'reNs'],
		[4, 'x', 'y'],
	]);
	const fnSrc = desc.f.toString();
	assert.ok(fnSrc.includes('with ($world$scope)'));
	assert.ok(fnSrc.includes('$world$meta.url'));
	assert.ok(fnSrc.includes('$world$import("./dyn.js")'));
	assert.ok(fnSrc.includes('"p space": () => p'));
	assert.ok(fnSrc.includes('"default": () => myDef'));
	assert.ok(fnSrc.includes('"gen": () => gen'));
	assert.ok(fnSrc.includes('"r": () => r'));
	assert.ok(fnSrc.includes('"rest": () => rest'));

	// Without bindings, worldModule omits `with ($world$scope)`.
	const noBindOut = mod.worldModule('export const v = 42;', 'ext://x/m.js');
	const noBindDesc = (0, eval)(
		noBindOut.slice(0, noBindOut.lastIndexOf('\n//# sourceURL=')),
	);
	assert.equal(noBindDesc.f.toString().includes('with ($world$scope)'), false);
});
