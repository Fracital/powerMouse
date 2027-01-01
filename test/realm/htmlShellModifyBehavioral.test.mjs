import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadHtmlShell() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { modifyHTML, modifyHTMLStreamed, gapView } from './htmlShell';
				export { default as StompURL } from './StompURL';
				export { default as GenericCodec } from './Codecs';
				export { SHELL_END } from './transport/messages';
			`,
			resolveDir: path.resolve('src'),
			sourcefile: 'htmlShellEntry.ts',
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

function makeFixture(mod) {
	const config = {
		directory: '/stomp/abc123/',
		scope: '/stomp/',
		codec: 'generic',
	};
	const codec = new mod.GenericCodec();
	const url = new mod.StompURL(
		'https://example.com/page?q=1#frag',
		codec,
		'/stomp/abc123/',
	);
	return { config, url };
}

test('modifyHTML rewrites small, medium, and large HTML while escaping inline script tags', async () => {
	const mod = await loadHtmlShell();
	const { config, url } = makeFixture(mod);

	const block =
		'<div class="item">hello</div><script>const x="</script>";</script><style>.a{color:red}</style>';
	const cases = [block.repeat(10), block.repeat(500), block.repeat(2500)];

	for (const html of cases) {
		const out = mod.modifyHTML(html, url, config);
		assert.ok(out.startsWith('<!DOCTYPE HTML><html><head>'));
		assert.ok(out.includes('.loadHTML('));
		assert.ok(out.includes(`<script type="${mod.SHELL_END}"></script>`));
		assert.ok(out.endsWith('</body></html>'));
		assert.ok(!out.includes('const x="</script>"'));
		assert.ok(out.includes('&lt;/script&gt;'));
	}
});

test('modifyHTML emits optional flags, nonce, top library scripts, and prewritten table', async () => {
	const mod = await loadHtmlShell();
	const { config, url } = makeFixture(mod);

	const prewritten = {
		url: url.url.href,
		scripts: [['c', 0, 5, 'rewritten', -1, 0, '', [0, 0]]],
		styles: [],
	};
	const out = mod.modifyHTML(
		'<p>hi</p>',
		url,
		config,
		true,
		{
			referrer: 'https://ref.example/?a=<b>',
			policy: 'no-referrer-when-downgrade',
		},
		'abc+123=',
		undefined,
		prewritten,
		true,
		null,
		[{ host: 'example.com', site: 'example.com', top: 'example.com' }],
		true,
		'same-origin',
		'origin',
		undefined,
		undefined,
		true,
		true,
		'client-1',
		undefined,
		'http://example.onion/page',
	);

	assert.ok(out.includes('nonce="abc+123="'));
	assert.ok(out.includes('upgradeInsecureRequests = true'));
	assert.ok(out.includes('.isolation = "same-origin"'));
	assert.ok(out.includes('.agentCluster = "origin"'));
	assert.ok(out.includes('.syncXHRBlocked = true'));
	assert.ok(out.includes('.servedClient = "client-1"'));
	assert.ok(out.includes('.onionLocation = "http://example.onion/page"'));
	assert.ok(out.includes('rewriterLib'));
	assert.ok(out.includes('a=\\u003cb>'));
	assert.ok(out.includes('rewritten'));
});

test('modifyHTMLStreamed and gapView handle streamed markup and escape angle brackets', async () => {
	const mod = await loadHtmlShell();
	const { config, url } = makeFixture(mod);

	const gap = mod.gapView(
		new URL('https://example.com/p?x=<y>#hash'),
		'https://ref.example/<bad>',
	);
	assert.ok(gap.includes('%3Cy%3E'));
	assert.ok(gap.includes('\\u003cbad>'));
	assert.ok(!gap.includes('#hash'));

	const streamed = mod.modifyHTMLStreamed(
		'',
		url,
		config,
		undefined,
		undefined,
		false,
		null,
		undefined,
		false,
		undefined,
		undefined,
		undefined,
		undefined,
		false,
		'/stomp/abc123/markup/1',
	);
	const full = streamed.head + streamed.tail(null);
	assert.ok(full.includes('.loadHTMLStream("/stomp/abc123/markup/1")'));
	assert.ok(full.includes(`<script type="${mod.SHELL_END}"></script>`));
});
