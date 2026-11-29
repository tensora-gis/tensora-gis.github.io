/**
 * Global River Search & Origin-to-Disposure Hydrodynamic Ingestion Engine
 *
 * Detects and reconstructs COMPLETE rivers from geographical Origin (headwaters/spring)
 * to Disposure (sea/ocean/delta/confluence) anywhere on Earth by:
 * 1. Matching any point along the 30 curated full-course world rivers (segment-distance lookup)
 * 2. Querying OpenStreetMap Overpass API (`waterway=river` relations & named way chains)
 *    and Nominatim for arbitrary rivers worldwide, stitching unordered segments into a
 *    continuous headwaters-to-mouth mainstem polyline
 * 3. Sampling Copernicus GLO-30 / SRTM 30m DEM terrain along the full river thalweg to
 *    orient Origin (highest elevation) -> Disposure (lowest elevation) monotonically
 * 4. Estimating real hydraulic geometry (width via GRWL/scaling, discharge via GloFAS/runoff)
 */

import {
  RiverReachDefinition,
  RiverCenterlinePoint,
  CrossSectionStation,
} from '../types/riverReach';
import { fetchBulkElevations } from '../../utils/elevationService';
import {
  createDefaultEmpiricalStation,
  estimateBankfullDepthM,
} from '../geometry/empiricalSection';
import { lookupGrwlRiverWidth } from './grwlLoader';
import {
  GLOBAL_RIVER_DATABASE,
  convertEntryToReachDefinition,
  findNearestGlobalRiver,
  fetchLiveCopernicusDischarge,
} from './globalRiverDatabase';

export interface GlobalRiverSearchResult {
  id: string;
  name: string;
  displayName: string;
  country?: string;
  lat: number;
  lng: number;
  estimatedDischargeM3s: number;
  estimatedWidthM: number;
  description: string;
  originName?: string;
  disposureName?: string;
  osmType?: string;
  osmId?: number;
  geojson?: any;
}

export interface FullRiverDetectionResult {
  reach: RiverReachDefinition;
  sourceType: 'curated-full' | 'osm-overpass-full' | 'dem-traced';
  distanceKm: number;
  originName: string;
  disposureName: string;
}

/**
 * All 30 curated global rivers indexed dynamically from GLOBAL_RIVER_DATABASE
 * with complete Origin-to-Disposure geometry and hydrology.
 */
export const FAMOUS_GLOBAL_RIVERS: GlobalRiverSearchResult[] = GLOBAL_RIVER_DATABASE.map((entry) => {
  const midPt = entry.centerline[Math.floor(entry.centerline.length / 2)] || entry.centerline[0];
  return {
    id: entry.id,
    name: `${entry.name} (Origin to Disposure)`,
    displayName: `${entry.name} — ${entry.originName || 'Origin'} → ${entry.disposureName || 'Disposure'}`,
    country: entry.countries.join(' / '),
    lat: midPt.lat,
    lng: midPt.lng,
    estimatedDischargeM3s: entry.meanDischargeM3s,
    estimatedWidthM: entry.meanWidthM,
    originName: entry.originName,
    disposureName: entry.disposureName,
    description: entry.description,
  };
});

export function haversineDistanceKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371.0;
  const toRad = Math.PI / 180.0;
  const dLat = (lat2 - lat1) * toRad;
  const dLng = (lng2 - lng1) * toRad;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

function minDistancePointToCoordsKm(
  lat: number,
  lng: number,
  coords: { lat: number; lng: number }[]
): number {
  let minKm = Infinity;
  for (let i = 0; i < coords.length; i++) {
    const d = haversineDistanceKm(lat, lng, coords[i].lat, coords[i].lng);
    if (d < minKm) minKm = d;
  }
  return minKm;
}

function polylineLengthKm(coords: { lat: number; lng: number }[]): number {
  let total = 0;
  for (let i = 1; i < coords.length; i++) {
    total += haversineDistanceKm(coords[i - 1].lat, coords[i - 1].lng, coords[i].lat, coords[i].lng);
  }
  return total;
}

/**
 * Stitch unordered OSM way segments or MultiLineString parts into a single
 * continuous mainstem polyline passing nearest (seedLat, seedLng).
 */
