import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

test('deferredParts registry imports resolve to existing modules and export unique part names', () => {
	const file = 'src/inject/dom/deferredParts.ts';
	const src = readFileSync(file, 'utf8');
	const dir = path.dirname(file);

	// Collect all named and default imported bindings and verify each relative specifier resolves.
	const importedNames = new Set();
	const importRe =
		/import\s+(?:([A-Za-z_$][A-Za-z0-9_$]*)|\{([^}]+)\})\s+from\s+['"]([^'"]+)['"];/g;
	let importCount = 0;
	for (const match of src.matchAll(importRe)) {
		importCount++;
		const [, defaultBinding, rawBindings, specifier] = match;
		assert.ok(
			specifier.startsWith('.'),
			`expected relative import: ${specifier}`,
		);
		const target = path.resolve(dir, specifier);
		assert.ok(
			existsSync(`${target}.ts`) || existsSync(path.join(target, 'index.ts')),
			`missing deferred part target for ${specifier} (${target}.ts)`,
		);
		if (defaultBinding) {
			assert.ok(
				!importedNames.has(defaultBinding),
				`duplicate imported deferred part binding: ${defaultBinding}`,
			);
			importedNames.add(defaultBinding);
		}
		if (rawBindings) {
			for (const item of rawBindings.split(',')) {
				const trimmed = item.trim();
				if (!trimmed) continue;
				const parts = trimmed.split(/\s+as\s+/);
				const local = (parts[1] ?? parts[0]).trim();
				assert.ok(
					!importedNames.has(local),
					`duplicate imported deferred part binding: ${local}`,
				);
				importedNames.add(local);
			}
		}
	}
	assert.ok(
		importCount > 40,
		`expected >40 import statements, got ${importCount}`,
	);

	// Parse `export const parts = { ... };` and ensure every entry is unique and imported.
	const partsBlockMatch = src.match(/export const parts = \{([\s\S]*?)\n\};/);
	assert.ok(partsBlockMatch, 'expected export const parts block');
	const entries = partsBlockMatch[1]
		.split('\n')
		.map((line) => line.replace(/\/\/.*$/, '').trim())
		.filter(Boolean)
		.map((line) => line.replace(/,$/, '').trim());

	const seen = new Set();
	for (const entry of entries) {
		assert.match(
			entry,
			/^[A-Za-z_$][A-Za-z0-9_$]*$/,
			`unexpected parts entry: ${entry}`,
		);
		assert.ok(!seen.has(entry), `duplicate parts entry: ${entry}`);
		assert.ok(importedNames.has(entry), `parts entry missing import: ${entry}`);
		seen.add(entry);
	}

	assert.ok(
		seen.size >= 80,
		`expected >=80 registered parts, got ${seen.size}`,
	);
	for (const required of [
		'createAdReplace',
		'obfuscateDomHooks',
		'calledHooks',
		'windowOpen',
		'saveDownload',
		'loginStatus',
		'identityFlow',
		'relyingPartyGuard',
		'navigationRefusal',
		'precommitRedirect',
	]) {
		assert.ok(
			seen.has(required),
			`missing required deferred part: ${required}`,
		);
	}
});
