import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function load(entry) {
	const out = await esbuild.build({
		entryPoints: [path.join(root, entry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('scriptLead emits distinct bootstraps for classic, module, worker, workerModule, and workletModule', async () => {
	const [{ scriptLead }, { default: StompURL }, Codecs] = await Promise.all([
		load('src/scriptLead.ts'),
		load('src/StompURL.ts'),
		load('src/Codecs.ts'),
	]);
	const config = {
		directory: '/stomp/tab1/',
		scope: '/stomp/',
		codec: new Codecs.Base64Codec(''),
	};
	const url = new StompURL(
		'https://a.test/app.js',
		config.codec,
		config.directory,
	);

	const classic = scriptLead(url, config, 'generic', '/*P*/');
	assert.equal(classic, '/*P*/');

	const worker = scriptLead(url, config, 'worker', '/*W*/');
	assert.ok(worker.includes('importScripts('));
	assert.ok(worker.includes('createClient('));
	assert.ok(worker.endsWith('/*W*/'));

	const workerMod = scriptLead(url, config, 'workerModule', '/*WM*/');
	assert.ok(workerMod.includes('await fetch('));
	assert.ok(workerMod.includes('import.meta.url = "https://a.test/app.js"'));
	assert.ok(workerMod.includes('import.meta.resolve'));
	assert.ok(workerMod.endsWith('/*WM*/'));

	const worklet = scriptLead(url, config, 'workletModule', '/*WL*/');
	assert.ok(worklet.includes('function $s$j()'));
	assert.ok(worklet.includes('import.meta.url = "https://a.test/app.js"'));
	assert.ok(!worklet.includes('importScripts('));
	assert.ok(worklet.endsWith('/*WL*/'));
});

test('workletAccess runtime API performs member access, calls, constructors, refs, and import options', async () => {
	const { workletAccess } = await load('src/workletLead.ts');
	const code = workletAccess('$w$');
	const api = new Function(`${code}\nreturn $w$();`)();
	assert.equal(Object.isFrozen(api), true);

	const obj = { a: 1, b: (x) => x + 10 };
	assert.equal(api.get2(obj, 'a', 'obj.a', false), 1);
	assert.equal(api.get2(null, 'a', 'obj?.a', true), undefined);
	assert.equal(api.call2(obj, 'b', [5], 'obj.b(5)', 0), 15);
	assert.equal(api.call2(null, 'b', [5], 'obj?.b(5)', 1), undefined);
	assert.equal(api.call2(obj, 'missing', [], 'obj.missing?.()', 2), undefined);
	assert.throws(
		() => api.call2(obj, 'a', [], 'obj.a()', 0),
		/obj\.a is not a function/,
	);
	assert.throws(
		() => api.fnew(() => {}, [], 'new arrow()'),
		/arrow is not a constructor/,
	);
	assert.equal(api.fnew(Date, [0], 'new Date(0)').getTime(), 0);

	let slot = 3;
	const ref = api.ref1(slot, (v) => {
		slot = v;
	});
	assert.equal(ref.value, 3);
	ref.value = 9;
	assert.equal(slot, 9);

	assert.equal(
		api.importRoute('https://a.test/', './m.js', { with: { type: 'json' } }),
		'./m.js',
	);
	assert.deepEqual(api.importOptions(), { with: { type: 'json' } });
	assert.equal(api.importOptions(), undefined);

	assert.equal(String(api.scoped()), '[object Object]');
	assert.equal(api.isEval(), false);
});

test('sri normalizes base64, emits marks, marks routed URLs idempotently, and picks strongest algorithm', async () => {
	const {
		base64Standard,
		integrityMark,
		markIntegrity,
		splitIntegrityMark,
		strongestItems,
		INTEGRITY_MARK,
		NO_INTEGRITY,
	} = await load('src/sri.ts');

	assert.equal(base64Standard('ab-cd_ef'), 'ab+cd/ef');
	assert.equal(base64Standard('abc'), 'abc=');
	assert.equal(integrityMark(null), '');
	assert.equal(integrityMark('   '), INTEGRITY_MARK + NO_INTEGRITY);
	assert.equal(
		integrityMark('sha256-ab+cd/ef== sha384-xyz='),
		`${INTEGRITY_MARK}256-ab-cd_ef.384-xyz`,
	);

	const routed = 'https://proxy.test/stomp/tab1/js/abc';
	const marked = markIntegrity(routed, 'sha256-abcd', '/stomp/tab1/');
	assert.equal(marked, 'https://proxy.test/stomp/tab1/js;sri=256-abcd/abc');
	assert.equal(markIntegrity(marked, 'sha256-abcd', '/stomp/tab1/'), marked);
	assert.equal(
		markIntegrity('data:text/javascript,1', 'sha256-abcd', '/stomp/tab1/'),
		'data:text/javascript,1',
	);
	assert.deepEqual(splitIntegrityMark('js;sri=256-abcd'), ['js', '256-abcd']);
	assert.deepEqual(splitIntegrityMark('js'), ['js', '']);

	const strongest = strongestItems(
		'sha256-AAAA sha512-BBBB sha384-CCCC sha512-DDDD',
	);
	assert.deepEqual(
		strongest.map((i) => i.algorithm),
		['sha512', 'sha512'],
	);
});

test('sriDigest validates real SHA digests, produces refusalBytes, and checks data URLs', async () => {
	const { integrityHoldsSync, refusalBytes, dataURLBytes, dataIntegrity } =
		await load('src/sriDigest.ts');

	const payload = new TextEncoder().encode('console.log(1);');
	const sha256 = crypto.createHash('sha256').update(payload).digest('base64');
	const sha384 = crypto.createHash('sha384').update(payload).digest('base64');
	const meta = `sha256-${sha256} sha384-${sha384}`;

	assert.equal(integrityHoldsSync(payload, meta), true);
	assert.equal(
		integrityHoldsSync(new TextEncoder().encode('other'), meta),
		false,
	);
	assert.equal(integrityHoldsSync(payload, 'invalid'), true);

	const refused = refusalBytes(meta);
	assert.ok(refused instanceof Uint8Array);
	assert.equal(integrityHoldsSync(refused, meta), false);
	assert.equal(refusalBytes('invalid'), null);

	const dataUrl = `data:text/javascript;base64,${Buffer.from(payload).toString('base64')}`;
	assert.deepEqual(dataURLBytes(dataUrl), payload);
	assert.equal(dataIntegrity(dataUrl, meta), true);
	assert.equal(dataIntegrity('data:text/plain,hi%20!#frag', 'invalid'), true);
	assert.equal(dataURLBytes('https://a.test/'), null);
});

test('refusalName round-trips refused URLs and falls back to origin for long URLs', async () => {
	const [{ namedRefusal }, { refusalNamed }] = await Promise.all([
		load('src/refusalName.ts'),
		load('src/csp.ts'),
	]);

	const shortUrl = 'https://blocked.test/path?a=1#frag';
	const encodedShort = namedRefusal(shortUrl);
	assert.equal(
		refusalNamed(new URL(encodedShort).hostname),
		'https://blocked.test/path?a=1',
	);

	const longUrl = `https://blocked.test/${'x'.repeat(200)}`;
	const encodedLong = namedRefusal(longUrl);
	assert.equal(
		refusalNamed(new URL(encodedLong).hostname),
		'https://blocked.test/',
	);
});
