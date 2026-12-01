import { describe, expect, it } from 'vitest';
import pkg from '../package.json';
import tsconfig from '../tsconfig.json';

// What `npm publish` uploads is `files` from package.json, built by tsc.
describe('published package contents', () => {
	it('publishes the build only', () => {
		expect(pkg.files).toContain('dist');
	});

	it('does not ship the TypeScript build cache', () => {
		expect(tsconfig.compilerOptions.incremental).toBe(false);
		expect(pkg.files).toContain('!dist/tsconfig.tsbuildinfo');
	});
});
