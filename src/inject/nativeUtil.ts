const specimen = Object.toString();
const name = 'Object';
const occurs = specimen.indexOf(name);

export const nativeLeft = specimen.slice(0, occurs);
export const nativeRight = specimen.slice(occurs + name.length);
const minLength = nativeLeft.length + nativeRight.length;

export function nativeFunction(name: string) {
	return `${nativeLeft}${name}${nativeRight}`;
}

export function isNative(source: string) {
	if (
		source.length < minLength ||
		!source.startsWith(nativeLeft) ||
		!source.endsWith(nativeRight)
	)
		return false;
	let start = nativeLeft.length;
	const end = source.length - nativeRight.length;
	if (
		end - start >= 4 &&
		(source.startsWith('get ', start) || source.startsWith('set ', start))
	)
		start += 4;
	for (let i = start; i < end; i++) {
		const c = source.charCodeAt(i);
		if (
			!(
				(c >= 65 && c <= 90) ||
				(c >= 97 && c <= 122) ||
				(c >= 48 && c <= 57) ||
				c === 95 ||
				c === 36
			)
		)
			return false;
	}
	return true;
}
