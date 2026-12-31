#!/usr/bin/gjs
// Run from the repository root with gjs and librsvg. Each size is drawn separately.
'use strict';
const { GLib, GdkPixbuf } = imports.gi;
const sizes = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];
const ink = '#091832';

function badge(size) {
  // A lion and a mountain goat watch the same crystal. Each neck carries
  // the other guardian's silhouette. A serpent curls around the open book.
  const small = size <= 32;
  const tiny = size <= 20;
  const gradient = (name, a, b, c) => `<linearGradient id="${name}" x1=".2" y1="0" x2=".6" y2="1">
    <stop stop-color="${a}"/><stop offset=".48" stop-color="${b}"/><stop offset="1" stop-color="${c}"/>
  </linearGradient>`;
  const mirror = 'translate(256 0) scale(-1 1)';
  const lion = 'M127 233 C51 229 9 166 24 99 L31 113 Q33 85 52 72 L32 78 Q42 60 60 54 C51 28 75 20 90 43 Q106 47 108 61 L119 67 L115 80 Q111 84 100 83 L111 88 Q108 97 98 97 L81 94 Q59 103 53 138 L45 126 C54 169 105 170 141 213Z';
  const goat = 'M166 226 Q145 237 128 235 C53 233 8 160 25 95 Q28 114 38 116 Q39 90 63 71 Q43 69 30 55 Q55 50 73 56 Q96 30 108 59 L118 76 L113 84 L106 84 Q105 95 92 103 L93 90 L79 91 Q54 109 54 138 L46 127 C65 176 122 173 166 226Z';
  const horn = 'M93 48 C86 10 39 25 44 55 C48 79 78 74 73 53 Q67 66 58 59 C46 48 67 34 79 53Z';
  const leaf = 'M68 136 Q100 141 123 167 L123 192 Q112 183 88 171 Q68 161 68 136Z';
  const shades = [
    'M49 130 Q54 118 68 114 C59 110 64 100 73 101 Q84 101 87 113 L100 130 L95 134 L91 141 Q70 129 49 130Z M69 112 L81 114 Q73 99 69 112Z',
    'M48 130 Q54 121 68 116 C65 105 76 103 81 114 Q90 114 94 124 L102 128 L100 134 L93 135 L99 139 L95 143 Q79 130 48 130Z',
  ];
  const figures = ['sun','ice'].map((color,i)=>`<g transform="${i ? mirror : ''}">
    ${size < 64 ? '' : `<path fill="url(#${i ? 'ember' : 'tide'})" fill-rule="evenodd" d="${shades[i]}"/>`}
    <path d="${i ? goat : lion}" fill="url(#${color})"/>
    ${i ? `<path fill="url(#horn)" stroke="${ink}" stroke-width="${small ? 8 : 3}" d="${horn}"/>` : ''}
    ${size < 64 ? '' : i ?
      '<path fill="#fff" opacity=".34" d="M75 68 Q93 74 105 61 L117 76 L111 81 L100 79 Q96 88 77 91Z"/>' :
      '<path fill="#fff" opacity=".32" d="M62 50 Q58 27 82 43 Q70 41 62 50Z M77 71 Q99 74 105 63 L118 68 L114 80 Q110 84 100 83 L111 88 Q108 97 98 97 L81 94 L70 102Z"/>'}
    ${tiny ? '' : `<path fill="${ink}" d="${small ? 'M73 56 L101 60 Q93 82 73 56Z' : 'M78 56 Q87 59 99 58 Q94 72 78 56Z'}"/>`}
    ${small ? '' : `<path fill="#fff" opacity=".65" d="M74 70 Q37 88 40 119 Q48 89 74 70Z"/>
      <path fill="${ink}" d="M25 121 Q36 184 125 219 Q35 195 25 121Z"/>`}
    ${tiny ? '' : `<path fill="url(#${color}Light)" d="${leaf}"/>`}
  </g>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 256 256">
  <defs>
    <radialGradient id="sky" cx=".5" cy=".35" r=".7">
      <stop stop-color="#233c70"/><stop offset="1" stop-color="#040a1f"/>
    </radialGradient>
    ${gradient('sun','#fff3ab','#ffc344','#ff6932')}
    ${gradient('ice','#f3ffff','#78ccff','#706aff')}
    ${gradient('horn','#fff','#acdbff','#7990ef')}
    ${gradient('sunLight','#fffabc','#ffce46','#ff9417')}
    ${gradient('iceLight','#c7ffff','#78ceff','#486ad3')}
    ${gradient('tide','#48bdff','#237fc0','#15477e')}
    ${gradient('ember','#ffb960','#da6833','#8c3530')}
    ${gradient('snake','#bdffe2','#33e5a0','#00a6b0')}
    ${gradient('rim','#abbae1','#7294d0','#254278')}
  </defs>
  <circle cx="128" cy="128" r="126" fill="url(#sky)" stroke="url(#rim)" stroke-width="${small ? 5 : 2}"/>
  ${figures}
  <path fill="url(#snake)" stroke="${ink}" stroke-width="${small ? 7 : 4}" stroke-linejoin="round" d="M34 185 C115 241 206 183 178 165 Q162 170 142 162 Q148 140 175 137 C230 133 215 235 135 238 Q83 240 34 185Z"/>
  ${tiny ? '' : `<path fill="${ink}" d="M156 154 Q167 145 177 147 Q168 159 156 154Z"/>`}
  ${size < 64 ? '' : '<path fill="#90ffd2" d="M180 142 Q214 154 186 195 Q206 157 180 142Z M148 157 L128 153 L116 155 L126 156 L120 162 L129 156 L148 161Z"/>'}
  <g transform="translate(128 ${tiny ? 110 : 107}) scale(${tiny ? 1.28 : small ? 1.03 : .86})">
    <path fill="#fff" d="M0 -43 C6 -15 13 -7 41 0 C13 7 6 15 0 43 C-6 15 -13 7 -41 0 C-13 -7 -6 -15 0 -43"/>
    ${small ? '' : '<path fill="#92edff" d="M0 -43 C6 -15 13 -7 41 0 L0 0 L0 43 C-6 15 -13 7 -41 0 L0 0Z"/>'}
  </g>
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
