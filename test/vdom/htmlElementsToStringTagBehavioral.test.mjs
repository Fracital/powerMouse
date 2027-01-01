import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

const EXPECTED = [
	['VirtualAttributeTokenList', 'DOMTokenList'],
	['VirtualValidityState', 'ValidityState'],
	['VirtualFileList', 'FileList'],
	['VirtualHTMLElement', 'HTMLElement'],
	['VirtualHTMLAnchorElement', 'HTMLAnchorElement'],
	['VirtualHTMLInputElement', 'HTMLInputElement'],
	['VirtualHTMLButtonElement', 'HTMLButtonElement'],
	['VirtualHTMLFormElement', 'HTMLFormElement'],
	['VirtualHTMLImageElement', 'HTMLImageElement'],
	['VirtualHTMLScriptElement', 'HTMLScriptElement'],
	['VirtualHTMLLinkElement', 'HTMLLinkElement'],
	['VirtualHTMLStyleElement', 'HTMLStyleElement'],
	['VirtualHTMLTemplateElement', 'HTMLTemplateElement'],
	['VirtualHTMLIFrameElement', 'HTMLIFrameElement'],
	['VirtualHTMLOptionElement', 'HTMLOptionElement'],
	['VirtualHTMLSelectElement', 'HTMLSelectElement'],
	['VirtualHTMLTextAreaElement', 'HTMLTextAreaElement'],
	['VirtualHTMLMediaElement', 'HTMLMediaElement'],
	['VirtualHTMLVideoElement', 'HTMLVideoElement'],
	['VirtualHTMLAudioElement', 'HTMLAudioElement'],
	['VirtualHTMLTableElement', 'HTMLTableElement'],
	['VirtualHTMLDialogElement', 'HTMLDialogElement'],
	['VirtualHTMLDetailsElement', 'HTMLDetailsElement'],
	['VirtualHTMLSlotElement', 'HTMLSlotElement'],
	['VirtualSVGElement', 'SVGElement'],
	['VirtualHTMLMetaElement', 'HTMLMetaElement'],
];

async function loadHtmlElements() {
	const exportsList = EXPECTED.map(([cls]) => cls).join(', ');
	const result = await esbuild.build({
		stdin: {
			contents: `export { ${exportsList} } from './src/vdom/mdnHtmlElements.ts';`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	return await import(url);
}

test('all 26 mdnHtmlElements Virtual* prototypes expose matching Symbol.toStringTag', async () => {
	const mod = await loadHtmlElements();
	for (const [cls, tag] of EXPECTED) {
		const ctor = mod[cls];
		assert.equal(typeof ctor, 'function', `missing ${cls}`);
		const desc = Object.getOwnPropertyDescriptor(
			ctor.prototype,
			Symbol.toStringTag,
		);
		assert.ok(
			desc && typeof desc.get === 'function',
			`missing getter on ${cls}`,
		);
		assert.equal(
			Object.prototype.toString.call(Object.create(ctor.prototype)),
			`[object ${tag}]`,
		);
	}
});