export function stitchOsmSegmentsToMainstem(
  rawSegments: { lat: number; lng: number }[][],
  seedLat: number,
  seedLng: number
): { lat: number; lng: number }[] {
  const segments = rawSegments.filter((seg) => seg && seg.length >= 2);
  if (segments.length === 0) return [];
  if (segments.length === 1) return [...segments[0]];

  // Choose initial seed segment closest to the query/click coordinate
  let seedIdx = 0;
  let bestSeedDistKm = Infinity;
  for (let i = 0; i < segments.length; i++) {
    const d = minDistancePointToCoordsKm(seedLat, seedLng, segments[i]);
    if (d < bestSeedDistKm) {
      bestSeedDistKm = d;
      seedIdx = i;
    }
  }

  const used = new Array<boolean>(segments.length).fill(false);
  used[seedIdx] = true;
  let chain: { lat: number; lng: number }[] = [...segments[seedIdx]];

  // Two-pass gap threshold: exact node junctions first (<= 0.15 km), then bridges/dams (<= 3.0 km)
  const gapLimitsKm = [0.15, 3.0];

  for (const maxGapKm of gapLimitsKm) {
    let extended = true;
    while (extended) {
      extended = false;

      // 1. Extend downstream/forward from chain tail
      const tail = chain[chain.length - 1];
      let bestTailIdx = -1;
      let bestTailReverse = false;
      let bestTailGap = maxGapKm;

      for (let i = 0; i < segments.length; i++) {
        if (used[i]) continue;
        const seg = segments[i];
        const dStart = haversineDistanceKm(tail.lat, tail.lng, seg[0].lat, seg[0].lng);
        const dEnd = haversineDistanceKm(tail.lat, tail.lng, seg[seg.length - 1].lat, seg[seg.length - 1].lng);
        if (dStart < bestTailGap) {
          bestTailGap = dStart;
          bestTailIdx = i;
          bestTailReverse = false;
        }
        if (dEnd < bestTailGap) {
          bestTailGap = dEnd;
          bestTailIdx = i;
          bestTailReverse = true;
        }
      }

      if (bestTailIdx >= 0) {
        used[bestTailIdx] = true;
        const nextSeg = bestTailReverse ? [...segments[bestTailIdx]].reverse() : segments[bestTailIdx];
        // Skip duplicate junction vertex if virtually coincident
        const skipFirst = bestTailGap < 0.02 ? 1 : 0;
        for (let k = skipFirst; k < nextSeg.length; k++) {
          chain.push(nextSeg[k]);
        }
        extended = true;
        continue;
      }

      // 2. Extend upstream/backward from chain head
      const head = chain[0];
      let bestHeadIdx = -1;
      let bestHeadReverse = false;
      let bestHeadGap = maxGapKm;

      for (let i = 0; i < segments.length; i++) {
        if (used[i]) continue;
        const seg = segments[i];
        const dEndToHead = haversineDistanceKm(head.lat, head.lng, seg[seg.length - 1].lat, seg[seg.length - 1].lng);
        const dStartToHead = haversineDistanceKm(head.lat, head.lng, seg[0].lat, seg[0].lng);
        if (dEndToHead < bestHeadGap) {
          bestHeadGap = dEndToHead;
          bestHeadIdx = i;
          bestHeadReverse = false;
        }
        if (dStartToHead < bestHeadGap) {
          bestHeadGap = dStartToHead;
          bestHeadIdx = i;
          bestHeadReverse = true;
        }
      }

      if (bestHeadIdx >= 0) {
        used[bestHeadIdx] = true;
        const prevSeg = bestHeadReverse ? [...segments[bestHeadIdx]].reverse() : segments[bestHeadIdx];
        const skipLast = bestHeadGap < 0.02 ? 1 : 0;
        const prefix = skipLast ? prevSeg.slice(0, prevSeg.length - 1) : prevSeg;
        chain = [...prefix, ...chain];
        extended = true;
      }
    }
  }

  return chain;
}

/**
 * Downsample a dense geographic polyline by uniform arc-length intervals while preserving endpoints.
 */
export function downsamplePolyline(
  coords: { lat: number; lng: number }[],
  maxPoints: number = 55
): { lat: number; lng: number }[] {
  if (coords.length <= maxPoints) return coords;

  const cumKm: number[] = [0];
  let totalKm = 0;
  for (let i = 1; i < coords.length; i++) {
    totalKm += haversineDistanceKm(coords[i - 1].lat, coords[i - 1].lng, coords[i].lat, coords[i].lng);
    cumKm.push(totalKm);
  }
  if (totalKm <= 1e-6) return coords.slice(0, maxPoints);

  const out: { lat: number; lng: number }[] = [coords[0]];
  let segIdx = 0;
  for (let k = 1; k < maxPoints - 1; k++) {
    const targetKm = (k / (maxPoints - 1)) * totalKm;
    while (segIdx < cumKm.length - 2 && cumKm[segIdx + 1] < targetKm) {
      segIdx++;
    }
    const segLen = Math.max(1e-9, cumKm[segIdx + 1] - cumKm[segIdx]);
    const t = Math.max(0, Math.min(1, (targetKm - cumKm[segIdx]) / segLen));
    const a = coords[segIdx];
    const b = coords[segIdx + 1];
    out.push({
      lat: a.lat + t * (b.lat - a.lat),
      lng: a.lng + t * (b.lng - a.lng),
    });
  }
  out.push(coords[coords.length - 1]);
  return out;
}

function extractSegmentsFromGeoJson(geojson: any): { lat: number; lng: number }[][] {
  if (!geojson) return [];
  if (geojson.type === 'LineString' && Array.isArray(geojson.coordinates)) {
    return [geojson.coordinates.map(([lng, lat]: [number, number]) => ({ lat, lng }))];
  }
  if (geojson.type === 'MultiLineString' && Array.isArray(geojson.coordinates)) {
    return geojson.coordinates.map((line: [number, number][]) =>
      line.map(([lng, lat]) => ({ lat, lng }))
    );
  }
  if (geojson.type === 'GeometryCollection' && Array.isArray(geojson.geometries)) {
    return geojson.geometries.flatMap((g: any) => extractSegmentsFromGeoJson(g));
  }
  return [];
}

