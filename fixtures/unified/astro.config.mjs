// @ts-check
import { defineConfig } from 'astro/config';
import { unified } from '@astrojs/markdown-remark';
import starlight from '@astrojs/starlight';

// Same site as examples/starlight, but Markdown goes through the unified (remark/rehype) processor.
export default defineConfig({
	markdown: { processor: unified() },
	integrations: [
		starlight({
			title: 'Sample Docs',
			description: 'A sample Starlight site for exercising starlight-pr-review.',
			sidebar: [
				{ label: 'Guides', items: [{ autogenerate: { directory: 'guides' } }] },
				{ label: 'Reference', items: [{ autogenerate: { directory: 'reference' } }] },
			],
		}),
	],
});
