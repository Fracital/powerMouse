import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVDOM() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('numeric character references 0x80..0x9F remap via Windows-1252 C1 table per HTML 13.2.5.73', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const d = doc.createElement('div');

	const expected = [
		[0x80, 0x20ac],
		[0x81, 0x0081],
		[0x82, 0x201a],
		[0x83, 0x0192],
		[0x84, 0x201e],
		[0x85, 0x2026],
		[0x86, 0x2020],
		[0x87, 0x2021],
		[0x88, 0x02c6],
		[0x89, 0x2030],
		[0x8a, 0x0160],
		[0x8b, 0x2039],
		[0x8c, 0x0152],
		[0x8d, 0x008d],
		[0x8e, 0x017d],
		[0x8f, 0x008f],
		[0x90, 0x0090],
		[0x91, 0x2018],
		[0x92, 0x2019],
		[0x93, 0x201c],
		[0x94, 0x201d],
		[0x95, 0x2022],
		[0x96, 0x2013],
		[0x97, 0x2014],
		[0x98, 0x02dc],
		[0x99, 0x2122],
		[0x9a, 0x0161],
		[0x9b, 0x203a],
		[0x9c, 0x0153],
		[0x9d, 0x009d],
		[0x9e, 0x017e],
		[0x9f, 0x0178],
	];

	for (const [dec, want] of expected) {
		d.innerHTML = `&#${dec};`;
		assert.equal(d.textContent.codePointAt(0), want, `dec &#${dec};`);
		d.innerHTML = `&#x${dec.toString(16)};`;
		assert.equal(
			d.textContent.codePointAt(0),
			want,
			`hex &#x${dec.toString(16)};`,
		);
	}
	d.innerHTML = '&#0;';
	assert.equal(d.textContent.codePointAt(0), 0xfffd);
	d.innerHTML = '&#x1F600;';
	assert.equal(d.textContent.codePointAt(0), 0x1f600);
});