function osmFetchHeaders(): Record<string, string> {
  return typeof window === 'undefined'
    ? { Accept: 'application/json', 'User-Agent': 'TensoraGIS/1.0' }
    : { Accept: 'application/json' };
}

async function fetchRelationGeoFromNominatimOrOsm(
  osmId: number,
  seedLat: number,
  seedLng: number,
  nameHint?: string
): Promise<{ name: string; coords: { lat: number; lng: number }[]; osmId: number; wayCount: number } | null> {
  const cleanId = Math.trunc(osmId);
  try {
    const lkpUrl = `https://nominatim.openstreetmap.org/lookup?osm_ids=R${cleanId}&format=json&polygon_geojson=1`;
    const res = await fetch(lkpUrl, {
      headers: osmFetchHeaders(),
      signal: AbortSignal.timeout(7000),
    });
    if (res.ok) {
      const data = await res.json();
      const item = data?.[0];
      const segs = extractSegmentsFromGeoJson(item?.geojson);
      if (segs.length > 0) {
        const stitched = stitchOsmSegmentsToMainstem(segs, seedLat, seedLng);
        if (stitched.length >= 2) {
          return {
            name: item?.name || nameHint || `River OSM-${cleanId}`,
            coords: downsamplePolyline(stitched, 55),
            osmId: cleanId,
            wayCount: segs.length,
          };
        }
      }
    }
  } catch {
    // Fallback to OpenStreetMap v0.6 relation/full.json
  }

  try {
    const osmUrl = `https://api.openstreetmap.org/api/0.6/relation/${cleanId}/full.json`;
    const res = await fetch(osmUrl, {
      headers: osmFetchHeaders(),
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      const payload = await res.json();
      const elements: any[] = payload?.elements || [];
      const nodeMap = new Map<number, { lat: number; lng: number }>();
      const wayMap = new Map<number, { lat: number; lng: number }[]>();
      let relTags: any = {};
      let relMemberRefs: number[] = [];

      for (const el of elements) {
        if (el.type === 'node' && typeof el.lat === 'number' && typeof el.lon === 'number') {
          nodeMap.set(el.id, { lat: el.lat, lng: el.lon });
        } else if (el.type === 'way' && Array.isArray(el.nodes)) {
          const pts: { lat: number; lng: number }[] = [];
          for (const nid of el.nodes) {
            const p = nodeMap.get(nid);
            if (p) pts.push(p);
          }
          if (pts.length >= 2) wayMap.set(el.id, pts);
        } else if (el.type === 'relation' && el.id === cleanId) {
          relTags = el.tags || {};
          relMemberRefs = (el.members || [])
            .filter((m: any) => m.type === 'way')
            .map((m: any) => m.ref);
        }
      }

      const segs = relMemberRefs
        .map((ref) => wayMap.get(ref))
        .filter((s): s is { lat: number; lng: number }[] => Boolean(s && s.length >= 2));
      if (segs.length > 0) {
        const stitched = stitchOsmSegmentsToMainstem(segs, seedLat, seedLng);
        if (stitched.length >= 2) {
          return {
            name: relTags['name:en'] || relTags.name || nameHint || `River OSM-${cleanId}`,
            coords: downsamplePolyline(stitched, 55),
            osmId: cleanId,
            wayCount: segs.length,
          };
        }
      }
    }
  } catch {
    // Fall through to Overpass
  }
  return null;
}

async function runOverpassQuery(query: string): Promise<any | null> {
  const endpoints = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
  ];

  for (const endpoint of endpoints) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          ...osmFetchHeaders(),
        },
        body: `data=${encodeURIComponent(query)}`,
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) continue;
      return await res.json();
    } catch {
      // Try secondary mirror
    }
  }
  return null;
}

/**
 * Fetch the FULL river course from OpenStreetMap Nominatim/API v0.6/Overpass via
 * waterway relations or named waterway=river chains, stitching headwaters-to-mouth.
 */
