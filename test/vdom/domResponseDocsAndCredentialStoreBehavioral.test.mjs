import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleFile(relPath) {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, relPath)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('responseURLOf resolves URL for response document, child node, and ignores unknown or null nodes', async () => {
	const { responseURLs, responseURLOf } = await bundleFile(
		'src/inject/dom/responseDocuments.ts',
	);

	assert.equal(responseURLOf(null), null);
	assert.equal(responseURLOf(undefined), null);

	const doc = { nodeType: 9, ownerDocument: null };
	const otherDoc = { nodeType: 9, ownerDocument: null };
	const child = { nodeType: 1, ownerDocument: doc };
	const detached = { nodeType: 1, ownerDocument: null };

	assert.equal(responseURLOf(doc), null);
	responseURLs.set(doc, 'https://api.test/data.xml');
	assert.equal(responseURLOf(doc), 'https://api.test/data.xml');
	assert.equal(responseURLOf(child), 'https://api.test/data.xml');
	assert.equal(responseURLOf(otherDoc), null);
	assert.equal(responseURLOf(detached), null);
});

test('ownStoreRefusal distinguishes top-level, same-origin frame, and cross-origin ancestor', async () => {
	const { ownStoreRefusal } = await bundleFile(
		'src/inject/dom/credentialStore.ts',
	);

	assert.equal(ownStoreRefusal([], 'https://app.test'), null);

	const sameOrigin = ownStoreRefusal(
		['https://app.test', 'https://app.test'],
		'https://app.test',
	);
	assert.ok(sameOrigin);
	assert.equal(sameOrigin[1], 'NotSupportedError');
	assert.match(sameOrigin[0], /Credential Management service/);

	const crossOrigin = ownStoreRefusal(
		['https://app.test', 'https://other.test'],
		'https://app.test',
	);
	assert.ok(crossOrigin);
	assert.equal(crossOrigin[1], 'NotAllowedError');
	assert.match(crossOrigin[0], /same-origin with all of its ancestors/);
});

test('SVG_HREF_INTERFACES lists unique SVG URI reference interfaces including SVGScriptElement', async () => {
	const { SVG_HREF_INTERFACES } = await bundleFile(
		'src/inject/dom/svgReferences.ts',
	);

	assert.equal(Array.isArray(SVG_HREF_INTERFACES), true);
	assert.equal(new Set(SVG_HREF_INTERFACES).size, SVG_HREF_INTERFACES.length);
	assert.equal(SVG_HREF_INTERFACES.includes('SVGAElement'), true);
	assert.equal(SVG_HREF_INTERFACES.includes('SVGScriptElement'), true);
	assert.equal(SVG_HREF_INTERFACES.includes('SVGUseElement'), true);
});
