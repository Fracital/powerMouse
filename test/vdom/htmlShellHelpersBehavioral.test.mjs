import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/htmlShell.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { gapView, leftKept, referred, policyTexts, syncXHR, libraryScripts } =
	await import(
		`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#html-shell-w791`
	);

test('gapView, leftKept, referred, policyTexts, and syncXHR emit escaped inline shell code', () => {
	const gv = gapView(
		new URL('https://app.example/path?a=<script>#frag'),
		'https://ref.example/</script>',
	);
	assert.equal(gv.includes('</script>'), false);
	assert.equal(gv.includes('#frag'), false);
	assert.ok(gv.includes('app.example'));

	const sameClient = leftKept('$s$c', {
		url: new URL('https://app.example/'),
	});
	assert.ok(sameClient.includes('$s$c.leaveKept()'));
	assert.equal(leftKept('$s$c', { url: new URL('about:blank') }), '');

	assert.equal(referred('$s$c', undefined), '');
	const ref = referred('$s$c', {
		url: 'https://ref.example/?x=</script>',
		policy: 'strict-origin',
	});
	assert.equal(ref.includes('</script>'), false);
	assert.ok(ref.includes('$s$c.setReferrer(document,'));

	assert.equal(policyTexts('$s$c', undefined), '');
	assert.equal(policyTexts('$s$c', []), '');
	const pt = policyTexts('$s$c', [["default-src 'self'</script>", 'enforce']]);
	assert.equal(pt.includes('</script>'), false);
	assert.ok(pt.includes('$s$c.policyTexts ='));

	assert.equal(syncXHR('$s$c', false), '');
	assert.equal(syncXHR('$s$c', true), '\t$s$c.syncXHRBlocked = true;\n');
});

test('libraryScripts declares factories and loads rewriterLib with attribute overrides', () => {
	const config = {
		directory: '/stomp/tab1/',
		scope: '/stomp/',
		codec: 'base64',
	};
	const fakeUrl = {
		directory: '/stomp/tab1/',
		toString: () => 'https://app.example/',
		base: () => 'https://app.example/',
		config,
		dir: () => '/stomp/tab1/',
		url: new URL('https://app.example/'),
	};
	const out = libraryScripts(
		fakeUrl,
		config,
		' nonce="n1"',
		' nonce="n2" crossorigin',
	);
	assert.ok(out.startsWith('<script nonce="n1">'));
	assert.ok(out.includes('Reflect.defineProperty(globalThis,'));
	assert.ok(out.includes('<script nonce="n2" crossorigin src="/stomp/'));
	assert.ok(out.includes('rewriterLib.js'));
	assert.ok(out.endsWith('></script>'));
});
