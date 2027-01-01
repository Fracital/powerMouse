import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadMutationRing() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/MutationRing.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { MUTATION_OP, decodeMutationCommand, encodeMutationCommand } =
	await loadMutationRing();

describe('vdom/MutationRing encodeUtf8IntoScratch direct encodeInto', () => {
	test('round-trips large SET_SHEET, SET_TEXT, and dual-long/Unicode SET_ATTR without aliasing', () => {
		const css = `.card { content: "${'x'.repeat(200)} 🌍"; }\n`.repeat(180);
		const sheetEnc = encodeMutationCommand({
			op: MUTATION_OP.SET_SHEET,
			sheetId: 7,
			cssText: css,
		});
		const sheetDec = decodeMutationCommand(sheetEnc);
		assert.equal(sheetDec.op, MUTATION_OP.SET_SHEET);
		assert.equal(sheetDec.sheetId, 7);
		assert.equal(sheetDec.cssText, css);

		const text = `hello ${'é'.repeat(300)} ${'🚀'.repeat(40)}`;
		const textEnc = encodeMutationCommand({
			op: MUTATION_OP.SET_TEXT,
			nodeId: 42,
			text,
		});
		const textDec = decodeMutationCommand(textEnc);
		assert.equal(textDec.text, text);

		const attrName = `data-${'long'.repeat(20)}-λ`;
		const attrVal = `val-${'abc'.repeat(40)}-🎉`;
		const attrEnc = encodeMutationCommand({
			op: MUTATION_OP.SET_ATTR,
			nodeId: 99,
			name: attrName,
			value: attrVal,
		});
		const attrDec = decodeMutationCommand(attrEnc);
		assert.equal(attrDec.op, MUTATION_OP.SET_ATTR);
		assert.equal(attrDec.name, attrName);
		assert.equal(attrDec.value, attrVal);
	});
});
