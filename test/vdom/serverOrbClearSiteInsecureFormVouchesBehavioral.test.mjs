import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tmpDir;
let orbMod;
let csdMod;
let formMod;
let vouchMod;

before(async () => {
	tmpDir = mkdtempSync(join(tmpdir(), 'stomp-e1172-'));
	const outOrb = join(tmpDir, 'orb.mjs');
	const outCsd = join(tmpDir, 'clearSiteData.mjs');
	const outForm = join(tmpDir, 'insecureForm.mjs');
	const outVouch = join(tmpDir, 'srcdocVouches.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/server/orb.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'node20',
			outfile: outOrb,
		}),
		esbuild.build({
			entryPoints: ['src/server/clearSiteData.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'node20',
			outfile: outCsd,
		}),
		esbuild.build({
			entryPoints: ['src/server/insecureForm.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'node20',
			outfile: outForm,
		}),
		esbuild.build({
			entryPoints: ['src/server/srcdocVouches.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'node20',
			outfile: outVouch,
		}),
	]);
	orbMod = await import(pathToFileURL(outOrb).href);
	csdMod = await import(pathToFileURL(outCsd).href);
	formMod = await import(pathToFileURL(outForm).href);
	vouchMod = await import(pathToFileURL(outVouch).href);
});

after(() => {
	if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

it('orb.ts classifies headers, media signatures, and sniffed bodies', () => {
	assert.equal(
		orbMod.orbByHeaders(
			new Headers({ 'content-type': 'text/javascript' }),
			200,
		),
		'allow',
	);
	assert.equal(
		orbMod.orbByHeaders(new Headers({ 'content-type': 'text/css' }), 200),
		'allow',
	);
	assert.equal(
		orbMod.orbByHeaders(
			new Headers({ 'content-type': 'application/pdf' }),
			200,
		),
		'block',
	);
	assert.equal(
		orbMod.orbByHeaders(new Headers({ 'content-type': 'text/html' }), 206),
		'block',
	);
	assert.equal(
		orbMod.orbByHeaders(
			new Headers({
				'content-type': 'text/plain',
				'x-content-type-options': 'nosniff',
			}),
			200,
		),
		'block',
	);
	assert.equal(
		orbMod.orbByHeaders(new Headers({ 'content-type': 'text/html' }), 200),
		'sniff',
	);

	const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	assert.equal(orbMod.orbMedia(png), true);
	assert.equal(
		orbMod.orbMedia(new Uint8Array([0xff, 0xfe, 0x3c, 0x00])),
		false,
	);

	const enc = new TextEncoder();
	const htmlHeaders = new Headers({ 'content-type': 'text/html' });
	const jsonHeaders = new Headers({ 'content-type': 'application/json' });
	const xmlHeaders = new Headers({ 'content-type': 'text/xml' });
	const plainHeaders = new Headers({ 'content-type': 'text/plain' });
	assert.equal(
		orbMod.orbSniff(htmlHeaders, 200, enc.encode('<!doctype html><html>')),
		true,
	);
	assert.equal(orbMod.orbSniff(jsonHeaders, 200, enc.encode('{"a":1}')), true);
	assert.equal(
		orbMod.orbSniff(xmlHeaders, 200, enc.encode('<?xml version="1.0"?>')),
		true,
	);
	assert.equal(
		orbMod.orbSniff(plainHeaders, 200, enc.encode('plain text')),
		false,
	);
});

it('clearSiteData.ts parses only quoted directive tokens', () => {
	const parsed = csdMod.siteDataTypes('"cache", cookies, "storage", "*"');
	assert.equal(parsed.has('cache'), true);
	assert.equal(parsed.has('storage'), true);
	assert.equal(parsed.has('*'), true);
	assert.equal(parsed.has('cookies'), false);
});

it('insecureForm.ts extracts replayable form fields and escapes HTML', async () => {
	assert.deepEqual(
		await formMod.formFields(new Request('https://example.test/form')),
		[],
	);
	const post = new Request('https://example.test/form', {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: 'a=1&b=%3Cscript%3E',
	});
	const fields = await formMod.formFields(post);
	assert.deepEqual(fields, [
		['a', '1'],
		['b', '<script>'],
	]);
	assert.equal(
		await formMod.formFields(
			new Request('https://example.test/json', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: '{}',
			}),
		),
		null,
	);

	const page = formMod.insecureFormPage(
		'/stomp/k/doc/http://example.test/submit?x="1"',
		'POST',
		fields,
		'application/x-www-form-urlencoded',
	);
	const html = await page.text();
	assert.ok(html.includes('&lt;script&gt;'));
	assert.ok(html.includes('&quot;1&quot;'));
	assert.ok(!html.includes('<script>'));
});

it('srcdocVouches.ts resolves both vouch-first and claim-first races and empty tokens', async () => {
	vouchMod.claim('', 'c0');
	assert.equal(await vouchMod.boundClient('c0', false), null);

	const t1 = 'vouch-first-token';
	const pending1 = vouchMod.boundClient('c1', true);
	await new Promise((r) => setTimeout(r, 10));
	vouchMod.vouch(t1, { origin: 'https://a.test', top: 'https://top.test' });
	vouchMod.claim(t1, 'c1');
	const c1 = await pending1;
	assert.equal(c1.client.origin, 'https://a.test');
	assert.equal(c1.top, 'https://top.test');

	const t2 = 'claim-first-token';
	const pending2 = vouchMod.boundClient('c2', true);
	await new Promise((r) => setTimeout(r, 10));
	vouchMod.claim(t2, 'c2');
	vouchMod.vouch(t2, { origin: 'https://b.test', top: 'https://top2.test' });
	const c2 = await pending2;
	assert.equal(c2.client.origin, 'https://b.test');
	assert.equal(c2.top, 'https://top2.test');
});