export async function fetchFullRiverGeometryFromOverpass(
  lat: number,
  lng: number,
  options: { osmType?: string; osmId?: number; nameHint?: string } = {}
): Promise<{ name: string; coords: { lat: number; lng: number }[]; osmId?: number; wayCount: number } | null> {
  if (options.osmType === 'relation' && options.osmId) {
    const fastRel = await fetchRelationGeoFromNominatimOrOsm(options.osmId, lat, lng, options.nameHint);
    if (fastRel) return fastRel;

    const relQuery = `[out:json][timeout:6];rel(${Math.trunc(options.osmId)});out geom;`;
    const relData = await runOverpassQuery(relQuery);
    const rel = relData?.elements?.find((el: any) => el.type === 'relation');
    if (rel && Array.isArray(rel.members)) {
      const waySegments = rel.members
        .filter((m: any) => m.type === 'way' && Array.isArray(m.geometry) && m.geometry.length >= 2)
        .map((m: any) => m.geometry.map((p: any) => ({ lat: p.lat, lng: p.lon })));
      const stitched = stitchOsmSegmentsToMainstem(waySegments, lat, lng);
      if (stitched.length >= 2) {
        return {
          name: rel.tags?.name || options.nameHint || `River OSM-${options.osmId}`,
          coords: downsamplePolyline(stitched, 55),
          osmId: rel.id,
          wayCount: waySegments.length,
        };
      }
    }
  }

  // Fast Nominatim named waterway search when caller gave a river nameHint
  if (options.nameHint && options.nameHint.trim().length >= 2) {
    try {
      const cleanName = options.nameHint.trim();
      const qTerm = cleanName.toLowerCase().includes('river') ? cleanName : `${cleanName} river`;
      const nomUrl = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(
        qTerm
      )}&format=json&polygon_geojson=1&limit=5`;
      const nomRes = await fetch(nomUrl, {
        headers: osmFetchHeaders(),
        signal: AbortSignal.timeout(6000),
      });
      if (nomRes.ok) {
        const nomItems = await nomRes.json();
        let bestItem: { name: string; coords: { lat: number; lng: number }[]; osmId: number; lenKm: number; wayCount: number } | null = null;
        for (const item of nomItems || []) {
          const segs = extractSegmentsFromGeoJson(item.geojson);
          if (segs.length === 0) continue;
          const stitched = stitchOsmSegmentsToMainstem(segs, lat, lng);
          const lenKm = polylineLengthKm(stitched);
          if (stitched.length >= 2 && (!bestItem || lenKm > bestItem.lenKm)) {
            bestItem = {
              name: item.name || options.nameHint,
              coords: downsamplePolyline(stitched, 55),
              osmId: Number(item.osm_id) || 0,
              lenKm,
              wayCount: segs.length,
            };
          }
        }
        if (bestItem && bestItem.lenKm >= 2.0) {
          return {
            name: bestItem.name,
            coords: bestItem.coords,
            osmId: bestItem.osmId,
            wayCount: bestItem.wayCount,
          };
        }
      }
    } catch {
      // Continue to Nominatim reverse + Overpass
    }
  }

  // Fast Nominatim reverse check right under the clicked pin
  try {
    const revUrl = `https://nominatim.openstreetmap.org/reverse?lat=${lat.toFixed(6)}&lon=${lng.toFixed(6)}&zoom=14&format=json&polygon_geojson=1`;
    const revRes = await fetch(revUrl, {
      headers: osmFetchHeaders(),
      signal: AbortSignal.timeout(5000),
    });
    if (revRes.ok) {
      const rev = await revRes.json();
      if (rev?.class === 'waterway') {
        if (rev.osm_type === 'relation' && rev.osm_id) {
          const relRes = await fetchRelationGeoFromNominatimOrOsm(Number(rev.osm_id), lat, lng, rev.name);
          if (relRes) return relRes;
        }
        const segs = extractSegmentsFromGeoJson(rev.geojson);
        if (segs.length > 0) {
          const stitched = stitchOsmSegmentsToMainstem(segs, lat, lng);
          if (stitched.length >= 2) {
            return {
              name: rev.name || options.nameHint || `River ${rev.osm_id || ''}`.trim(),
              coords: downsamplePolyline(stitched, 55),
              osmId: Number(rev.osm_id) || undefined,
              wayCount: segs.length,
            };
          }
        }
      }
    }
  } catch {
    // Fallback to Overpass query
  }

  const nearbyQuery = `[out:json][timeout:6];(
    rel(around:6000,${lat.toFixed(5)},${lng.toFixed(5)})["waterway"~"^(river|canal)$"];
    way(around:6000,${lat.toFixed(5)},${lng.toFixed(5)})["waterway"~"^(river|canal)$"];
  );out geom;`;

  const data = await runOverpassQuery(nearbyQuery);
  const elements: any[] = data?.elements || [];
  if (elements.length === 0) return null;

  const cleanHint = options.nameHint?.toLowerCase().replace(/\s+river$/i, '').trim();

  // 1. Prefer complete waterway relations (these typically encode the full river Origin -> Disposure)
  const relations = elements.filter((el) => el.type === 'relation' && Array.isArray(el.members));
  let bestRelCandidate: { name: string; stitched: { lat: number; lng: number }[]; osmId: number; score: number; wayCount: number } | null = null;

  for (const rel of relations) {
    const segs = rel.members
      .filter((m: any) => m.type === 'way' && Array.isArray(m.geometry) && m.geometry.length >= 2)
      .map((m: any) => m.geometry.map((p: any) => ({ lat: p.lat, lng: p.lon })));
    if (segs.length === 0) continue;

    const stitched = stitchOsmSegmentsToMainstem(segs, lat, lng);
    const lenKm = polylineLengthKm(stitched);
    const distKm = minDistancePointToCoordsKm(lat, lng, stitched);
    const relName = (rel.tags?.name || rel.tags?.['name:en'] || '').toLowerCase();
    const nameBoost = cleanHint && relName.includes(cleanHint) ? 500 : 0;
    const score = lenKm + nameBoost - distKm * 12;

    if (!bestRelCandidate || score > bestRelCandidate.score) {
      bestRelCandidate = {
        name: rel.tags?.['name:en'] || rel.tags?.name || options.nameHint || `River ${rel.id}`,
        stitched,
        osmId: rel.id,
        score,
        wayCount: segs.length,
      };
    }
  }

  if (bestRelCandidate && bestRelCandidate.stitched.length >= 2) {
    return {
      name: bestRelCandidate.name,
      coords: downsamplePolyline(bestRelCandidate.stitched, 55),
      osmId: bestRelCandidate.osmId,
      wayCount: bestRelCandidate.wayCount,
    };
  }

  // 2. Fallback to nearest waterway=river way & expand along all same-named ways across basin
  const ways = elements.filter((el) => el.type === 'way' && Array.isArray(el.geometry) && el.geometry.length >= 2);
  if (ways.length === 0) return null;

  let nearestWay = ways[0];
  let nearestWayDist = Infinity;
  for (const w of ways) {
    const pts = w.geometry.map((p: any) => ({ lat: p.lat, lng: p.lon }));
    const d = minDistancePointToCoordsKm(lat, lng, pts);
    if (d < nearestWayDist) {
      nearestWayDist = d;
      nearestWay = w;
    }
  }

  const wayName: string | undefined = nearestWay.tags?.name || nearestWay.tags?.['name:en'];
  let candidateWays = ways;

  if (wayName) {
    const safeName = wayName.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const basinQuery = `[out:json][timeout:10];way["waterway"~"^(river|canal)$"]["name"="${safeName}"](around:180000,${lat.toFixed(5)},${lng.toFixed(5)});out geom;`;
    const basinData = await runOverpassQuery(basinQuery);
    const basinWays = (basinData?.elements || []).filter(
      (el: any) => el.type === 'way' && Array.isArray(el.geometry) && el.geometry.length >= 2
    );
    if (basinWays.length > 0) {
      candidateWays = basinWays;
    }
  }

  const waySegs = candidateWays.map((w: any) => w.geometry.map((p: any) => ({ lat: p.lat, lng: p.lon })));
  const stitchedWays = stitchOsmSegmentsToMainstem(waySegs, lat, lng);
  if (stitchedWays.length < 2) return null;

  return {
    name: wayName || options.nameHint || `River ${nearestWay.id}`,
    coords: downsamplePolyline(stitchedWays, 55),
    osmId: nearestWay.id,
    wayCount: waySegs.length,
  };
}

