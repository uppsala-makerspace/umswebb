/* Draws the two schematic maps on the "Vår lokal" page — Uppsala as a whole and
 * the streets around Ekeby bruk — from OpenStreetMap data, one SVG per map and
 * language, into public/maps/.
 *
 *   pnpm maps            draw, fetching from Overpass only what is not cached
 *   pnpm maps --refresh  fetch everything anew
 *
 * Overpass answers are kept in scripts/.cache/ (gitignored), so that tuning the
 * styles or the labels below does not hit the API again. Not part of the build:
 * the SVGs are committed. */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE_DIR = path.join(ROOT, 'scripts/.cache');
const OUT_DIR = path.join(ROOT, 'public/maps');
const REFRESH = process.argv.includes('--refresh');

const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];

const LANGS = {
  sv: {
    centre: 'Centrum',
    bus: 'buss',
    attribution: '© OpenStreetMap-bidragsgivare',
    overviewTitle: 'Karta över Uppsala med Uppsala Makerspace i Ekeby, väster om centrum',
    detailTitle: 'Karta över Ekeby bruk med Uppsala Makerspace, Ekeby Bruk 6M',
  },
  en: {
    centre: 'City centre',
    bus: 'bus',
    attribution: '© OpenStreetMap contributors',
    overviewTitle: 'Map of Uppsala showing Uppsala Makerspace in Ekeby, west of the city centre',
    detailTitle: 'Map of Ekeby bruk showing Uppsala Makerspace, Ekeby Bruk 6M',
  },
};

/* Colours follow the site's tokens in src/styles/global.css. The maps are
 * always light — they sit in a card of their own, also in the dark theme. */
const C = {
  paper: '#f5f3ee',
  green: '#dcebd3',
  water: '#b7d5ea',
  waterLine: '#8dbcdc',
  building: '#dedad2',
  buildingEdge: '#cbc5b9',
  parking: '#e8e6e1',
  casing: '#cfc9bd',
  road: '#ffffff',
  major: '#fde7a8',
  majorCasing: '#e3c46b',
  path: '#b4ad9f',
  rail: '#8b8f96',
  text: '#111827',
  muted: '#4b5563',
  brand: '#22c55e',
  brandDark: '#16a34a',
  amber: '#f59e0b',
  bus: '#16a34a',
};

const FONT = `-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif`;

/* ---------------------------------------------------------------- geometry */

/** A map frame: centre, extent in km and width in px. */
function frame({ lat, lon, widthKm, heightKm, width }) {
  const kmPerDegLat = 111.2;
  const kmPerDegLon = kmPerDegLat * Math.cos((lat * Math.PI) / 180);
  const pxPerKm = width / widthKm;
  const height = Math.round(heightKm * pxPerKm);
  const south = lat - heightKm / 2 / kmPerDegLat;
  const north = lat + heightKm / 2 / kmPerDegLat;
  const west = lon - widthKm / 2 / kmPerDegLon;
  const east = lon + widthKm / 2 / kmPerDegLon;
  return {
    width,
    height,
    pxPerKm,
    bbox: { south, west, north, east },
    project: (la, lo) => [
      (lo - west) * kmPerDegLon * pxPerKm,
      (north - la) * kmPerDegLat * pxPerKm,
    ],
  };
}

/** Bbox as Overpass wants it, grown by a margin so lines leave the frame cleanly. */
function overpassBbox({ south, west, north, east }, grow = 0.15) {
  const dLat = (north - south) * grow;
  const dLon = (east - west) * grow;
  return [south - dLat, west - dLon, north + dLat, east + dLon].map(n => n.toFixed(5)).join(',');
}

