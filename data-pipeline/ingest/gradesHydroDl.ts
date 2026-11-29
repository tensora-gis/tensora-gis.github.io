/**
 * GRADES-hydroDL Discharge Ingestion Module
 *
 * Daily modeled discharge for ~2.94M reaches worldwide.
 * License Guardrail: CC BY-NC 4.0 (Non-commercial research & education only).
 */

export interface GradesDischargeRecord {
  reachId: string;
  meanDailyDischargeM3s: number;
  q10FloodM3s: number;
  q100FloodM3s: number;
  dataLicense: 'CC BY-NC 4.0';
  isCommercialAllowed: false;
}

export function parseGradesRecord(raw: any): GradesDischargeRecord {
  const numOr = (v: unknown, fb: number) => (v !== undefined && v !== null && Number.isFinite(Number(v)) ? Number(v) : fb);
  return {
    reachId: String(raw.reach_id),
    meanDailyDischargeM3s: numOr(raw.q_mean, 0),
    q10FloodM3s: numOr(raw.q_10, 0),
    q100FloodM3s: numOr(raw.q_100, 0),
    dataLicense: 'CC BY-NC 4.0',
    isCommercialAllowed: false,
  };
}
