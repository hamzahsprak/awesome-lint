import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import remarkLint from 'remark-lint';
import lint from '../_lint.js';
import headerImageRule from '../../rules/header-image.js';

describe('rules › header-image', () => {
	const config = {
		plugins: [
			remarkLint,
			headerImageRule,
		],
	};

	const lintFixture = async name => lint({config, filename: `test/fixtures/header-image/${name}.md`});

	it('header-image - SVG header', async () => {
		assert.deepEqual(await lintFixture('success-svg'), []);
	});

	it('header-image - raster at twice the displayed width', async () => {
		assert.deepEqual(await lintFixture('success-high-dpi'), []);
	});

	it('header-image - HTML image after the main heading', async () => {
		assert.deepEqual(await lintFixture('success-h1-then-html'), []);
	});

	it('header-image - large Markdown header image', async () => {
		assert.deepEqual(await lintFixture('success-markdown-high-dpi'), []);
	});

	it('header-image - no header image, only the Awesome badge', async () => {
		assert.deepEqual(await lintFixture('success-no-image'), []);
	});

	it('header-image - remote image cannot be verified offline', async () => {
		assert.deepEqual(await lintFixture('success-remote'), []);
	});

	it('header-image - srcset with a 2x candidate', async () => {
		assert.deepEqual(await lintFixture('success-srcset'), []);
	});

	it('header-image - raster below twice the displayed width', async () => {
		assert.deepEqual(await lintFixture('error-low-dpi'), [
			{
				line: 1,
				ruleId: 'awesome-header-image',
				message: 'Header image should be SVG or at least twice its displayed width (high-DPI)',
			},
		]);
	});

	it('header-image - small Markdown raster without a display size', async () => {
		assert.deepEqual(await lintFixture('error-markdown-raster'), [
			{
				line: 1,
				ruleId: 'awesome-header-image',
				message: 'Header image should be SVG or high-DPI (at least twice its displayed size)',
			},
		]);
	});

	it('header-image - displayed at the wrong aspect ratio', async () => {
		assert.deepEqual(await lintFixture('error-aspect-ratio'), [
			{
				line: 1,
				ruleId: 'awesome-header-image',
				message: 'Header image should be displayed at its original aspect ratio',
			},
		]);
	});
});
