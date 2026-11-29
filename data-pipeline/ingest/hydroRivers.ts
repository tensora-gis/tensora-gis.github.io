/**
 * HydroRIVERS / FAO Global Rivers Ingestion Module
 *
 * Ingests reach drainage area, river slope, and flow direction network.
 * License: Open / FAO rivers CC-BY-4.0
 */

export interface HydroRiversRecord {
  hydroId: number;
  basinId: number;
  catchmentAreaKm2: number;
  flowDistanceToSinkKm: number;
  slopeDegrees: number;
  meanAnnualDischargeM3s: number;
}

export function parseHydroRiversRecord(raw: any): HydroRiversRecord {
  const numOr = (v: unknown, fb: number) => (v !== undefined && v !== null && Number.isFinite(Number(v)) ? Number(v) : fb);
  return {
    hydroId: Number(raw.HYRIV_ID ?? raw.id),
    basinId: Number(raw.MAIN_RIV ?? raw.basin),
    catchmentAreaKm2: numOr(raw.UPLAND_SKM ?? raw.catchment, 0),
    flowDistanceToSinkKm: numOr(raw.DIST_DN_KM, 0),
    slopeDegrees: numOr(raw.SLOPE_DEG, 0),
    meanAnnualDischargeM3s: numOr(raw.DIS_AV_CMS, 0),
  };
}
