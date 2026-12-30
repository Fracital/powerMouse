import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('demo/public/pm/theme.js mapPictures and cleanTheme guard against prototype keys', () => {
	const themeSrc = fs.readFileSync('demo/public/pm/theme.js', 'utf8');
	assert.doesNotMatch(themeSrc, /name\s+in\s+IMAGE_TOKENS/);
	assert.match(
		themeSrc,
		/filter\(\(\[name\]\)\s*=>\s*Object\.hasOwn\(IMAGE_TOKENS,\s*name\),?\s*\)/,
	);

	const start = themeSrc.indexOf('function mapPictures(images, change) {');
	const end = themeSrc.indexOf("\n\t/** every picture of a theme's:", start);
	assert.ok(start !== -1 && end !== -1, 'mapPictures not found');
	const mapPictures = new Function(
		`const isBlob = () => false;\n${themeSrc.slice(start, end)}\nreturn mapPictures;`,
	)();

	const input = JSON.parse(
		'{"__proto__":{"__proto__":"p1","100_percent":"s1"},"bg":"img"}',
	);
	const out = mapPictures(input, (v) => v);
	assert.equal(Object.getPrototypeOf(out), null);
	assert.equal(out.bg, 'img');
	assert.equal(Object.getPrototypeOf(out.__proto__), null);
	assert.equal(out.__proto__['100_percent'], 's1');
	assert.equal(out.__proto__.__proto__, 'p1');
});
