// Parses and serializes HTML srcset / imagesrcset image candidates per
// WHATWG HTML §4.8.4.3.7 (supporting URLs with embedded commas such as CDN
// transform paths and data: URIs, multi-line attributes, and parenthesized
// descriptors). Kept compact because this module is bundled into every
// proxied document frame.
//
// stringifySrcset adapted from srcset 5.0.3, MIT License, Copyright (c)
// Sindre Sorhus <sindresorhus@gmail.com> (https://sindresorhus.com).

export interface SrcSetDefinition {
	url: string;
	width?: number;
	height?: number;
	density?: number;
}

const isAsciiSpace = (c: number): boolean =>
	c === 32 || c === 9 || c === 10 || c === 12 || c === 13;

export function parseSrcset(srcset: string): SrcSetDefinition[] {
	const results: SrcSetDefinition[] = [];
	const len = srcset.length;
	let i = 0;

	while (i < len) {
		while (
			i < len &&
			(isAsciiSpace(srcset.charCodeAt(i)) || srcset.charCodeAt(i) === 44)
		)
			i++;
		if (i >= len) break;

		const urlStart = i;
		while (i < len && !isAsciiSpace(srcset.charCodeAt(i))) i++;
		let url = srcset.slice(urlStart, i);

		if (url.endsWith(',')) {
			url = url.replace(/,+$/, '');
			if (url) results.push({ url });
			continue;
		}

		const descStart = i;
		let depth = 0;
		while (i < len) {
			const c = srcset.charCodeAt(i);
			if (c === 40) depth++;
			else if (c === 41) {
				if (depth > 0) depth--;
			} else if (c === 44 && depth === 0) break;
			i++;
		}
		const desc = srcset.slice(descStart, i);
		if (i < len) i++;

		const result: SrcSetDefinition = { url };
		for (const token of desc.split(/\s+/)) {
			if (!token) continue;
			const postfix = token[token.length - 1];
			const value = Number.parseFloat(token.slice(0, -1));
			if (Number.isNaN(value)) continue;
			if (postfix === 'w') result.width = value;
			else if (postfix === 'h') result.height = value;
			else if (postfix === 'x') result.density = value;
		}
		results.push(result);
	}

	return results;
}

const POSTFIXES: Record<string, string> = {
	width: 'w',
	height: 'h',
	density: 'x',
};

export function stringifySrcset(
	definitions: readonly SrcSetDefinition[],
): string {
	return definitions
		.map((definition) => {
			if (!definition.url) return '';
			const result = [definition.url];
			for (const key of Object.keys(definition))
				if (Object.hasOwn(POSTFIXES, key))
					result.push(
						`${definition[key as keyof SrcSetDefinition]}${POSTFIXES[key]}`,
					);
			return result.join(' ');
		})
		.join(', ');
}
