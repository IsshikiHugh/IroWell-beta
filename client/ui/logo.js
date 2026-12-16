// The IroWell logo: four woven zigzag lines around a regular octagon (one colour, transparent gaps).
// LOGO_BARS, the four lines as polygons (left, top, right, bottom: each a quarter turn on from the one before) in a
// 64 x 64 box centred on (32, 32); the line lying over line i where they cross is line (i + 1) % 4, and it cuts
// LOGO_GAP clear round itself. LOGO_VIEWBOX: logoSvg's crop. (ui/logo-motion.js animates the same numbers.)
export const LOGO_BARS = [
  [[19.138, 11.392], [22.413, 13.282], [23.798, 23.798], [20.4, 32], [23.798, 40.202], [22.413, 50.718], [19.138, 52.608], [16.465, 49.935], [17.639, 41.013], [13.906, 32], [17.639, 22.987], [16.465, 14.065]],
  [[52.608, 19.138], [50.718, 22.413], [40.202, 23.798], [32, 20.4], [23.798, 23.798], [13.282, 22.413], [11.392, 19.138], [14.065, 16.465], [22.987, 17.639], [32, 13.906], [41.013, 17.639], [49.935, 16.465]],
  [[44.862, 52.608], [41.587, 50.718], [40.202, 40.202], [43.6, 32], [40.202, 23.798], [41.587, 13.282], [44.862, 11.392], [47.535, 14.065], [46.361, 22.987], [50.094, 32], [46.361, 41.013], [47.535, 49.935]],
  [[11.392, 44.862], [13.282, 41.587], [23.798, 40.202], [32, 43.6], [40.202, 40.202], [50.718, 41.587], [52.608, 44.862], [49.935, 47.535], [41.013, 46.361], [32, 50.094], [22.987, 46.361], [14.065, 47.535]],
];
export const LOGO_GAP = 1.6;
export const LOGO_VIEWBOX = '10.392 10.392 43.217 43.217';

// logoSvg(fill, id) gives the SVG markup in that colour; id prefixes its mask ids (unique per copy on a page).
// Line i is drawn through mask i, which cuts the line over it (with its gap), within a circle round line i's
// inner corner (its third point), where they cross.
const pathD = (pts) => `M${pts.map((p) => p.join(' ')).join('L')}Z`;
export const logoSvg = (fill, id = "logo") => `
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="${LOGO_VIEWBOX}">
  <defs>${LOGO_BARS.map((bar, i) => `
  <mask id="${id}-${i}" maskUnits="userSpaceOnUse" x="0" y="0" width="64" height="64">
  <rect width="64" height="64" fill="#fff"/>
  <clipPath id="${id}-k${i}">
  <circle cx="${bar[2][0]}" cy="${bar[2][1]}" r="12"/>
  </clipPath>
  <path clip-path="url(#${id}-k${i})" d="${pathD(LOGO_BARS[(i + 1) % 4])}" fill="#000" stroke="#000" stroke-width="${2 * LOGO_GAP}" stroke-linejoin="miter" stroke-miterlimit="10"/>
  </mask>`).join('')}
  </defs>${LOGO_BARS.map((bar, i) => `
  <path d="${pathD(bar)}" fill="${fill}" mask="url(#${id}-${i})"/>`).join('')}
  </svg>`;
