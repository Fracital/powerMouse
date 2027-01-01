import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function bundleAndImport(entryAbs) {
	const result = await esbuild.build({
		stdin: {
			contents: `export * from ${JSON.stringify(entryAbs)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('src/inject/storageRedirect.ts redirects mapped receivers and unsuffixes partition/origin names', async () => {
	const { storageRedirects, redirected, unsuffixed } = await bundleAndImport(
		path.join(ROOT, 'src/inject/storageRedirect.ts'),
	);

	const real = { kind: 'window-idb' };
	const handle = { kind: 'saa-idb' };
	const other = { kind: 'other' };
	storageRedirects.set(handle, [real, 'https://first.example']);

	assert.deepEqual(redirected(handle, 'https://third.example'), [
		real,
		'https://first.example',
	]);
	assert.deepEqual(redirected(other, 'https://third.example'), [
		other,
		'https://third.example',
	]);
	assert.deepEqual(redirected(null, 'https://third.example'), [
		null,
		'https://third.example',
	]);
	assert.deepEqual(redirected('prim', 'https://third.example'), [
		'prim',
		'https://third.example',
	]);

	assert.equal(
		unsuffixed('db@siteA', 'siteA', 'originA'),
		'db',
		'strips matching partition key',
	);
	assert.equal(
		unsuffixed('db@originA', 'siteA', 'originA'),
		'db',
		'strips matching first-party origin key',
	);
	assert.equal(
		unsuffixed('db@other', 'siteA', 'originA'),
		'db@other',
		'preserves unrelated suffix',
	);
	assert.equal(
		unsuffixed('dbsiteA', 'siteA', 'originA'),
		'dbsiteA',
		'requires @ separator before suffix',
	);
	assert.equal(
		unsuffixed('@siteA', 'siteA', 'originA'),
		'',
		'handles empty base name before @key',
	);
});

test('src/inject/permissionGates.ts gatedCall handles focus, policy, denial, blocked passthrough, and settle', async () => {
	const { gatedCall } = await bundleAndImport(
		path.join(ROOT, 'src/inject/permissionGates.ts'),
	);

	const makeCtx = (overrides = {}) => {
		const events = [];
		const ctx = {
			global: { document: { hasFocus: () => true } },
			wrap: (fn) => fn,
			allowed: () => true,
			browserRefuses: () => false,
			siteState: () => 'prompt',
			request: async (names) => {
				events.push(['request', names]);
				return {
					call: true,
					settle: async (granted) => {
						events.push(['settle', granted]);
					},
				};
			},
			direct: async () => true,
			error: (message, name) => Object.assign(new Error(message), { name }),
			base: () => 'https://site.example/',
			route: (u) => u.href,
			site: 'https://site.example',
			browserNotifications: () => 'default',
			onOpen: () => {},
			...overrides,
		};
		return { ctx, events };
	};

	// Unfocused clipboard-read delegates straight to native without prompting
	{
		const { ctx, events } = makeCtx({
			global: { document: { hasFocus: () => false } },
		});
		const out = await gatedCall(ctx, 'readText', () => 'native-err', null, []);
		assert.equal(out, 'native-err');
		assert.deepEqual(events, []);
	}

	// Disallowed policy refuses with API DOMException when browser does not refuse
	{
		const { ctx } = makeCtx({
			allowed: () => false,
			browserRefuses: () => false,
		});
		await assert.rejects(
			() => gatedCall(ctx, 'requestMIDIAccess', () => 'ok', null, []),
			(err) => {
				assert.equal(err.name, 'NotAllowedError');
				assert.match(err.message, /Web MIDI API/);
				return true;
			},
		);
	}

	// Disallowed policy calls native when browser also refuses
	{
		const { ctx } = makeCtx({
			allowed: () => false,
			browserRefuses: () => true,
		});
		const out = await gatedCall(
			ctx,
			'getScreenDetails',
			() => 'browser-refusal',
			null,
			[],
		);
		assert.equal(out, 'browser-refusal');
	}

	// queryLocalFonts resolves to [] when refused (no errorName)
	{
		const { ctx } = makeCtx({
			allowed: () => false,
			browserRefuses: () => false,
		});
		assert.deepEqual(
			await gatedCall(ctx, 'queryLocalFonts', () => ['Arial'], null, []),
			[],
		);
	}

	// Denied request with blocked=true delegates to native
	{
		const { ctx } = makeCtx({
			request: async () => ({ call: false, dismissed: false, blocked: true }),
		});
		assert.equal(
			await gatedCall(ctx, 'getDisplayMedia', () => 'blocked-ok', null, []),
			'blocked-ok',
		);
	}

	// Denied request with blocked=false throws NotAllowedError
	{
		const { ctx } = makeCtx({
			request: async () => ({ call: false, dismissed: true, blocked: false }),
		});
		await assert.rejects(
			() => gatedCall(ctx, 'read', () => 'nope', null, []),
			(err) => {
				assert.equal(err.name, 'NotAllowedError');
				return true;
			},
		);
	}

	// Granted call settles true on success and false on throw
	{
		const { ctx, events } = makeCtx();
		const out = await gatedCall(
			ctx,
			'getScreenDetails',
			async (x) => x * 2,
			null,
			[21],
		);
		assert.equal(out, 42);
		assert.deepEqual(events, [
			['request', ['window-management']],
			['settle', true],
		]);
	}
	{
		const { ctx, events } = makeCtx();
		await assert.rejects(
			() =>
				gatedCall(
					ctx,
					'getScreenDetails',
					async () => {
						throw new Error('denied-by-user');
					},
					null,
					[],
				),
			/denied-by-user/,
		);
		assert.deepEqual(events, [
			['request', ['window-management']],
			['settle', false],
		]);
	}
});