function simplify(points, tolerance) {
  if (points.length < 3) return points;
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = points[a];
    const [bx, by] = points[b];
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.hypot(dx, dy);
    let max = 0;
    let index = -1;
    for (let i = a + 1; i < b; i++) {
      const [px, py] = points[i];
      // A closed ring starts and ends on the same point: measure from that point.
      const d = len
        ? Math.abs(dy * px - dx * py + bx * ay - by * ax) / len
        : Math.hypot(px - ax, py - ay);
      if (d > max) { max = d; index = i; }
    }
    if (max > tolerance && index > 0) {
      keep[index] = 1;
      stack.push([a, index], [index, b]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

const r = n => Math.round(n * 10) / 10;

function pathData(points, closed = false) {
  return points.map(([x, y], i) => `${i ? 'L' : 'M'}${r(x)} ${r(y)}`).join('') + (closed ? 'Z' : '');
}

function area(points) {
  let a = 0;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    a += (points[j][0] + points[i][0]) * (points[j][1] - points[i][1]);
  }
  return Math.abs(a / 2);
}

/** Whether any part of the shape's bounding box falls inside the frame. */
function touches(f, points) {
  const xs = points.map(p => p[0]);
  const ys = points.map(p => p[1]);
  return Math.max(...xs) >= 0 && Math.min(...xs) <= f.width && Math.max(...ys) >= 0 && Math.min(...ys) <= f.height;
}

function centroid(points) {
  const n = points.length;
  return [points.reduce((s, p) => s + p[0], 0) / n, points.reduce((s, p) => s + p[1], 0) / n];
}

function length(points) {
  let l = 0;
  for (let i = 1; i < points.length; i++) l += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
  return l;
}

/** Joins the outer member ways of a multipolygon into closed rings. */
function rings(relation) {
  const parts = relation.members
    .filter(m => m.type === 'way' && m.role !== 'inner' && m.geometry)
    .map(m => m.geometry.map(g => [g.lat, g.lon]));
  const key = p => `${p[0]},${p[1]}`;
  const out = [];
  while (parts.length) {
    let ring = parts.shift();
    let grown = true;
    while (key(ring[0]) !== key(ring.at(-1)) && grown) {
      grown = false;
      for (let i = 0; i < parts.length; i++) {
        const p = parts[i];
        if (key(p[0]) === key(ring.at(-1))) ring = ring.concat(p.slice(1));
        else if (key(p.at(-1)) === key(ring.at(-1))) ring = ring.concat(p.slice(0, -1).reverse());
        else continue;
        parts.splice(i, 1);
        grown = true;
        break;
      }
    }
    out.push(ring);
  }
  return out;
}

/** Every polygon of an element, as lat/lon rings. */
function polygons(el) {
  if (el.type === 'way' && el.geometry) return [el.geometry.map(g => [g.lat, g.lon])];
  if (el.type === 'relation' && el.members) return rings(el);
  return [];
}

/* ---------------------------------------------------------------- overpass */

async function overpass(name, query) {
  const file = path.join(CACHE_DIR, `${name}.json`);
  if (!REFRESH && existsSync(file)) return JSON.parse(await readFile(file, 'utf8'));
  let lastError;
  for (let attempt = 0; attempt < 8; attempt++) {
    const url = ENDPOINTS[attempt % ENDPOINTS.length];
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'User-Agent': 'umswebb-location-maps/1.0', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ data: query }),
        signal: AbortSignal.timeout(180_000),
      });
      const text = await res.text();
      if (!res.ok || !text.startsWith('{')) throw new Error(`${res.status} ${text.slice(0, 80).replace(/\s+/g, ' ')}`);
      const data = JSON.parse(text);
      if (data.remark?.includes('error')) throw new Error(data.remark);
      await mkdir(CACHE_DIR, { recursive: true });
      await writeFile(file, text);
      console.log(`${name}: ${data.elements.length} elements from ${new URL(url).host}`);
      return data;
    } catch (err) {
      lastError = err;
      const wait = Math.min(60, 5 * 2 ** Math.floor(attempt / ENDPOINTS.length));
      console.warn(`${name}: ${new URL(url).host} failed (${err.message}); next try in ${wait}s`);
      await new Promise(done => setTimeout(done, wait * 1000));
    }
  }
  throw lastError;
}

