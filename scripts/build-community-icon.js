#!/usr/bin/gjs
// Run from the repository root with gjs and librsvg. Each size is drawn separately.
'use strict';
const { GLib, GdkPixbuf } = imports.gi;
const sizes = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];
const ink = '#091832';

function badge(size) {
  const small = size <= 32;
  const tiny = size <= 20;
  const heads = [
    // Gold lion, jade serpent and silver bird. The inner curve frames the star.
    'M66 70 L88 55 Q95 42 110 40 L125 26 L126 39 Q173 33 203 86 L175 69 C183 81 185 92 181 106 Q165 88 146 85 Q124 76 103 85 L89 87 L78 85 L93 75 L71 80 Z',
    'M65 74 Q65 58 90 49 C142 24 198 61 199 96 Q194 88 180 89 Q185 96 181 106 Q166 93 144 87 Q122 78 99 85 L81 87 L69 81 L87 73 Z',
    'M67 85 Q59 63 87 56 Q109 33 152 39 L137 46 Q186 53 201 95 L181 84 Q183 96 181 106 Q164 91 145 87 Q126 78 101 85 L83 89 L95 75 Q76 71 67 85 Z',
  ];
  const fills = [['#fff4a8','#ffbf32','#f56b20'],['#afffe7','#2cdda8','#029389'],['#ffffff','#9ad9ff','#438aff']];
  const defs = fills.map(([a,b,c],i) =>
    `<linearGradient id="g${i}" x1=".12" x2=".82" y1="0" y2=".8"><stop stop-color="${a}"/><stop offset=".53" stop-color="${b}"/><stop offset="1" stop-color="${c}"/></linearGradient>`).join('');
  const animals = heads.map((head,i) => {
    const shape = tiny ? 'M57 73 Q87 26 135 34 Q191 46 177 99 Q160 75 102 87 L65 91 Z'
      : small ? 'M59 72 L88 48 Q140 13 190 75 Q189 87 178 100 Q166 75 108 85 L74 90 Z' : head;
    return `<g transform="rotate(${i*120} 128 128)">
      <path fill="url(#g${i})" d="${shape}"/>
      ${tiny ? '' : '<path fill="'+ink+'" d="M92 59 L109 54 Q104 68 92 59Z"/>'}
      ${small ? '' : '<path fill="#fff" opacity=".48" d="M116 50 Q146 43 171 64 Q143 51 116 50Z"/>'}
    </g>`;
  }).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 256 256">
    <defs>${defs}
      <radialGradient id="sky" cx=".46" cy=".35" r=".65">
        <stop stop-color="#1b3860"/><stop offset="1" stop-color="#060e23"/>
      </radialGradient>
    </defs>
    <circle cx="128" cy="128" r="124" fill="url(#sky)" stroke="#8195b6" stroke-width="${small ? 5 : 3}"/>
    <g transform="translate(128 128) scale(1.11) translate(-128 -128)">${animals}</g>
    <path transform="translate(128 128) scale(${tiny ? 1.24 : 1.04})" fill="#ecffff"
      d="M0 -35 Q5 -6 32 0 Q5 6 0 35 Q-5 6 -32 0 Q-5 -6 0 -35"/>
    ${small ? '' : '<path fill="#55deff" d="M128 128 L128 92 Q122 122 95 128Z M128 128 L128 164 Q134 134 161 128Z"/>'}
  </svg>`;
}

const header = new Uint8Array(6 + sizes.length * 16);
const view = new DataView(header.buffer);
view.setUint16(2, 1, true);
view.setUint16(4, sizes.length, true);
let offset = header.length;
const images = sizes.map((n, i) => {
  const loader = GdkPixbuf.PixbufLoader.new_with_type('svg');
  loader.write(new TextEncoder().encode(badge(n)));
  loader.close();
  const [, png] = loader.get_pixbuf().save_to_bufferv('png', [], []);
  const p = i * 16 + 6;
  header[p] = header[p+1] = n % 256;
  view.setUint16(p+4, 1, true);
  view.setUint16(p+6, 32, true);
  view.setUint32(p+8, png.length, true);
  view.setUint32(p+12, offset, true);
  offset += png.length;
  return png;
});
const ico = new Uint8Array(offset);
offset = 0;
for (const part of [header, ...images]) {
  ico.set(part, offset);
  offset += part.length;
}
GLib.file_set_contents('renderer/assets/brand.png', images[images.length-1]);
GLib.file_set_contents('lib/chimera.ico', ico);
