/**
 * SWOT RiverSP Altimetry Ingestion Module
 *
 * Satellite radar altimetry Water Surface Elevation (WSE) & surface slopes for WSE calibration.
 * Source: NASA / CNES SWOT Open Mission Data
 */

export interface SwotRiverSpRecord {
  reachId: string;
  passDate: string;
  wseM: number;
  wseUncertaintyM: number;
  slopeMmPerKm: number;
  observedWidthM: number;
}

export function parseSwotRiverSp(raw: any): SwotRiverSpRecord {
  const numOr = (v: unknown, fb: number) => (v !== undefined && v !== null && Number.isFinite(Number(v)) ? Number(v) : fb);
  return {
    reachId: String(raw.reach_id),
    passDate: String(raw.pass_date ?? new Date().toISOString().split('T')[0]),
    wseM: numOr(raw.wse, 0),
    wseUncertaintyM: numOr(raw.wse_u, 0.15),
    slopeMmPerKm: numOr(raw.slope, 100),
    observedWidthM: numOr(raw.width, 0),
  };
}