/**
 * Search any river globally by text query
 */
export async function searchGlobalRivers(query: string): Promise<GlobalRiverSearchResult[]> {
  const cleanQ = query.trim().toLowerCase();
  if (!cleanQ) return FAMOUS_GLOBAL_RIVERS;

  // 1. Search local curated catalog of 30 full Origin-to-Disposure rivers
  const localMatches = FAMOUS_GLOBAL_RIVERS.filter(
    (r) =>
      r.name.toLowerCase().includes(cleanQ) ||
      r.displayName.toLowerCase().includes(cleanQ) ||
      (r.country && r.country.toLowerCase().includes(cleanQ)) ||
      (r.originName && r.originName.toLowerCase().includes(cleanQ)) ||
      (r.disposureName && r.disposureName.toLowerCase().includes(cleanQ))
  );

  // 2. Query OpenStreetMap Nominatim for any other river worldwide
  try {
    const searchTerm = cleanQ.includes('river') ? query.trim() : `${query.trim()} river`;
    const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(
      searchTerm
    )}&format=json&polygon_geojson=1&limit=6`;

    const res = await fetch(url, {
      headers: osmFetchHeaders(),
      signal: AbortSignal.timeout(8000),
    });

    if (res.ok) {
      const data = await res.json();
      const liveResults: GlobalRiverSearchResult[] = [];

      for (const item of data) {
        const lat = parseFloat(item.lat);
        const lng = parseFloat(item.lon);
        if (!isFinite(lat) || !isFinite(lng)) continue;

        const itemName = (item.name || query).trim();
        const isDuplicateLocal = localMatches.some(
          (m) =>
            m.name.toLowerCase().startsWith(itemName.toLowerCase()) ||
            Math.hypot(m.lat - lat, m.lng - lng) < 0.25
        );
        if (isDuplicateLocal) continue;

        const widthM = lookupGrwlRiverWidth(lat, lng) || 95.0;
        const dischargeM3s = Math.max(25.0, Math.round(Math.pow(widthM / 4.0, 2)));

        liveResults.push({
          id: `osm-${item.osm_type || 'river'}-${item.osm_id || Math.abs(Math.round(lat * 1000))}`,
          name: itemName,
          displayName: item.display_name || `${itemName} (OSM Global Detection)`,
          country: item.display_name?.split(',').slice(-1)[0]?.trim(),
          lat,
          lng,
          estimatedDischargeM3s: dischargeM3s,
          estimatedWidthM: widthM,
          osmType: item.osm_type,
          osmId: item.osm_id ? Number(item.osm_id) : undefined,
          description: `Full-river OpenStreetMap + Copernicus DEM candidate at [${lat.toFixed(4)}, ${lng.toFixed(4)}].`,
          geojson: item.geojson,
        });
      }

      return [...localMatches, ...liveResults];
    }
  } catch (err) {
    console.warn('Live OSM river search fallback to curated catalog:', err);
  }

  return localMatches;
}

/**
 * Build a real RiverReachDefinition for any coordinates and river geometry on Earth
 * using real Copernicus GLO-30 DEM elevation sampling and Origin-to-Disposure orientation.
 */
export async function buildRealWorldRiverReach(
  id: string,
  name: string,
  centerLat: number,
  centerLng: number,
  options: {
    reachLengthM?: number;
    meanWidthM?: number;
    dischargeM3s?: number;
    manningN?: number;
    geojson?: any;
  } = {}
): Promise<RiverReachDefinition> {
  const targetLenM = options.reachLengthM || 10000.0;
  const meanWidthM = options.meanWidthM || lookupGrwlRiverWidth(centerLat, centerLng) || 120.0;
  const dischargeM3s = options.dischargeM3s || Math.max(30.0, Math.round(Math.pow(meanWidthM / 4.0, 2)));
  const manningN = options.manningN || 0.032;

  // 1. Extract & stitch centerline coordinates along actual waterway
  let rawCoords: { lat: number; lng: number }[] = [];

  if (options.geojson) {
    const extracted = extractSegmentsFromGeoJson(options.geojson);
    if (extracted.length > 0) {
      const stitched = stitchOsmSegmentsToMainstem(extracted, centerLat, centerLng);
      rawCoords = downsamplePolyline(stitched, 55);
    }
  } else {
    const dbMatch = GLOBAL_RIVER_DATABASE.find((r) => r.id === id);
    if (dbMatch && dbMatch.centerline.length >= 2) {
      rawCoords = dbMatch.centerline.map((pt) => ({ lat: pt.lat, lng: pt.lng }));
    }
  }

  // If no GeoJSON or curated centerline, probe 8 valley azimuths via Copernicus GLO-30 DEM
  // so we trace the lowest terrain axis rather than climbing a canyon hillside.
  if (rawCoords.length < 2) {
    const halfLenM = targetLenM * 0.5;
    const cosLat = Math.max(0.2, Math.cos((centerLat * Math.PI) / 180));
    const probeAngles = 8;
    const probeCoords: { lat: number; lng: number }[] = [];
    for (let a = 0; a < probeAngles; a++) {
      const theta = (a * Math.PI) / probeAngles;
      const dLatRad = (halfLenM * Math.cos(theta)) / 111320.0;
      const dLngRad = (halfLenM * Math.sin(theta)) / (111320.0 * cosLat);
      probeCoords.push({ lat: centerLat - dLatRad, lng: centerLng - dLngRad });
      probeCoords.push({ lat: centerLat + dLatRad, lng: centerLng + dLngRad });
    }
    let bestStart = probeCoords[0];
    let bestEnd = probeCoords[1];
    try {
      const probeDem = await fetchBulkElevations(probeCoords);
      let minValleyCost = Infinity;
      for (let a = 0; a < probeAngles; a++) {
        const zA = probeDem.elevations[2 * a];
        const zB = probeDem.elevations[2 * a + 1];
        if (zA !== null && zB !== null && Number.isFinite(zA) && Number.isFinite(zB)) {
          const avgZ = 0.5 * (zA + zB);
          if (avgZ < minValleyCost) {
            minValleyCost = avgZ;
            if (zA >= zB) {
              bestStart = probeCoords[2 * a];
              bestEnd = probeCoords[2 * a + 1];
            } else {
              bestStart = probeCoords[2 * a + 1];
              bestEnd = probeCoords[2 * a];
            }
          }
        }
      }
    } catch {
      // Fall back to probe axis 0 and let step 2 validate DEM coverage loudly
    }

    const numPts = 11;
    for (let k = 0; k < numPts; k++) {
      const frac = k / (numPts - 1);
      rawCoords.push({
        lat: bestStart.lat + frac * (bestEnd.lat - bestStart.lat),
        lng: bestStart.lng + frac * (bestEnd.lng - bestStart.lng),
      });
    }
  }

  // 2. Sample ground-truth elevations from Copernicus GLO-30 DEM
  const demResult = await fetchBulkElevations(rawCoords);
  const elevs = demResult.elevations;

  // Enforce minimum valid DEM coverage rather than fabricating fallback terrain elevations
  const validIndices: number[] = [];
  for (let k = 0; k < elevs.length; k++) {
    if (elevs[k] !== null && Number.isFinite(elevs[k]!)) {
      validIndices.push(k);
    }
  }
  const minRequired = Math.max(2, Math.ceil(rawCoords.length * 0.5));
  if (validIndices.length < minRequired) {
    throw new Error(
      `Copernicus GLO-30 DEM coverage insufficient for ${name} (${validIndices.length}/${rawCoords.length} points). Cannot invent fallback terrain elevations.`
    );
  }

  // Linearly interpolate isolated DEM voids between neighboring valid points
  const resolvedElevs: number[] = new Array(rawCoords.length);
  for (let i = 0; i < rawCoords.length; i++) {
    if (elevs[i] !== null && Number.isFinite(elevs[i]!)) {
      resolvedElevs[i] = elevs[i]!;
    } else {
      let prevIdx = -1;
      for (let p = i - 1; p >= 0; p--) {
        if (elevs[p] !== null && Number.isFinite(elevs[p]!)) { prevIdx = p; break; }
      }
      let nextIdx = -1;
      for (let n = i + 1; n < rawCoords.length; n++) {
        if (elevs[n] !== null && Number.isFinite(elevs[n]!)) { nextIdx = n; break; }
      }
      if (prevIdx >= 0 && nextIdx >= 0) {
        const t = (i - prevIdx) / (nextIdx - prevIdx);
        resolvedElevs[i] = elevs[prevIdx]! + t * (elevs[nextIdx]! - elevs[prevIdx]!);
      } else if (prevIdx >= 0) {
        resolvedElevs[i] = elevs[prevIdx]!;
      } else {
        resolvedElevs[i] = elevs[nextIdx]!;
      }
    }
  }

  // Orient Origin (highest upstream elevation) -> Disposure (lowest downstream elevation)
  if (resolvedElevs[0] < resolvedElevs[resolvedElevs.length - 1]) {
    rawCoords.reverse();
    resolvedElevs.reverse();
  }
  for (let i = 1; i < resolvedElevs.length; i++) {
    if (resolvedElevs[i] > resolvedElevs[i - 1]) {
      resolvedElevs[i] = resolvedElevs[i - 1];
    }
  }

  // Compute exact Haversine cumulative station distance and hydraulic geometry
  const channelDepthM = estimateBankfullDepthM(dischargeM3s);
  let currentStation = 0;
  const preliminaryStations: number[] = [0];
  for (let i = 1; i < rawCoords.length; i++) {
    currentStation +=
      haversineDistanceKm(rawCoords[i - 1].lat, rawCoords[i - 1].lng, rawCoords[i].lat, rawCoords[i].lng) *
      1000.0;
    preliminaryStations.push(currentStation);
  }
  const reachLengthM = currentStation > 0 ? currentStation : targetLenM;
  const isLongitudinalBasin = reachLengthM > 30000 && rawCoords.length >= 6;

  const centerline: RiverCenterlinePoint[] = rawCoords.map((pt, i) => {
    const frac = preliminaryStations[i] / Math.max(1.0, reachLengthM);
    const localW = isLongitudinalBasin
      ? Math.max(12.0, meanWidthM * (0.35 + 1.0 * Math.pow(frac, 0.75)))
      : meanWidthM;
    return {
      lat: pt.lat,
      lng: pt.lng,
      stationM: preliminaryStations[i],
      widthM: localW,
      bedElevationM: resolvedElevs[i] - channelDepthM * (isLongitudinalBasin ? 0.5 + 0.65 * frac : 1.0),
    };
  });

  // 3. Create progressive cross-sections along the river
  const numStations = Math.min(9, centerline.length);
  const crossSections: CrossSectionStation[] = [];
  for (let k = 0; k < numStations; k++) {
    const idx = Math.round((k / Math.max(1, numStations - 1)) * (centerline.length - 1));
    const pt = centerline[idx];
    const frac = idx / Math.max(1, centerline.length - 1);
    const localQ = isLongitudinalBasin ? Math.max(10.0, dischargeM3s * (0.15 + 0.95 * frac)) : dischargeM3s;
    const localDepth = estimateBankfullDepthM(localQ);
    crossSections.push(
      createDefaultEmpiricalStation(
        pt.stationM,
        pt.bedElevationM ?? 0.0,
        localQ,
        manningN,
        pt.widthM ?? meanWidthM,
        localDepth
      )
    );
  }

  // Bounding box
  let minLat = 90,
    maxLat = -90,
    minLng = 180,
    maxLng = -180;
  for (const c of rawCoords) {
    if (c.lat < minLat) minLat = c.lat;
    if (c.lat > maxLat) maxLat = c.lat;
    if (c.lng < minLng) minLng = c.lng;
    if (c.lng > maxLng) maxLng = c.lng;
  }

  const pad = Math.max(0.01, Math.min(0.1, Math.max(maxLat - minLat, maxLng - minLng) * 0.05));

  return {
    id,
    name,
    description: `Full-course river reach (${(reachLengthM / 1000).toFixed(1)} km) built from real waterway geometry and Copernicus GLO-30 DEM bathymetry.`,
    source: 'hydrorivers',
    centerline,
    crossSections,
    bounds: [minLat - pad, minLng - pad, maxLat + pad, maxLng + pad],
    reachLengthM,
    meanWidthM,
    defaultManningN: manningN,
    upstreamDischargeEstimateM3s: dischargeM3s,
  };
}

/**
 * Detect and build a COMPLETE river from Origin to Disposure from any clicked coordinate
 * or global search entry:
 * 1. Curated segment-polyline match within 60 km -> instant full Origin-to-Disposure reach
 * 2. Live OpenStreetMap Overpass API waterway relation / named way chain + Copernicus GLO-30 DEM
 * 3. Fallback curated basin match (within 250 km) or DEM 8-azimuth valley tracer
 */
export async function detectFullRiverFromOriginToDisposure(
  lat: number,
  lng: number,
  options: {
    id?: string;
    nameHint?: string;
    preferCuratedWithinKm?: number;
    preferLiveOsm?: boolean;
    osmType?: string;
    osmId?: number;
    geojson?: any;
    meanWidthM?: number;
    dischargeM3s?: number;
    fallbackReachLengthM?: number;
  } = {}
): Promise<FullRiverDetectionResult> {
  // 1. Check curated 30-river Origin-to-Disposure database by full polyline segment distance
  if (!options.preferLiveOsm && !options.geojson && !options.osmId) {
    const maxCuratedKm = options.preferCuratedWithinKm ?? 60;
    const match = findNearestGlobalRiver(lat, lng, maxCuratedKm);
    if (match) {
      return {
        reach: convertEntryToReachDefinition(match.river),
        sourceType: 'curated-full',
        distanceKm: match.distanceKm,
        originName: match.river.originName || 'Origin',
        disposureName: match.river.disposureName || 'Disposure',
      };
    }
  }

  // Query live Copernicus GloFAS discharge cleanly with bounded timeout (4s)
  const liveDischargePromise = fetchLiveCopernicusDischarge(lat, lng);
  const liveQ = await Promise.race<Awaited<typeof liveDischargePromise>>([
    liveDischargePromise,
    new Promise((resolve) => setTimeout(() => resolve(null), 4000)),
  ]);

  const widthEstimate = options.meanWidthM || lookupGrwlRiverWidth(lat, lng) || 120.0;
  const dischargeEstimate =
    options.dischargeM3s || liveQ?.dischargeM3s || Math.max(30.0, Math.round(Math.pow(widthEstimate / 4.0, 2)));

  // 2. Live OSM Overpass full-relation / named-way stitching (or provided MultiLineString GeoJSON)
  let osmGeojson = options.geojson;
  let resolvedName = options.nameHint || `River at ${lat.toFixed(3)}, ${lng.toFixed(3)}`;
  let osmId = options.osmId;

  const osmSegments = extractSegmentsFromGeoJson(osmGeojson);
  const existingStitchedLenKm =
    osmSegments.length > 0 ? polylineLengthKm(stitchOsmSegmentsToMainstem(osmSegments, lat, lng)) : 0;
  const needsOverpassFetch = osmSegments.length === 0 || existingStitchedLenKm < 5.0;

  if (needsOverpassFetch) {
    const overpass = await fetchFullRiverGeometryFromOverpass(lat, lng, {
      osmType: options.osmType,
      osmId: options.osmId,
      nameHint: options.nameHint,
    });
    if (overpass && overpass.coords.length >= 2) {
      const overpassLenKm = polylineLengthKm(overpass.coords);
      const geojsonStitchedLenKm =
        osmSegments.length > 0 ? polylineLengthKm(stitchOsmSegmentsToMainstem(osmSegments, lat, lng)) : 0;
      if (overpassLenKm >= geojsonStitchedLenKm) {
        osmGeojson = {
          type: 'LineString',
          coordinates: overpass.coords.map((p) => [p.lng, p.lat]),
        };
        resolvedName = overpass.name;
        osmId = overpass.osmId ?? osmId;
      }
    }
  }

  if (osmGeojson) {
    const reachId = options.id || `osm-full-${osmId || `${lat.toFixed(3)}_${lng.toFixed(3)}`}`;
    const reach = await buildRealWorldRiverReach(reachId, resolvedName, lat, lng, {
      meanWidthM: widthEstimate,
      dischargeM3s: dischargeEstimate,
      geojson: osmGeojson,
    });
    return {
      reach,
      sourceType: 'osm-overpass-full',
      distanceKm: minDistancePointToCoordsKm(lat, lng, reach.centerline),
      originName: `Upstream Origin (${(reach.centerline[0]?.bedElevationM ?? 0).toFixed(1)} m)`,
      disposureName: `Downstream Disposure (${(reach.centerline[reach.centerline.length - 1]?.bedElevationM ?? 0).toFixed(1)} m)`,
    };
  }

  // 3. Fallback: if within 250 km of a major curated river (and not forcing local DEM trace), use it
  if (!options.preferLiveOsm) {
    const basinMatch = findNearestGlobalRiver(lat, lng, 250);
    if (basinMatch) {
      return {
        reach: convertEntryToReachDefinition(basinMatch.river),
        sourceType: 'curated-full',
        distanceKm: basinMatch.distanceKm,
        originName: basinMatch.river.originName || 'Origin',
        disposureName: basinMatch.river.disposureName || 'Disposure',
      };
    }
  }

  // 4. Final fallback: Copernicus GLO-30 DEM 8-azimuth valley tracer around pin
  const reachId = options.id || `dem-valley-${lat.toFixed(3)}_${lng.toFixed(3)}`;
  const reach = await buildRealWorldRiverReach(reachId, resolvedName, lat, lng, {
    reachLengthM: options.fallbackReachLengthM || 15000.0,
    meanWidthM: widthEstimate,
    dischargeM3s: dischargeEstimate,
  });
  return {
    reach,
    sourceType: 'dem-traced',
    distanceKm: 0,
    originName: `Valley Origin (${(reach.centerline[0]?.bedElevationM ?? 0).toFixed(1)} m)`,
    disposureName: `Valley Disposure (${(reach.centerline[reach.centerline.length - 1]?.bedElevationM ?? 0).toFixed(1)} m)`,
  };
}
