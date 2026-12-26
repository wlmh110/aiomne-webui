import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readFileSync, readdirSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';

// PDF.js requests CMaps, fonts and image decoders by name. Keep these files
// versioned, same-origin and separate from the initial chat bundle.
function documentAssets(): Plugin {
  const resolve = createRequire(import.meta.url).resolve;
  const pdf = dirname(resolve('pdfjs-dist/package.json'));
  const prefix = 'pdfjs-' + JSON.parse(readFileSync(join(pdf, 'package.json'), 'utf8')).version + '/';
  const files = new Map<string, string>([
    [prefix + 'LICENSE', join(pdf, 'LICENSE')],
    ['licenses/fflate.txt', join(dirname(resolve('fflate')), '..', 'LICENSE')],
  ]);
  for (const dir of ['cmaps', 'standard_fonts', 'iccs', 'wasm']) {
    for (const file of readdirSync(join(pdf, dir))) {
      if (!file.startsWith('quickjs-')) files.set(prefix + dir + '/' + file, join(pdf, dir, file));
    }
  }
  return {
    name: 'document-assets',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const name = req.url?.split('?')[0]?.slice(1) || '';
        const source = files.get(name);
        if (!source) return next();
        res.setHeader('Content-Type', name.endsWith('.js') ? 'application/javascript' :
          name.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream');
        res.end(readFileSync(source));
      });
    },
    generateBundle() {
      for (const [fileName, path] of files) this.emitFile({ type: 'asset', fileName, source: readFileSync(path) });
    },
  };
}

// Build identity, surfaced in the console + `<html data-build>`: enough to tell
// which bundle a deployed hub is actually serving (browser cache makes that
// question surprisingly hard to answer otherwise).
const commit = (() => {
  try {
    return execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return 'dev';
  }
})();
const buildId = `${commit} ${new Date().toISOString().replace('T', ' ').slice(0, 16)}Z`;

export default defineConfig({
  plugins: [documentAssets()],
  worker: { format: 'es' },
  // Relative asset URLs so the same build works at "/" and behind a path prefix
  // such as https://www.example.com/aiomne/ (the outer proxy strips it).
  base: './',
  define: { __BUILD__: JSON.stringify(buildId) },
  // Development tools and source maps are local. Publish only the built dist/.
  server: { port: 5181, host: '127.0.0.1' },
  preview: { port: 5181, host: '127.0.0.1' },
});
