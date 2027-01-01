import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const built = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('themes helpers detect themes, strip disallowed manifest keys, and build theme sections', async () => {
	const { isTheme, themeManifest, themeSections } = await loadModule(
		'src/server/extensions/themes.ts',
	);

	assert.equal(isTheme({ name: 'Plain', version: '1.0' }), false);
	assert.equal(isTheme({ name: 'Dark', version: '1.0', theme: {} }), true);
	// Presence check only, matching Chrome's Manifest::GetTypeFromManifestValue.
	assert.equal(
		isTheme({ name: 'NullTheme', version: '1.0', theme: null }),
		true,
	);

	const { manifest, warnings } = themeManifest({
		manifest_version: 3,
		name: 'Dark Theme',
		version: '1.2',
		description: 'Night colors',
		theme: { colors: { frame: [0, 0, 0] } },
		background: { service_worker: 'bg.js' },
		permissions: ['tabs'],
		content_scripts: [],
	});
	assert.deepEqual(Object.keys(manifest).sort(), [
		'description',
		'manifest_version',
		'name',
		'theme',
		'version',
	]);
	assert.equal(warnings.length, 3);
	assert.match(warnings[0], /"background" is ignored/);
	assert.match(warnings[1], /"permissions" is ignored/);
	assert.match(warnings[2], /"content_scripts" is ignored/);

	const pngBytes = new Uint8Array([137, 80, 78, 71]);
	const sections = await themeSections(
		{
			name: 'Img Theme',
			version: '1.0',
			theme: {
				colors: { toolbar: [10, 20, 30] },
				tints: { buttons: [0, 0, 0.5] },
				properties: { ntp_background_alignment: 'bottom' },
				images: {
					theme_frame: 'img/frame.png',
					missing_img: 'img/missing.png',
					bad_path: '../secret.png',
					theme_toolbar: {
						'100_percent': 'img/bar1.png',
						'200_percent': 'img/bar2.png',
						invalid_scale: 'img/ignored.png',
					},
				},
			},
		},
		async (p) => (p.endsWith('missing.png') ? null : pngBytes.slice()),
	);
	assert.deepEqual(sections.colors, { toolbar: [10, 20, 30] });
	assert.deepEqual(sections.tints, { buttons: [0, 0, 0.5] });
	assert.deepEqual(sections.properties, { ntp_background_alignment: 'bottom' });
	assert.equal(sections.images.theme_frame.path, 'img/frame.png');
	assert.equal(sections.images.theme_frame.type, 'image/png');
	assert.equal(sections.images.theme_frame.bytes.byteLength, 4);
	assert.equal(sections.images.missing_img, undefined);
	assert.equal(sections.images.bad_path.path, 'secret.png');
	assert.deepEqual(Object.keys(sections.images.theme_toolbar).sort(), [
		'100_percent',
		'200_percent',
	]);
});

test('verifyStorePackage rejects truncated, bad magic, CRX2, and ZIP-EOCD-in-header packages', async () => {
	const { verifyStorePackage } = await loadModule(
		'src/server/extensions/storeProof.ts',
	);
	const expected = 'a'.repeat(32);

	// Truncated (< 12 bytes).
	await assert.rejects(
		() => verifyStorePackage(new Uint8Array(8), expected),
		/Invalid Chrome Web Store package signature/,
	);

	// Bad magic.
	const badMagic = new Uint8Array(24);
	await assert.rejects(
		() => verifyStorePackage(badMagic, expected),
		/Invalid Chrome Web Store package signature/,
	);

	// CRX2 (version 2 instead of 3).
	const crx2 = new Uint8Array(24);
	const view2 = new DataView(crx2.buffer);
	view2.setUint32(0, 0x34327243, true);
	view2.setUint32(4, 2, true);
	view2.setUint32(8, 4, true);
	await assert.rejects(
		() => verifyStorePackage(crx2, expected),
		/Invalid Chrome Web Store package signature/,
	);

	// CRX3 with ZIP EOCD signature (PK\x05\x06) embedded inside header bytes.
	const eocdHeader = new Uint8Array(32);
	const view3 = new DataView(eocdHeader.buffer);
	view3.setUint32(0, 0x34327243, true);
	view3.setUint32(4, 3, true);
	view3.setUint32(8, 8, true);
	eocdHeader.set([0x50, 0x4b, 0x05, 0x06], 12);
	await assert.rejects(
		() => verifyStorePackage(eocdHeader, expected),
		/Invalid Chrome Web Store package signature/,
	);
});
