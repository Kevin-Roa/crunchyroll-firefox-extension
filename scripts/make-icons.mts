import { readFile, writeFile } from 'node:fs/promises';
import { Resvg } from '@resvg/resvg-js';

const icons = new URL('../../src/icons/', import.meta.url);
const artwork = await readFile(new URL('icon.svg', icons), 'utf8');

for (const size of [16, 32, 48, 128]) {
  const output = new URL('icon-' + size + '.png', icons);
  const renderer = new Resvg(artwork, { fitTo: { mode: 'width', value: size } });
  await writeFile(output, renderer.render().asPng());
  console.log('Wrote ' + output.pathname);
}
