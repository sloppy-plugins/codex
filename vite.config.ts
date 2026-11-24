import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger, defineConfig } from 'vite';

const logger = createLogger();
logger.warn = logger.warnOnce = (message) => {
  throw new Error(message);
};

export default defineConfig({
  customLogger: logger,
  resolve: { conditions: ['node'], mainFields: ['module', 'main'] },
  plugins: [
    {
      name: 'dependency-licenses',
      generateBundle() {
        const sdk = fileURLToPath(import.meta.resolve('@sloppy-plugins/sdk'));
        const licenses = new Map<string, string>();
        const require = createRequire(sdk);
        const modules = [...this.getModuleIds(), require.resolve('ws/package.json')];
        for (const module of modules) {
          if (!module.includes('node_modules') || module.startsWith('\0')) continue;
          let directory = dirname(module);
          let name: string | undefined;
          while (dirname(directory) !== directory) {
            if (existsSync(join(directory, 'package.json'))) {
              const manifest = JSON.parse(
                readFileSync(join(directory, 'package.json'), 'utf8'),
              ) as { name?: string };
              if (typeof manifest.name === 'string') {
                name = manifest.name;
                break;
              }
            }
            directory = dirname(directory);
          }
          if (!name) this.error(`Missing bundled dependency manifest: ${module}`);
          if (licenses.has(name)) continue;
          const license = readdirSync(directory).find((file) =>
            /^licen[cs]e(?:\.|$)|^copying(?:\.|$)/i.test(file),
          );
          if (!license) this.error(`Missing bundled dependency license: ${name}`);
          licenses.set(name, readFileSync(join(directory, license), 'utf8'));
        }
        licenses.set('@sloppy-plugins/sdk', readFileSync(join(dirname(sdk), '../LICENSE'), 'utf8'));
        this.emitFile({
          type: 'asset',
          fileName: 'THIRD_PARTY_LICENSES.txt',
          source: [...licenses.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([name, text]) => `${name}\n\n${text}`)
            .join('\n\n'),
        });
      },
    },
  ],
  build: {
    target: 'node22',
    lib: {
      entry: {
        index: 'src/index.ts',
        launch: 'src/launch.ts',
      },
      formats: ['es'],
      fileName: (_format, name) => (name === 'index' ? 'index.js' : `${name}.mjs`),
    },
    rolldownOptions: {
      onwarn(warning) {
        throw new Error(warning.message);
      },
      external: [...builtinModules, /^node:/],
      output: {
        chunkFileNames: 'shared.js',
        banner:
          'import { createRequire as __sloppy_createRequire } from "node:module"; const require = __sloppy_createRequire(import.meta.url);',
      },
    },
  },
});