/* ---------------------------------------------------------------- svg bits */

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function svgDocument(f, title, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${f.width} ${f.height}" width="${f.width}" height="${f.height}" role="img" aria-labelledby="t">
<title id="t">${esc(title)}</title>
<style>
text{font-family:${FONT};fill:${C.text};paint-order:stroke;stroke:${C.paper};stroke-width:3px;stroke-linejoin:round}
.muted{fill:${C.muted}}
.water-label{fill:#2f6f9c;font-style:italic}
.inset-label{fill:#b45309}
</style>
<rect width="100%" height="100%" fill="${C.paper}"/>
${body}
</svg>
`;
}

function lineGroup(paths, attrs) {
  if (!paths.length) return '';
  return `<path d="${paths.join('')}" fill="none" stroke-linecap="round" stroke-linejoin="round" ${attrs}/>`;
}

/* The pin is the site's logo — the white M of the stamp in the sidebar — on a
 * black drop. The M is read from the stamp itself, so the pin follows the logo. */
const STAMP = await readFile(path.join(ROOT, 'public/Stamp/SVG/Makerspace stamp.svg'), 'utf8');
const STAMP_M = STAMP.match(/<path class="cls-1" d="([^"]+)"/)?.[1];
if (!STAMP_M) throw new Error('could not find the M in the stamp logo');
const STAMP_R = 148.8; // the stamp's circle: centre and radius, in its own units

/** A pin with its point on the spot; its head (radius 14) sits 24 above it. */
function marker([x, y], scale = 1) {
  const m = 12.5 / STAMP_R;
  return `<g transform="translate(${r(x)} ${r(y)}) scale(${r(scale * 100) / 100})">
<path d="M0 0C-4-8-14-14-14-24a14 14 0 0 1 28 0C14-14 4-8 0 0Z" fill="#111" stroke="#fff" stroke-width="2" stroke-linejoin="round"/>
<path d="${STAMP_M}" fill="#fff" transform="translate(${r(-STAMP_R * m * 100) / 100} ${r((-24 - STAMP_R * m) * 100) / 100}) scale(${m.toFixed(5)})"/>
</g>`;
}

/** A bus stop: a small bus, front on, in white on a green tile. */
function busIcon([x, y]) {
  return `<g transform="translate(${r(x)} ${r(y)})">
<rect x="-7.5" y="-7.5" width="15" height="15" rx="3.5" fill="${C.bus}"/>
<path d="M-4.5-5.2h9a1 1 0 0 1 1 1V3.6h-11V-4.2a1 1 0 0 1 1-1Z" fill="#fff"/>
<rect x="-3.6" y="-3.6" width="7.2" height="3.4" rx=".6" fill="${C.bus}"/>
<circle cx="-2.5" cy="1.6" r=".9" fill="${C.bus}"/><circle cx="2.5" cy="1.6" r=".9" fill="${C.bus}"/>
<rect x="-4.3" y="3.4" width="2.2" height="2.2" rx=".5" fill="#fff"/><rect x="2.1" y="3.4" width="2.2" height="2.2" rx=".5" fill="#fff"/>
</g>`;
}

function scaleBar(f, metres, label) {
  const w = (metres / 1000) * f.pxPerKm;
  const x = 16;
  const y = f.height - 18;
  return `<g>
<rect x="${x - 6}" y="${y - 20}" width="${r(w + 12)}" height="30" rx="4" fill="${C.paper}" opacity=".85"/>
<path d="M${x} ${y - 4}V${y}H${r(x + w)}V${y - 4}" fill="none" stroke="${C.text}" stroke-width="1.5"/>
<text x="${r(x + w / 2)}" y="${y - 7}" font-size="11" text-anchor="middle">${label}</text>
</g>`;
}

function northArrow(f) {
  const x = 24;
  const y = f.height - 62;
  return `<g transform="translate(${x} ${y})">
<path d="M0-14L7 8L0 3L-7 8Z" fill="${C.text}"/>
<text y="22" font-size="11" font-weight="600" text-anchor="middle">N</text>
</g>`;
}

function attribution(f, text) {
  return `<text x="${f.width - 8}" y="${f.height - 8}" font-size="10" text-anchor="end" class="muted">${esc(text)}</text>`;
}

/** Label text with a white halo; lines may be given as an array. */
function label([x, y], text, { size = 13, weight = 400, anchor = 'middle', cls = '', dy = 0 } = {}) {
  const lines = Array.isArray(text) ? text : [text];
  const tspans = lines
    .map((line, i) => `<tspan x="${r(x)}" dy="${i ? size * 1.15 : 0}">${esc(line)}</tspan>`)
    .join('');
  return `<text x="${r(x)}" y="${r(y + dy)}" font-size="${size}" font-weight="${weight}" text-anchor="${anchor}"${cls ? ` class="${cls}"` : ''}>${tspans}</text>`;
}

/* ---------------------------------------------------------------- the maps */

const MAKERSPACE = { lat: 59.8491389, lon: 17.6079791 }; // OSM node 12195539948 (leisure=hackerspace)

/* The car parks the page lists, by OSM way id, in its order: signed P1–P3. */
const PARKING_SIGNS = [
  58227809, // P1: next to the space, Ekeby Bruk 6M
  1482820011, // P2: at Ekebyvallens IP, east of Ekebyvägen
  129947029, // P3: by the Coop
];
/* Bus stops in the frame that are no help getting to the space. */
const HIDDEN_STOPS = ['Tartugatan', 'Slöjdgatan', 'Sommarro', 'Eriksbergsvägen'];
// Ekebyvallens IP, not named in OSM: P2 goes here rather than on its car park's middle.
const SPORTS_GROUND = { lat: 59.850684, lon: 17.611892 };

const OVERVIEW = frame({ lat: 59.8555, lon: 17.6245, widthKm: 6.4, heightKm: 4.4, width: 800 });
// Centred on the space; the overview's dashed box follows it.
const DETAIL = frame({ lat: MAKERSPACE.lat, lon: MAKERSPACE.lon, widthKm: 1.2, heightKm: 0.96, width: 800 });

const MAJOR = /^(motorway|trunk|primary|secondary)(_link)?$/;

async function drawOverview() {
  const bbox = overpassBbox(OVERVIEW.bbox);
  const data = await overpass(
    'overview',
    `[out:json][timeout:170][bbox:${bbox}];
(
  way["highway"~"^(motorway|trunk|primary|secondary|tertiary)(_link)?$"];
  way["railway"="rail"]["service"!~"."];
  way["waterway"="river"];
  nwr["natural"="water"];
  nwr["leisure"="park"];
  nwr["landuse"~"^(forest|recreation_ground|cemetery)$"];
  nwr["natural"="wood"];
  node["place"~"^(suburb|neighbourhood|quarter)$"];
  node["railway"="station"]["name"];
);
out geom qt;`,
  );
  const f = OVERVIEW;
  const P = (la, lo) => f.project(la, lo);
  const tol = 0.8;
  const line = el => simplify(el.geometry.map(g => P(g.lat, g.lon)), tol);

  const green = [];
  const water = [];
  const river = [];
  const rail = [];
  const roads = { minor: [], major: [] };
  for (const el of data.elements) {
    const t = el.tags ?? {};
    if (t.natural === 'water' || t.leisure === 'park' || t.landuse || t.natural === 'wood') {
      for (const ring of polygons(el)) {
        const pts = simplify(ring.map(([la, lo]) => P(la, lo)), tol);
        if (pts.length < 3 || area(pts) < 30 || !touches(f, pts)) continue;
        (t.natural === 'water' ? water : green).push(pathData(pts, true));
      }
    } else if (el.type === 'way' && t.waterway === 'river') river.push(pathData(line(el)));
    else if (el.type === 'way' && t.railway === 'rail') rail.push(pathData(line(el)));
    else if (el.type === 'way' && t.highway) (MAJOR.test(t.highway) ? roads.major : roads.minor).push(pathData(line(el)));
  }

  const nodes = data.elements.filter(e => e.type === 'node' && e.tags?.name);
  const at = name => {
    const n = nodes.find(e => e.tags.name === name);
    if (!n) throw new Error(`overview: no node named ${name}`);
    return P(n.lat, n.lon);
  };

  // Districts to name, with nudges where the OSM point would sit under a line.
  const DISTRICTS = [
    ['Flogsta', [0, 0]],
    ['Luthagen', [0, 0]],
    ['Kåbo', [0, 0]],
    ['Svartbäcken', [0, 0]],
    ['Eriksberg', [0, 0]],
    ['Fålhagen', [0, 0]],
    ['Stabby', [0, 0]],
  ];

  const ms = P(MAKERSPACE.lat, MAKERSPACE.lon);
  const station = nodes.find(e => /^Uppsala (C|[Cc]entral)/.test(e.tags.name));
  const centre = P(59.85856, 17.63887); // Stora torget

  // Outline of the detail map, so the two read together.
  const [dx0, dy0] = P(DETAIL.bbox.north, DETAIL.bbox.west);
  const [dx1, dy1] = P(DETAIL.bbox.south, DETAIL.bbox.east);

  return lang => {
    const L = LANGS[lang];
    const districtLabels = DISTRICTS.flatMap(([name, [ox, oy]]) => {
      const n = nodes.find(e => e.tags.name === name && e.tags.place);
      if (!n) return [];
      const [x, y] = P(n.lat, n.lon);
      if (x < 30 || x > f.width - 30 || y < 20 || y > f.height - 20) return [];
      return [label([x + ox, y + oy], name, { size: 12, cls: 'muted' })];
    });
    const body = [
      `<g fill="${C.green}">${green.map(d => `<path d="${d}"/>`).join('')}</g>`,
      `<g fill="${C.water}">${water.map(d => `<path d="${d}"/>`).join('')}</g>`,
      lineGroup(river, `stroke="${C.waterLine}" stroke-width="3"`),
      lineGroup(roads.minor, `stroke="${C.casing}" stroke-width="3.4"`),
      lineGroup(roads.major, `stroke="${C.majorCasing}" stroke-width="5.4"`),
      lineGroup(roads.minor, `stroke="${C.road}" stroke-width="2"`),
      lineGroup(roads.major, `stroke="${C.major}" stroke-width="3.6"`),
      lineGroup(rail, `stroke="${C.rail}" stroke-width="2.4"`),
      lineGroup(rail, `stroke="#fff" stroke-width="1.2" stroke-dasharray="5 5"`),
      `<rect x="${r(dx0)}" y="${r(dy0)}" width="${r(dx1 - dx0)}" height="${r(dy1 - dy0)}" fill="none" stroke="${C.amber}" stroke-width="2" stroke-dasharray="6 3" rx="2"/>`,
      label([dx0 + 4, dy1 + 15], 'Ekeby', { size: 12.5, weight: 700, anchor: 'start', cls: 'inset-label' }),
      ...districtLabels,
      label(P(59.8605, 17.6315), 'Fyrisån', { size: 12, cls: 'water-label' }),
      `<circle cx="${r(centre[0])}" cy="${r(centre[1])}" r="4.5" fill="${C.text}"/>`,
      label(centre, L.centre, { size: 14, weight: 700, dy: -10 }),
      station ? `<circle cx="${r(P(station.lat, station.lon)[0])}" cy="${r(P(station.lat, station.lon)[1])}" r="4" fill="#fff" stroke="${C.text}" stroke-width="2"/>` : '',
      station ? label(P(station.lat, station.lon), 'Uppsala C', { size: 12, weight: 600, anchor: 'start', dy: 4, }).replace(/x="([\d.]+)"/g, (_, x) => `x="${r(+x + 9)}"`) : '',
      marker(ms, 1.15),
      scaleBar(f, 1000, '1 km'),
      northArrow(f),
      attribution(f, L.attribution),
    ];
    return svgDocument(f, L.overviewTitle, body.join('\n'));
  };
}

/** The street map around the space, with bus stops and the car parks P1–P3. */
async function drawDetail() {
  const bbox = overpassBbox(DETAIL.bbox);
  const data = await overpass(
    'detail',
    `[out:json][timeout:170][bbox:${bbox}];
(
  way["highway"];
  way["railway"];
  nwr["building"];
  nwr["amenity"="parking"];
  nwr["leisure"~"^(park|pitch|playground)$"];
  nwr["landuse"~"^(grass|forest|meadow|recreation_ground)$"];
  nwr["natural"~"^(wood|water|scrub)$"];
  node["leisure"="hackerspace"];
  node["highway"="bus_stop"];
)->.all;
.all out geom qt;
node.all["highway"="bus_stop"];
rel(bn)["route"="bus"];
out body qt;`,
  );
  const f = DETAIL;
  const P = (la, lo) => f.project(la, lo);
  const tol = 0.35;
  const line = el => simplify(el.geometry.map(g => P(g.lat, g.lon)), tol);
  const inView = ([x, y], m = 0) => x >= -m && x <= f.width + m && y >= -m && y <= f.height + m;

  const green = [];
  const water = [];
  const parking = [];
  const buildings = [];
  const ms = P(MAKERSPACE.lat, MAKERSPACE.lon);
  const roads = { path: [], service: [], street: [], major: [] };
  const named = new Map(); // street name → longest visible run
  const stops = new Map(); // stop name → { pos, refs }

  for (const el of data.elements) {
    const t = el.tags ?? {};
    if (el.type === 'relation' && t.route === 'bus') continue;
    if (t.building) {
      for (const ring of polygons(el)) {
        const pts = simplify(ring.map(([la, lo]) => P(la, lo)), tol);
        if (pts.length >= 3 && touches(f, pts)) buildings.push(pathData(pts, true));
      }
    }
    if (t.amenity === 'parking') {
      for (const ring of polygons(el)) {
        const pts = simplify(ring.map(([la, lo]) => P(la, lo)), tol);
        if (pts.length >= 3 && touches(f, pts)) parking.push({ id: el.id, d: pathData(pts, true), c: centroid(pts) });
      }
    }
    if (t.natural === 'water') {
      for (const ring of polygons(el)) {
        const pts = simplify(ring.map(([la, lo]) => P(la, lo)), tol);
        if (pts.length >= 3 && touches(f, pts)) water.push(pathData(pts, true));
      }
    } else if (t.leisure || t.landuse || t.natural) {
      for (const ring of polygons(el)) {
        const pts = simplify(ring.map(([la, lo]) => P(la, lo)), tol);
        if (pts.length >= 3 && touches(f, pts)) green.push(pathData(pts, true));
      }
    }
    if (el.type === 'node' && t.highway === 'bus_stop' && t.name) {
      const pos = P(el.lat, el.lon);
      if (!inView(pos, -10)) continue;
      const routes = data.elements.filter(
        e => e.type === 'relation' && e.members?.some(m => m.type === 'node' && m.ref === el.id),
      );
      const s = stops.get(t.name) ?? { positions: [], refs: new Set() };
      s.positions.push(pos);
      routes.forEach(rel => rel.tags.ref && s.refs.add(rel.tags.ref));
      stops.set(t.name, s);
    }
    if (el.type !== 'way' || !t.highway || t.area === 'yes') continue;
    const pts = line(el);
    if (!touches(f, pts)) continue;
    const d = pathData(pts);
    const h = t.highway;
    if (/^(footway|cycleway|path|pedestrian|steps|track|bridleway)$/.test(h)) roads.path.push(d);
    else if (h === 'service') roads.service.push(d);
    else if (/^(motorway|trunk|primary|secondary|tertiary)(_link)?$/.test(h)) roads.major.push(d);
    else if (/^(residential|unclassified|living_street|road)$/.test(h)) roads.street.push(d);
    else continue;
    if (t.name && !/^(footway|cycleway|path|steps|service)$/.test(h)) {
      const visible = pts.filter(p => inView(p, -14));
      const len = length(visible);
      if (len > (named.get(t.name)?.len ?? 0)) named.set(t.name, { pts: visible, len });
    }
  }

  // Street names along the streets, left to right, where there is room.
  const streetLabels = [...named]
    .filter(([name, { len }]) => len > name.length * 7.2 + 20)
    .map(([name, { pts }], i) => {
      const run = pts[0][0] <= pts.at(-1)[0] ? pts : [...pts].reverse();
      return { name, d: pathData(simplify(run, 4)), id: `s${i}` };
    });

  return lang => {
    const L = LANGS[lang];
    // Stops nearest the space first; one whose label would overlap a kept one is left out.
    const placed = [];
    const stopLabels = [...stops]
      .filter(([name]) => !HIDDEN_STOPS.includes(name))
      .map(([name, s]) => [name, s, centroid(s.positions)])
      .sort((a, b) => Math.hypot(a[2][0] - ms[0], a[2][1] - ms[1]) - Math.hypot(b[2][0] - ms[0], b[2][1] - ms[1]))
      .filter(([name, s, [x, y]]) => {
        // Rough box of icon and label, on whichever side the label goes.
        const w = Math.max(name.length, 4 + [...s.refs].join(', ').length) * 6.8 + 18;
        const box = x > f.width - 110 ? [x - w, x + 8] : [x - 8, x + w];
        if (placed.some(([l, rr, py]) => box[0] < rr && l < box[1] && Math.abs(py - y) < 32)) return false;
        placed.push([...box, y]);
        return true;
      })
      .map(([name, s, [x, y]]) => {
      const refs = [...s.refs].sort((a, b) => a - b);
      const lines = refs.length ? [name, `${L.bus} ${refs.join(', ')}`] : [name];
      const left = x > f.width - 110;
      return `${busIcon([x, y])}
${label([left ? x - 11 : x + 11, y + 4], lines, { size: 11.5, weight: 600, anchor: left ? 'end' : 'start' })}`;
    });
    const missing = PARKING_SIGNS.filter(id => !parking.some(p => p.id === id));
    if (missing.length) throw new Error(`detail: car parks not found in OSM: ${missing.join(', ')}`);
    // A sign that would land under the pin moves out to its right.
    const ground = P(SPORTS_GROUND.lat, SPORTS_GROUND.lon);
    const clear = 32; // half a sign and half the pin's head, with a gap
    const parkingLabels = parking
      .filter(p => PARKING_SIGNS.includes(p.id))
      .map(({ id, c: [cx, y] }) => {
        const n = PARKING_SIGNS.indexOf(id) + 1;
        if (n === 2) return [...ground, n];
        return [Math.abs(cx - ms[0]) < clear && y > ms[1] - 50 && y < ms[1] + 8 ? ms[0] + clear : cx, y, n];
      })
      .map(([x, y, n]) => `<g transform="translate(${r(x)} ${r(y)})"><rect x="-12" y="-8" width="24" height="16" rx="3" fill="#2563eb"/><text y="4.5" font-size="12" font-weight="700" text-anchor="middle" style="fill:#fff;stroke:none">P${n}</text></g>`);
    const body = [
      `<g fill="${C.green}">${green.map(d => `<path d="${d}"/>`).join('')}</g>`,
      `<g fill="${C.water}">${water.map(d => `<path d="${d}"/>`).join('')}</g>`,
      `<g fill="${C.parking}" stroke="${C.casing}" stroke-width=".8">${parking.map(p => `<path d="${p.d}"/>`).join('')}</g>`,
      lineGroup(roads.path, `stroke="${C.path}" stroke-width="1.2" stroke-dasharray="3 3" opacity=".7"`),
      lineGroup(roads.service, `stroke="${C.casing}" stroke-width="6"`),
      lineGroup(roads.street, `stroke="${C.casing}" stroke-width="11"`),
      lineGroup(roads.major, `stroke="${C.majorCasing}" stroke-width="13"`),
      lineGroup(roads.service, `stroke="${C.road}" stroke-width="4"`),
      lineGroup(roads.street, `stroke="${C.road}" stroke-width="9"`),
      lineGroup(roads.major, `stroke="${C.major}" stroke-width="11"`),
      `<g fill="${C.building}" stroke="${C.buildingEdge}" stroke-width=".8">${buildings.map(d => `<path d="${d}"/>`).join('')}</g>`,
      `<defs>${streetLabels.map(s => `<path id="${s.id}" d="${s.d}"/>`).join('')}</defs>`,
      ...streetLabels.map(s => `<text font-size="11" class="muted" dy="4" style="stroke:${C.road};stroke-width:3px"><textPath href="#${s.id}" startOffset="50%" text-anchor="middle">${esc(s.name)}</textPath></text>`),
      ...stopLabels,
      marker([ms[0], ms[1] - 4], 1.2),
      ...parkingLabels,
      scaleBar(f, 100, '100 m'),
      northArrow(f),
      attribution(f, L.attribution),
    ];
    return svgDocument(f, L.detailTitle, body.join('\n'));
  };
}

const overview = await drawOverview();
const detail = await drawDetail();
await mkdir(OUT_DIR, { recursive: true });
for (const lang of Object.keys(LANGS)) {
  for (const [name, draw] of [['uppsala', overview], ['ekeby', detail]]) {
    const file = path.join(OUT_DIR, `${name}-${lang}.svg`);
    const svg = draw(lang);
    await writeFile(file, svg);
    console.log(`${path.relative(ROOT, file)}: ${(svg.length / 1024).toFixed(0)} kB`);
  }
}
