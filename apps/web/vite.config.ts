import { execSync } from 'node:child_process';
import { defineConfig } from 'vite';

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
  // Relative asset URLs so the same build works at "/" and behind a path prefix
  // such as https://www.example.com/aiomne/ (the outer proxy strips it).
  base: './',
  define: { __BUILD__: JSON.stringify(buildId) },
  server: { port: 5181, host: true },
});
