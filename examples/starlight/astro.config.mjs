// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

// A plain Starlight site: no starlight-pr-review wiring. The CLI wraps this config at review time.
export default defineConfig({
	integrations: [
		starlight({
			title: 'Sample Docs',
			description: 'A sample Starlight site for exercising starlight-pr-review.',
			social: [
				{ icon: 'github', label: 'GitHub', href: 'https://github.com/khalidabuhakmeh/starlight-pr-review' },
			],
			sidebar: [
				{ label: 'Guides', items: [{ autogenerate: { directory: 'guides' } }] },
				{ label: 'Reference', items: [{ autogenerate: { directory: 'reference' } }] },
			],
		}),
	],
});
