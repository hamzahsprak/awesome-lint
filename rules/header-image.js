import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {lintRule} from 'unified-lint-rule';

// A header image without an explicit display size is rendered at its
// intrinsic size, capped by the width of the readme container on GitHub
// (roughly 880px). Requiring at least twice that width keeps such images
// sharp on high-DPI displays.
const maxContentWidth = 880;
const requiredRatio = 2;

const badgeSourcePatterns = [
	/^https:\/\/awesome\.re\/badge(?:-flat2?)?\.svg$/i,
	/^https?:\/\/img\.shields\.io\//i,
	/^https?:\/\/badge\.fury\.io\//i,
	/^https?:\/\/travis-ci\.(?:org|com)\/.*\.svg/i,
	/^https?:\/\/circleci\.com\/.*\.svg/i,
	/^https?:\/\/codecov\.io\/.*\.svg/i,
	/^https?:\/\/coveralls\.io\/.*\.svg/i,
];

const isBadge = (source, altText) => {
	if (altText && /^awesome$/i.test(altText.trim())) {
		return true;
	}

	return badgeSourcePatterns.some(pattern => pattern.test(source));
};

const stripQueryAndHash = source => source.split(/[?#]/, 1)[0];

const isSvg = source =>
	/^data:image\/svg\+xml/i.test(source)
	|| /\.svgz?$/i.test(stripQueryAndHash(source));

const hasRetinaSuffix = source => /@[23]x\.[a-z\d]+$/i.test(stripQueryAndHash(source));

// Returns true when a `srcset` offers a candidate of at least 2x density,
// or a width candidate at least twice the displayed width.
const srcsetIsHighDpi = (srcset, displayWidth) => {
	if (!srcset) {
		return false;
	}

	for (const candidate of srcset.split(',')) {
		const parts = candidate.trim().split(/\s+/);
		const descriptor = parts.at(-1);
		const density = /^([\d.]+)x$/i.exec(descriptor);
		if (density && Number.parseFloat(density[1]) >= requiredRatio) {
			return true;
		}

		const width = /^(\d+)w$/i.exec(descriptor);
		if (width && displayWidth && Number.parseInt(width[1], 10) >= displayWidth * requiredRatio) {
			return true;
		}
	}

	return false;
};

const parseDimension = value => {
	if (!value) {
		return undefined;
	}

	const match = /^(\d+(?:\.\d+)?)(?:px)?$/i.exec(value.trim());
	return match ? Number.parseFloat(match[1]) : undefined;
};

const parseStyleDimension = (style, property) => {
	if (!style) {
		return undefined;
	}

	const match = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`, 'i').exec(style);
	return match ? parseDimension(match[1]) : undefined;
};

const parseAttributes = tag => {
	const attributes = {};
	const attributePattern = /([a-z-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gi;
	// Skip the tag name itself.
	const attributeText = tag.replace(/^<\s*img\b/i, '');
	let match;
	while ((match = attributePattern.exec(attributeText)) !== null) {
		attributes[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? '';
	}

	return attributes;
};

const imagesFromHtml = html => {
	const images = [];
	const imagePattern = /<img\b[^>]*>/gi;
	let match;
	while ((match = imagePattern.exec(html)) !== null) {
		const attributes = parseAttributes(match[0]);
		if (!attributes.src) {
			continue;
		}

		images.push({
			source: attributes.src,
			altText: attributes.alt,
			srcset: attributes.srcset,
			displayWidth: parseDimension(attributes.width) ?? parseStyleDimension(attributes.style, 'width'),
			displayHeight: parseDimension(attributes.height) ?? parseStyleDimension(attributes.style, 'height'),
		});
	}

	return images;
};

const imagesFromNode = (node, definitions) => {
	const images = [];

	const walk = current => {
		switch (current.type) {
			case 'image': {
				images.push({source: current.url, altText: current.alt});
				break;
			}

			case 'imageReference': {
				const definition = definitions.get(current.identifier?.toLowerCase());
				if (definition) {
					images.push({source: definition.url, altText: current.alt});
				}

				break;
			}

			case 'html': {
				images.push(...imagesFromHtml(current.value));
				break;
			}

			default: {
				break;
			}
		}

		for (const child of current.children ?? []) {
			walk(child);
		}
	};

	walk(node);
	return images;
};

const nodeHasText = node => {
	if (node.type === 'text') {
		return node.value.trim().length > 0;
	}

	return (node.children ?? []).some(child => nodeHasText(child));
};

// The header image is the first non-badge image in the header area: the
// main heading, an HTML heading/centered block, or an image block directly
// following the main heading, before the description or any section.
const findHeaderImage = ast => {
	const definitions = new Map();
	for (const node of ast.children ?? []) {
		if (node.type === 'definition' && node.identifier) {
			definitions.set(node.identifier.toLowerCase(), node);
		}
	}

	for (const node of ast.children ?? []) {
		if (node.type === 'definition') {
			continue;
		}

		if ((node.type === 'heading' && node.depth > 1) || node.type === 'list' || node.type === 'blockquote') {
			break;
		}

		if (node.type !== 'heading' && node.type !== 'html' && node.type !== 'paragraph') {
			break;
		}

		const image = imagesFromNode(node, definitions).find(candidate => !isBadge(candidate.source, candidate.altText));
		if (image) {
			return {...image, node};
		}

		// A paragraph of plain text is the list description; anything
		// after it is no longer part of the header.
		if (node.type === 'paragraph' && nodeHasText(node)) {
			break;
		}
	}

	return undefined;
};

const readPngSize = buffer => {
	// PNG signature (8 bytes) + IHDR length/type, then width and height.
	if (buffer.length < 24 || buffer.toString('ascii', 12, 16) !== 'IHDR') {
		return undefined;
	}

	return {width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20)};
};

const readGifSize = buffer => {
	if (buffer.length < 10) {
		return undefined;
	}

	return {width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8)};
};

const readJpegSize = buffer => {
	let offset = 2;
	while (offset + 9 < buffer.length) {
		if (buffer[offset] !== 0xFF) {
			return undefined;
		}

		const marker = buffer[offset + 1];
		// Start-of-frame markers carry the dimensions; exclude DHT/JPG/DAC.
		if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
			return {height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7)};
		}

		const segmentLength = buffer.readUInt16BE(offset + 2);
		if (segmentLength < 2) {
			return undefined;
		}

		offset += 2 + segmentLength;
	}

	return undefined;
};

const readWebpSize = buffer => {
	if (buffer.length < 30 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP') {
		return undefined;
	}

	const chunk = buffer.toString('ascii', 12, 16);
	if (chunk === 'VP8X') {
		return {
			width: 1 + buffer.readUIntLE(24, 3),
			height: 1 + buffer.readUIntLE(27, 3),
		};
	}

	if (chunk === 'VP8L') {
		const bits = buffer.readUInt32LE(21);
		return {
			width: 1 + (bits % 16_384),
			height: 1 + (Math.floor(bits / 16_384) % 16_384),
		};
	}

	if (chunk === 'VP8 ') {
		return {
			width: buffer.readUInt16LE(26) % 16_384,
			height: buffer.readUInt16LE(28) % 16_384,
		};
	}

	return undefined;
};

// Reads intrinsic dimensions from PNG, JPEG, GIF, or WebP headers without
// decoding the image or adding a dependency.
export const readImageSize = buffer => {
	if (buffer.length >= 8 && buffer[0] === 0x89 && buffer.toString('ascii', 1, 4) === 'PNG') {
		return readPngSize(buffer);
	}

	if (buffer.length >= 2 && buffer[0] === 0xFF && buffer[1] === 0xD8) {
		return readJpegSize(buffer);
	}

	if (buffer.toString('ascii', 0, 3) === 'GIF') {
		return readGifSize(buffer);
	}

	return readWebpSize(buffer);
};

const localImageSize = (source, file) => {
	if (/^(?:[a-z][a-z\d+.-]*:)?\/\//i.test(source) || /^data:/i.test(source) || source.startsWith('#')) {
		return undefined;
	}

	let relativePath = stripQueryAndHash(source);
	try {
		relativePath = decodeURIComponent(relativePath);
	} catch {
		// Keep the raw path if it is not valid URI encoding.
	}

	const baseDirectory = file.dirname ?? file.cwd ?? process.cwd();
	try {
		// Only the header bytes are needed, but header images are small
		// enough that reading the file keeps this simple and synchronous.
		return readImageSize(fs.readFileSync(path.resolve(baseDirectory, relativePath)));
	} catch {
		return undefined;
	}
};

const headerImageRule = lintRule('remark-lint:awesome-header-image', (ast, file) => {
	const image = findHeaderImage(ast);
	if (!image || isSvg(image.source)) {
		return;
	}

	if (srcsetIsHighDpi(image.srcset, image.displayWidth)) {
		return;
	}

	const intrinsicSize = localImageSize(image.source, file);

	// Remote images cannot be verified without a network request, and a
	// missing local file is already a broken link, so neither is flagged.
	if (!intrinsicSize) {
		return;
	}

	if (image.displayWidth && image.displayHeight && intrinsicSize.width && intrinsicSize.height) {
		const intrinsicRatio = intrinsicSize.width / intrinsicSize.height;
		const displayRatio = image.displayWidth / image.displayHeight;
		if (Math.abs(intrinsicRatio - displayRatio) / intrinsicRatio > 0.01) {
			file.message('Header image should be displayed at its original aspect ratio', image.node);
		}
	}

	if (image.displayWidth) {
		if (intrinsicSize.width < image.displayWidth * requiredRatio) {
			file.message('Header image should be SVG or at least twice its displayed width (high-DPI)', image.node);
		}

		return;
	}

	if (image.displayHeight) {
		if (intrinsicSize.height < image.displayHeight * requiredRatio) {
			file.message('Header image should be SVG or at least twice its displayed height (high-DPI)', image.node);
		}

		return;
	}

	if (!hasRetinaSuffix(image.source) && intrinsicSize.width < maxContentWidth * requiredRatio) {
		file.message('Header image should be SVG or high-DPI (at least twice its displayed size)', image.node);
	}
});

export default headerImageRule;
