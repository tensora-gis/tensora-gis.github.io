/**
 * SWORD (SWOT River Database) Topology Ingestion Module
 *
 * Extracts reach topology, reach IDs, node connectivity, and Strahler stream orders.
 * License: Open / CC-BY-4.0 (NASA / CNES)
 */

export interface SwordReach {
  reachId: string;
  riverName: string;
  strahlerOrder: number;
  nextDownstreamReachId?: string;
  coordinates: [number, number][]; // [lon, lat]
  lengthM: number;
  slopeMmPerKm: number;
}

export function parseSwordTopologyRecord(raw: any): SwordReach {
  const numOr = (v: unknown, fb: number) => (v !== undefined && v !== null && Number.isFinite(Number(v)) ? Number(v) : fb);
  return {
    reachId: String(raw.reach_id ?? raw.id),
    riverName: String(raw.river_name ?? raw.name ?? 'Unnamed River'),
    strahlerOrder: numOr(raw.strahler_order ?? raw.order, 1),
    nextDownstreamReachId: raw.next_down != null ? String(raw.next_down) : undefined,
    coordinates: Array.isArray(raw.coords) ? raw.coords : [],
    lengthM: numOr(raw.length_m, 0),
    slopeMmPerKm: numOr(raw.slope, 100),
  };
}
