/**
 * GRWL (Global River Widths from Landsat) Ingestion Module
 *
 * Satellite-derived river widths at mean discharge (Allen & Pavelsky).
 * License: CC BY 4.0
 */

export interface GrwlRecord {
  segmentId: string;
  reachId?: string;
  widthM: number;
  lat: number;
  lng: number;
}

export function parseGrwlRecord(raw: any): GrwlRecord {
  const lonVal = raw.lon ?? raw.lng;
  return {
    segmentId: String(raw.segment_id ?? raw.id),
    reachId: raw.reach_id != null ? String(raw.reach_id) : undefined,
    widthM: raw.width_m != null && Number.isFinite(Number(raw.width_m)) ? Number(raw.width_m) : 0,
    lat: Number(raw.lat),
    lng: Number(lonVal),
  };
}
