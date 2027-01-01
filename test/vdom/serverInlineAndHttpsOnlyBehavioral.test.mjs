import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

async function loadModules() {
	const dir = mkdtempSync(join(tmpdir(), 'stomp-inline-httpsonly-'));
	try {
		const out = join(dir, 'bundle.mjs');
		const entry = join(dir, 'entry.mjs');
		writeFileSync(
			entry,
			`
export * from ${JSON.stringify(join(rootDir, 'src/server/inline.ts'))};
export * from ${JSON.stringify(join(rootDir, 'src/server/httpsOnly.ts'))};
`,
		);
		await esbuild.build({
			entryPoints: [entry],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: out,
		});
		return await import(pathToFileURL(out).href);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test('inline validates tokens, enforces single-use directory scoping, and resolves racing waiters', async () => {
	const mod = await loadModules();
	assert.equal(mod.INLINE_MAX, 4 * 1024 * 1024);

	const valid = 'AbCdEfGhIjKlMnOpQrSt01';
	assert.equal(mod.INLINE_TOKEN.test(valid), true);
	assert.equal(mod.isInlineToken(valid), true);
	assert.equal(mod.isInlineToken('short'), false);
	assert.equal(mod.isInlineToken(`${valid}x`), false);
	assert.equal(mod.isInlineToken('AbCdEfGhIjKlMnOpQrSt!1'), false);

	// put before take: matching directory succeeds once; second read waits/misses
	mod.putInline('tokenAAAAAAAAAAAAAAAAA', {
		directory: '/stomp/a/',
		markup: '<p>hi</p>',
		url: 'about:blank',
	});
	const hit = await mod.takeInline('tokenAAAAAAAAAAAAAAAAA', '/stomp/a/');
	assert.equal(hit?.markup, '<p>hi</p>');

	// foreign directory consumes and returns null
	mod.putInline('tokenBBBBBBBBBBBBBBBBB', {
		directory: '/stomp/a/',
		markup: '<p>secret</p>',
		url: 'about:blank',
	});
	assert.equal(
		await mod.takeInline('tokenBBBBBBBBBBBBBBBBB', '/stomp/b/'),
		null,
	);

	// take racing ahead of put resolves when matching put arrives
	const pending = mod.takeInline('tokenCCCCCCCCCCCCCCCCC', '/stomp/c/');
	mod.putInline('tokenCCCCCCCCCCCCCCCCC', {
		directory: '/stomp/c/',
		markup: '<p>late</p>',
		url: 'about:blank',
	});
	const raced = await pending;
	assert.equal(raced?.markup, '<p>late</p>');

	// take racing ahead of foreign put resolves to null
	const pendingForeign = mod.takeInline('tokenDDDDDDDDDDDDDDDDD', '/stomp/x/');
	mod.putInline('tokenDDDDDDDDDDDDDDDDD', {
		directory: '/stomp/y/',
		markup: '<p>nope</p>',
		url: 'about:blank',
	});
	assert.equal(await pendingForeign, null);
});

test('inline evicts oldest entry past MAX_ENTRIES (64)', async () => {
	const mod = await loadModules();
	const tokenAt = (i) => `evict${String(i).padStart(17, '0')}`;
	for (let i = 0; i < 65; i++) {
		mod.putInline(tokenAt(i), {
			directory: '/stomp/ev/',
			markup: `m${i}`,
			url: 'about:blank',
		});
	}
	const newest = await mod.takeInline(tokenAt(64), '/stomp/ev/');
	assert.equal(newest?.markup, 'm64');
	// tokenAt(0) was evicted; race it with a put to confirm it was gone without stalling
	const p = mod.takeInline(tokenAt(0), '/stomp/ev/');
	mod.putInline(tokenAt(0), {
		directory: '/stomp/ev/',
		markup: 'readded',
		url: 'about:blank',
	});
	assert.equal((await p)?.markup, 'readded');
});

test('httpsOnly strips hash on upgrades and issues single-use offer tokens in interstitial HTML', async () => {
	const mod = await loadModules();
	assert.equal(mod.HTTPS_ONLY_ROUTE, 'https-only');

	mod.rememberHttpsOnlyUpgrade(
		'https://proxy.example/stomp/a/html/https://site.example/page#frag',
		'http://site.example/page',
	);
	assert.equal(
		mod.httpsOnlyUpgradeOf(
			'https://proxy.example/stomp/a/html/https://site.example/page#other',
		),
		'http://site.example/page',
	);
	assert.equal(
		mod.httpsOnlyUpgradeOf('https://proxy.example/stomp/a/html/missing'),
		null,
	);

	const res = mod.httpsOnlyPage(
		'http://plain.example/login?next=1',
		'/stomp/a/html/plain',
		'https://proxy.example/stomp/a/https-only',
		'client-1',
	);
	assert.equal(res.status, 200);
	assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
	assert.equal(res.headers.get('cache-control'), 'no-store');
	const html = await res.text();
	assert.match(html, /<strong>plain\.example<\/strong>/);

	const match = html.match(/body:\s*"([0-9a-f]{32})"/);
	assert.ok(match, 'expected 32-hex offer token in interstitial script');
	const token = match[1];
	assert.equal(mod.takeHttpsOnlyOffer(token), 'plain.example');
	assert.equal(mod.takeHttpsOnlyOffer(token), null);
});
