import { cp, mkdir, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = process.argv[2] ? resolve(process.argv[2]) : join(root, 'dist');
await mkdir(output, { recursive: true });
for (const item of ['index.html', '.nojekyll', 'assets']) {
  await cp(join(root, item), join(output, item), { recursive: true });
}
const vendor = join(output, 'assets', 'vendor');
const packages = join(root, 'node_modules', '@ffmpeg');
const wrapper = join(packages, 'ffmpeg', 'dist', 'esm');
for (const file of await readdir(wrapper)) {
  if (file.endsWith('.js')) await cp(join(wrapper, file), join(vendor, 'ffmpeg', file));
}
for (const file of ['ffmpeg-core.js', 'ffmpeg-core.wasm']) {
  await cp(join(packages, 'core', 'dist', 'esm', file), join(vendor, 'core', file));
}
console.log(`Файлы для GitHub Pages: ${output}`);
