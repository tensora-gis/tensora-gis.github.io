/**
 * Multi-Format River CFD Data Exporter
 *
 * Implements:
 * 1. 6-Sheet Professional Engineering Excel (.xlsx) via ExcelJS
 * 2. GeoJSON FeatureCollection with 2D cell hydraulic attributes
 * 3. ESRI ASCII Raster Grid (.asc)
 * 4. CSV Hydraulic Profiles & Gauge Hydrograph Timeseries
 */

import type ExcelJS from 'exceljs';
import { loadExcelJS } from '../../utils/excelLoader';
import {
  DprDesignStandard,
  DPR_COLORS,
  DPR_BORDERS,
  appendWorkedCalculationRow,
  applyComplianceConditionalFormatting,
  buildSectionHeader,
  buildTitleBanner,
  getDefaultDprMetadata,
  getGlobalDesignStandard,
  uniqueSheetName,
} from '../../utils/dprExcelBase';
import {
  RiverGridMesh,
  HydrodynamicsState,
  RiverCfdSummary,
  RiverReachDefinition,
} from '../types/riverReach';
import { TurbulenceState, TurbulenceParameters } from '../types/turbulence';
import { SedimentState, SedimentParameters } from '../types/sediment';
import { RiverHydraulicStructure } from '../structures/structureTypes';
import { SwotCalibrationResult } from '../calibration/swotCalibration';

const HEADER_FILL = {
  type: 'pattern' as const,
  pattern: 'solid' as const,
  fgColor: { argb: 'FF1E293B' }, // Slate 800
};

const HEADER_FONT = {
  name: 'Segoe UI',
  size: 11,
  bold: true,
  color: { argb: 'FFFFFFFF' },
};

const SUBHEADER_FILL = {
  type: 'pattern' as const,
  pattern: 'solid' as const,
  fgColor: { argb: 'FFF1F5F9' }, // Slate 100
};

const THIN_BORDER = {
  top: { style: 'thin' as const, color: { argb: 'FFE2E8F0' } },
  left: { style: 'thin' as const, color: { argb: 'FFE2E8F0' } },
  bottom: { style: 'thin' as const, color: { argb: 'FFE2E8F0' } },
  right: { style: 'thin' as const, color: { argb: 'FFE2E8F0' } },
};

export interface FullRiverExportPayload {
  reach: RiverReachDefinition;
  mesh: RiverGridMesh;
  hydro: HydrodynamicsState;
  turb: TurbulenceState;
  sed: SedimentState;
  structures: RiverHydraulicStructure[];
  summary: RiverCfdSummary;
  turbParams: TurbulenceParameters;
  sedParams: SedimentParameters;
  calibrationResult?: SwotCalibrationResult | null;
  designStandard?: DprDesignStandard;
}

/**
 * Generate 8-Sheet Professional DPR Engineering River CFD Excel Workbook
 */
export async function createRiverExcelWorkbook(
  payload: FullRiverExportPayload
): Promise<ArrayBuffer> {
  const {
    reach,
    mesh,
    hydro,
    turb,
    sed,
    structures,
    summary,
    turbParams,
    sedParams,
    calibrationResult,
    designStandard,
  } = payload;

  const std = designStandard ?? getGlobalDesignStandard();
  const isIndian = std === 'INDIAN_DPR';
  const meta = getDefaultDprMetadata('river', std);
  meta.targetChainage = `${reach.name} (${reach.reachLengthM.toFixed(0)} m)`;
  meta.demProvenance = mesh.lidarMetadata?.source || `${reach.source.toUpperCase()} Mesh Bathymetry`;

  const ExcelJSModule = await loadExcelJS();
  const workbook = new ExcelJSModule.Workbook();
  workbook.creator = 'Tensora GIS — River Analysis & CFD Engine';
  workbook.created = new Date();

  const numCells = Math.max(1, mesh.cells.length);
  const lastHydroRow = 7 + mesh.cells.length;
  const lastTurbRow = 7 + mesh.cells.length;
  const lastSedRow = 7 + mesh.cells.length;
  const lastStructRow = 7 + Math.max(1, structures.length);

  // =========================================================================
  // Sheet 0: 00_IRC89_Codal_Constants (Design Rules & Codal Thresholds)
  // =========================================================================
  const ws0 = workbook.addWorksheet(uniqueSheetName(workbook, '00_IRC89_Codal_Constants'), {
    views: [{ showGridLines: true }],
  });
  ws0.columns = [
    { width: 28 },
    { width: 22 },
    { width: 16 },
    { width: 14 },
    { width: 42 },
  ];
  buildTitleBanner(ws0, meta, 5);
  buildSectionHeader(ws0, 'GOVERNING CODAL PARAMETERS FOR RIVER TRAINING & SCOUR AUDIT', 5);
  const cHead0 = ws0.addRow(['Parameter Name', 'Codal Reference', 'Threshold', 'Units', 'Notes / Engineering Governance']);
  cHead0.eachCell((c) => {
    c.fill = HEADER_FILL;
    c.font = HEADER_FONT;
  });

  const minFreeboardM = isIndian ? 1.5 : 1.0;
  const maxPermissibleFroude = 0.95;
  const maxMassBalanceErrPct = 1.0;
  const maxScourToDepthRatio = 2.5;
  const laceyConstantK = 0.473;
  const defaultBankSlopeH = 2.0;

  const constRows: [string, string, number, string, string][] = [
    ['Minimum Freeboard (HFL -> Crest)', isIndian ? 'IRC:89-2019 Cl. 5.3 / IS 12094' : 'USACE EM 1110-2-1913', minFreeboardM, 'm', 'Minimum flood embankment / guide-bund freeboard above HFL'],
    ['Critical Froude Warning Limit', isIndian ? 'IRC:SP:13 / IS 6938' : 'USACE HEC-RAS 2D', maxPermissibleFroude, '-', 'Subcritical channel stability upper limit before hydraulic jump'],
    ['Continuity Mass Error Ceiling', 'Saint-Venant 2D Conservation', maxMassBalanceErrPct, '%', 'Reynolds Transport Theorem mass balance convergence criterion'],
    ['Lacey Scour Multiplier', isIndian ? 'IRC:78-2014 Cl. 703 / IS 10751' : 'FHWA HEC-18', laceyConstantK, '-', 'R_lacey = 0.473 * (Q / f)^(1/3) regime scour depth'],
    ['Max Allowable Local Scour / Depth', isIndian ? 'IRC:89-2019' : 'FHWA HEC-18', maxScourToDepthRatio, 'ratio', 'Excessive local pier/spur scour threshold requiring apron protection'],
    ['Standard Embankment Side Slope', isIndian ? 'IRC:89-2019' : 'USACE EM 1110-2-1601', defaultBankSlopeH, 'H:1V', 'Nominal riprap launching apron / slope protection batter'],
  ];
  for (const r of constRows) {
    const row = ws0.addRow(r);
    row.getCell(3).numFmt = '0.000';
    row.eachCell((c) => { c.border = THIN_BORDER; });
  }

  // =========================================================================
  // Sheet 1: 01_Executive_Summary (Linked Dynamic Excel Formulas)
  // =========================================================================
  const ws1 = workbook.addWorksheet(uniqueSheetName(workbook, '01_Executive_Summary'), {
    views: [{ showGridLines: true }],
  });
  ws1.columns = [{ width: 38 }, { width: 22 }, { width: 16 }, { width: 42 }];
  buildTitleBanner(ws1, meta, 4);

  const metaRow1 = ws1.addRow(['Reach Name', reach.name, 'Solver Backend', summary.backendUsed.toUpperCase()]);
  const metaRow2 = ws1.addRow([
    'Turbulence Closure',
    turbParams.model.toUpperCase(),
    'Sediment Formula',
    sedParams.formula.toUpperCase(),
  ]);
  const metaRow3 = ws1.addRow([
    'Reach Length (m)',
    Number(reach.reachLengthM.toFixed(1)),
    'Domain Mesh',
    `${mesh.nx} x ${mesh.ny} (${mesh.cells.length} FVM cells)`,
  ]);
  for (const r of [metaRow1, metaRow2, metaRow3]) {
    r.eachCell((c) => { c.border = THIN_BORDER; });
  }
  ws1.addRow([]);

  const titleRow1 = ws1.addRow(['Engineering Metric', 'Computed Value', 'Units', 'Dynamic Link / Audit Basis']);
  titleRow1.eachCell((c) => {
    c.fill = HEADER_FILL;
    c.font = HEADER_FONT;
  });

  const sHydro = `'03_2D_Hydrodynamics'`;
  const sTurb = `'04_RANS_Turbulence'`;
  const sSed = `'05_Sediment_Morphodynamics'`;

  const execRows: {
    label: string;
    formula?: string;
    value: number | string;
    numFmt?: string;
    unit: string;
    note: string;
  }[] = [
    { label: 'Total Simulation Duration', value: Number(summary.totalTimeSimulatedSec.toFixed(2)), numFmt: '0.00', unit: 's', note: `Completed ${summary.totalSteps} explicit FVM timesteps` },
    { label: 'Total Computational Cells', formula: `COUNTA(${sHydro}!A8:A${lastHydroRow})`, value: mesh.cells.length, numFmt: '#,##0', unit: 'cells', note: 'Active 2D structured quad grid count' },
    { label: 'Maximum Water Depth (h_max)', formula: `MAX(${sHydro}!E8:E${lastHydroRow})`, value: Number(summary.maxWaterDepthM.toFixed(3)), numFmt: '0.000', unit: 'm', note: 'Formula linked from 03_2D_Hydrodynamics!E' },
    { label: 'Maximum Water Surface Elevation (WSE_max)', formula: `MAX(${sHydro}!F8:F${lastHydroRow})`, value: Number(summary.maxWseM.toFixed(3)), numFmt: '0.000', unit: 'm MSL', note: 'Peak flood stage along modeled reach' },
    { label: 'Maximum Flow Velocity (|V|_max)', formula: `MAX(${sHydro}!I8:I${lastHydroRow})`, value: Number(summary.maxVelocityMs.toFixed(3)), numFmt: '0.000', unit: 'm/s', note: 'Formula linked from 03_2D_Hydrodynamics!I' },
    { label: 'Mean Channel Velocity (Domain Avg)', formula: `AVERAGE(${sHydro}!I8:I${lastHydroRow})`, value: Number(summary.meanVelocityMs.toFixed(3)), numFmt: '0.000', unit: 'm/s', note: 'Mean magnitude across modeled reach' },
    { label: 'Peak Froude Number (Fr_max)', formula: `MAX(${sHydro}!J8:J${lastHydroRow})`, value: Number(Math.max(...Array.from(hydro.froude), 0).toFixed(3)), numFmt: '0.000', unit: '-', note: 'Critical threshold >= 1.0 marks hydraulic jumps' },
    { label: 'Supercritical Cells (Fr >= 1.0)', formula: `COUNTIF(${sHydro}!J8:J${lastHydroRow}, ">=1")`, value: summary.criticalFroudeCellsCount, numFmt: '#,##0', unit: 'cells', note: 'Dynamic COUNTIF over cell Froude numbers' },
    { label: 'Total Inundation Area', value: Number(summary.totalInundationAreaHa.toFixed(3)), numFmt: '0.000', unit: 'ha', note: 'Area-integrated wet cell footprint (h > 0.01 m)' },
    { label: 'Total Water Volume in Domain', value: Number(summary.totalWaterVolumeM3.toFixed(1)), numFmt: '#,##0.0', unit: 'm³', note: 'Instantaneous fluid storage across mesh' },
    { label: 'Mass Conservation Balance Error', value: Number(summary.massConservationErrorPercent.toFixed(4)), numFmt: '0.0000', unit: '%', note: 'Reynolds Transport Theorem inflow vs storage vs outflow' },
    { label: 'Maximum Eddy Viscosity (nu_t,max)', formula: `MAX(${sTurb}!B8:B${lastTurbRow})`, value: Number((summary.turbulenceSummary?.maxNuT ?? 0).toFixed(5)), numFmt: '0.00000', unit: 'm²/s', note: 'Formula linked from 04_RANS_Turbulence!B' },
    { label: 'Max Local Scour Depth (-Dz_b)', formula: `ABS(MIN(${sSed}!F8:F${lastSedRow}))`, value: Number((summary.sedimentSummary?.maxScourDepthM ?? 0).toFixed(4)), numFmt: '0.0000', unit: 'm', note: 'Peak Exner bed degradation in reach' },
    { label: 'Net Sediment Bed Volume Change', value: Number((summary.sedimentSummary?.netBedVolumeChangeM3 ?? 0).toFixed(2)), numFmt: '0.00', unit: 'm³', note: 'Negative = net scour, Positive = net deposition' },
  ];

  for (const r of execRows) {
    const cellVal = r.formula ? { formula: r.formula, result: r.value } : r.value;
    const row = ws1.addRow([r.label, cellVal, r.unit, r.note]);
    if (r.numFmt) row.getCell(2).numFmt = r.numFmt;
    row.eachCell((c) => { c.border = THIN_BORDER; });
  }

  // =========================================================================
  // Sheet 2: 02_Worked_River_Training_Calcs (IRC:89 / IRC:78 / FHWA Engineering Audit)
  // =========================================================================
  const ws2Calc = workbook.addWorksheet(uniqueSheetName(workbook, '02_Worked_River_Training_Calcs'), {
    views: [{ showGridLines: true }],
  });
  ws2Calc.columns = [
    { width: 10 },
    { width: 28 },
    { width: 28 },
    { width: 32 },
    { width: 18 },
    { width: 12 },
    { width: 26 },
    { width: 22 },
    { width: 14 },
  ];
  buildTitleBanner(ws2Calc, meta, 9);
  buildSectionHeader(ws2Calc, 'WORKED CODAL DESIGN VERIFICATION (LIVE EXCEL FORMULAS)', 9);
  const wCalcHdr = ws2Calc.addRow([
    'Step',
    'Design Parameter',
    'Governing Formula',
    'Numerical Substitution',
    'Computed Value',
    'Unit',
    'Code / Clause',
    'Permissible Limit',
    'Status',
  ]);
  wCalcHdr.eachCell((c) => {
    c.fill = HEADER_FILL;
    c.font = HEADER_FONT;
  });

  const qDesign = reach.upstreamDischargeEstimateM3s || summary.meanVelocityMs * summary.maxWaterDepthM * reach.meanWidthM || 50;
  const d50Mm = Math.max(0.05, sedParams.d50Mm || 0.5);
  const fLacey = 1.76 * Math.sqrt(d50Mm);
  const laceyWaterwayM = 4.83 * Math.sqrt(Math.max(1, qDesign));
  const regimeScourDepthM = laceyConstantK * Math.cbrt(Math.max(1, qDesign) / Math.max(0.2, fLacey));
  const peakFroude = Math.max(...Array.from(hydro.froude), 0);

  // Store numeric inputs in a clean parameter block? Or reference 00_IRC89_Codal_Constants directly!
  const sC = `'00_IRC89_Codal_Constants'`;
  const sE = `'01_Executive_Summary'`;

  appendWorkedCalculationRow(ws2Calc, {
    stepNo: '1.1',
    parameter: "Lacey's Silt Factor (f)",
    formulaSymbolic: 'f = 1.76 * SQRT(d50_mm)',
    substitutionFormula: `CONCAT("1.76 * SQRT(", ${d50Mm.toFixed(3)}, ")")`,
    computedFormula: `1.76 * SQRT(${d50Mm})`,
    computedResult: Number(fLacey.toFixed(3)),
    unit: '-',
    codalClause: isIndian ? 'IRC:78-2014 Cl. 703.2' : 'Regime Bed Theory',
    permissibleLimit: '0.50 - 3.50 nominal',
    complianceFormula: `IF(AND(E8>=0.3,E8<=5.0),"PASS","MARGINAL")`,
    complianceResult: fLacey >= 0.3 && fLacey <= 5.0 ? 'PASS' : 'MARGINAL',
    numFmt: '0.000',
  });

  appendWorkedCalculationRow(ws2Calc, {
    stepNo: '1.2',
    parameter: 'Lacey Regime Scour Depth (R)',
    formulaSymbolic: 'R = 0.473 * (Q / f)^(1/3)',
    substitutionFormula: `CONCAT("0.473 * (", ${qDesign.toFixed(1)}, " / ", ROUND(E8,2), ")^(1/3)")`,
    computedFormula: `${sC}!C11 * (${qDesign} / MAX(0.2, E8))^(1/3)`,
    computedResult: Number(regimeScourDepthM.toFixed(2)),
    unit: 'm',
    codalClause: isIndian ? 'IRC:89-2019 Cl. 5.4 / IRC:78' : 'FHWA HEC-18 Regime Bound',
    permissibleLimit: '<= 25.0 m normal range',
    complianceFormula: `IF(E9<=25,"PASS","MARGINAL")`,
    complianceResult: regimeScourDepthM <= 25 ? 'PASS' : 'MARGINAL',
    numFmt: '0.00',
  });

  appendWorkedCalculationRow(ws2Calc, {
    stepNo: '1.3',
    parameter: "Lacey's Regime Waterway (P)",
    formulaSymbolic: 'P = 4.83 * SQRT(Q)',
    substitutionFormula: `CONCAT("4.83 * SQRT(", ${qDesign.toFixed(1)}, ") vs Width ", ${reach.meanWidthM.toFixed(1)})`,
    computedFormula: `4.83 * SQRT(${qDesign})`,
    computedResult: Number(laceyWaterwayM.toFixed(1)),
    unit: 'm',
    codalClause: isIndian ? 'IRC:89-2019 Cl. 4.2' : 'Alluvial Channel Width',
    permissibleLimit: `Actual Width ${reach.meanWidthM.toFixed(1)} m`,
    complianceFormula: `IF(${reach.meanWidthM}>=0.75*E10,"PASS","MARGINAL")`,
    complianceResult: reach.meanWidthM >= 0.75 * laceyWaterwayM ? 'PASS' : 'MARGINAL',
    numFmt: '0.0',
  });

  appendWorkedCalculationRow(ws2Calc, {
    stepNo: '1.4',
    parameter: 'Peak Channel Froude Number',
    formulaSymbolic: 'Fr = |V| / SQRT(g * h)',
    substitutionFormula: `CONCAT("MAX(|V|) / SQRT(9.81 * h) = ", ROUND(${sE}!B18, 3))`,
    computedFormula: `${sE}!B18`,
    computedResult: Number(peakFroude.toFixed(3)),
    unit: '-',
    codalClause: isIndian ? 'IRC:SP:13 / IS 6938' : 'USACE Channel Stability',
    permissibleLimit: `< ${maxPermissibleFroude} subcritical`,
    complianceFormula: `IF(E11<${sC}!C9,"PASS",IF(E11<1.1,"MARGINAL","FAIL"))`,
    complianceResult: peakFroude < maxPermissibleFroude ? 'PASS' : peakFroude < 1.1 ? 'MARGINAL' : 'FAIL',
    numFmt: '0.000',
  });

  appendWorkedCalculationRow(ws2Calc, {
    stepNo: '1.5',
    parameter: 'Continuity Mass Conservation Error',
    formulaSymbolic: '|V_curr - V_exp| / (V_0 + V_in) * 100',
    substitutionFormula: `CONCAT("Mass imbalance = ", ROUND(${sE}!B22, 4), "%")`,
    computedFormula: `${sE}!B22`,
    computedResult: Number(summary.massConservationErrorPercent.toFixed(4)),
    unit: '%',
    codalClause: '2D FVM Conservation Audit',
    permissibleLimit: `<= ${maxMassBalanceErrPct.toFixed(1)}%`,
    complianceFormula: `IF(E12<=${sC}!C10,"PASS",IF(E12<=5.0,"MARGINAL","FAIL"))`,
    complianceResult:
      summary.massConservationErrorPercent <= maxMassBalanceErrPct
        ? 'PASS'
        : summary.massConservationErrorPercent <= 5.0
          ? 'MARGINAL'
          : 'FAIL',
    numFmt: '0.0000',
  });

  applyComplianceConditionalFormatting(ws2Calc, 'I', 8, 12);

  // =========================================================================
  // Sheet 3: 03_2D_Hydrodynamics (Numeric columns referenced by Sheets 1 & 2)
  // =========================================================================
  const ws2 = workbook.addWorksheet(uniqueSheetName(workbook, '03_2D_Hydrodynamics'), {
    views: [{ showGridLines: true }],
  });
  ws2.columns = [
    { width: 10 },
    { width: 14 },
    { width: 14 },
    { width: 14 },
    { width: 14 },
    { width: 14 },
    { width: 14 },
    { width: 14 },
    { width: 14 },
    { width: 12 },
    { width: 14 },
    { width: 10 },
  ];
  buildTitleBanner(ws2, meta, 12);

  const headerRow2 = ws2.addRow([
    'Cell ID',
    'Latitude',
    'Longitude',
    'Bed Elev (m)',
    'Depth h (m)',
    'WSE (m MSL)',
    'Vel u (m/s)',
    'Vel v (m/s)',
    'Vel Mag (m/s)',
    'Froude Fr',
    'Shear Tau (Pa)',
    'Wet Status',
  ]);
  headerRow2.eachCell((c) => {
    c.fill = HEADER_FILL;
    c.font = HEADER_FONT;
  });

  for (let c = 0; c < mesh.cells.length; c++) {
    const cell = mesh.cells[c];
    const hVal = hydro.depth[c] || 0;
    const row = ws2.addRow([
      cell.id,
      Number(cell.centerLat.toFixed(6)),
      Number(cell.centerLng.toFixed(6)),
      Number(cell.bedElevation.toFixed(3)),
      Number(hVal.toFixed(3)),
      { formula: `D${8 + c}+E${8 + c}`, result: Number((cell.bedElevation + hVal).toFixed(3)) },
      Number((hydro.u[c] || 0).toFixed(3)),
      Number((hydro.v[c] || 0).toFixed(3)),
      { formula: `SQRT(G${8 + c}^2+H${8 + c}^2)`, result: Number((hydro.velocityMag[c] || 0).toFixed(3)) },
      { formula: `IF(E${8 + c}>0.001, I${8 + c}/SQRT(9.81*E${8 + c}), 0)`, result: Number((hydro.froude[c] || 0).toFixed(3)) },
      Number((hydro.shearStress[c] || 0).toFixed(2)),
      hydro.isWet[c] ? 'WET' : 'DRY',
    ]);
    row.getCell(2).numFmt = '0.000000';
    row.getCell(3).numFmt = '0.000000';
    for (const colIdx of [4, 5, 6, 7, 8, 9, 10]) row.getCell(colIdx).numFmt = '0.000';
    row.getCell(11).numFmt = '0.00';
    row.eachCell((cellObj) => {
      cellObj.border = THIN_BORDER;
    });
  }

  // =========================================================================
  // Sheet 4: 04_RANS_Turbulence
  // =========================================================================
  const ws3 = workbook.addWorksheet(uniqueSheetName(workbook, '04_RANS_Turbulence'), {
    views: [{ showGridLines: true }],
  });
  ws3.columns = [
    { width: 10 },
    { width: 18 },
    { width: 18 },
    { width: 22 },
    { width: 18 },
    { width: 22 },
  ];
  buildTitleBanner(ws3, meta, 6);

  const isOmegaModel = turbParams.model === 'k-omega-sst';
  const headerRow3 = ws3.addRow([
    'Cell ID',
    'Eddy Viscosity nu_t (m²/s)',
    'TKE k (m²/s²)',
    isOmegaModel ? 'Specific Dissipation omega (1/s)' : 'Dissipation eps (m²/s³)',
    'Production P_k (m²/s³)',
    'Turbulent Length Scale (m)',
  ]);
  headerRow3.eachCell((c) => {
    c.fill = HEADER_FILL;
    c.font = HEADER_FONT;
  });

  const cMu4 = turbParams.cMu || 0.09;
  for (let c = 0; c < mesh.cells.length; c++) {
    const h = hydro.depth[c] || 0;
    const kVal = turb.k[c] || 0;
    const eoVal = turb.epsOrOmega[c] || 0;
    const lengthScale =
      eoVal > 1.0e-5
        ? isOmegaModel
          ? Math.sqrt(Math.max(0, kVal)) / (Math.pow(cMu4, 0.25) * eoVal)
          : (Math.pow(cMu4, 0.75) * Math.pow(Math.max(0, kVal), 1.5)) / eoVal
        : 0;

    const row = ws3.addRow([
      c,
      Number((turb.nuT[c] || 0).toFixed(5)),
      Number(kVal.toFixed(5)),
      Number(eoVal.toFixed(5)),
      Number((turb.pK[c] || 0).toFixed(5)),
      Number(Math.min(h, lengthScale).toFixed(4)),
    ]);
    for (const colIdx of [2, 3, 4, 5]) row.getCell(colIdx).numFmt = '0.00000';
    row.getCell(6).numFmt = '0.0000';
    row.eachCell((cellObj) => {
      cellObj.border = THIN_BORDER;
    });
  }

  // =========================================================================
  // Sheet 5: 05_Sediment_Morphodynamics
  // =========================================================================
  const ws4 = workbook.addWorksheet(uniqueSheetName(workbook, '05_Sediment_Morphodynamics'), {
    views: [{ showGridLines: true }],
  });
  ws4.columns = [
    { width: 10 },
    { width: 16 },
    { width: 18 },
    { width: 20 },
    { width: 22 },
    { width: 18 },
    { width: 16 },
  ];
  buildTitleBanner(ws4, meta, 7);

  const headerRow4 = ws4.addRow([
    'Cell ID',
    'Shields Theta',
    'Critical Tau (Pa)',
    'Transport Rate qs (m²/s)',
    'Suspended Conc C (kg/m³)',
    'Bed Change Dz_b (m)',
    'Morphology',
  ]);
  headerRow4.eachCell((c) => {
    c.fill = HEADER_FILL;
    c.font = HEADER_FONT;
  });

  for (let c = 0; c < mesh.cells.length; c++) {
    const bedChange = sed.bedElevationChangeM[c] || 0;
    let morphDesc = 'STABLE';
    if (bedChange < -0.005) morphDesc = 'SCOUR';
    else if (bedChange > 0.005) morphDesc = 'DEPOSITION';

    const rowNum = 8 + c;
    const row = ws4.addRow([
      c,
      Number((sed.shields[c] || 0).toFixed(4)),
      Number((sed.criticalShearStressPa[c] || 0).toFixed(2)),
      Number((sed.transportRateM2s[c] || 0).toFixed(6)),
      Number((sed.concentrationKgM3[c] || 0).toFixed(4)),
      Number(bedChange.toFixed(4)),
      { formula: `IF(F${rowNum}<-0.005,"SCOUR",IF(F${rowNum}>0.005,"DEPOSITION","STABLE"))`, result: morphDesc },
    ]);
    row.getCell(2).numFmt = '0.0000';
    row.getCell(3).numFmt = '0.00';
    row.getCell(4).numFmt = '0.000000';
    row.getCell(5).numFmt = '0.0000';
    row.getCell(6).numFmt = '0.0000';
    row.eachCell((cellObj) => {
      cellObj.border = THIN_BORDER;
    });
  }

  // =========================================================================
  // Sheet 6: 06_Hydraulic_Structures (All 15 CAD/Hydraulic Types)
  // =========================================================================
  const ws5 = workbook.addWorksheet(uniqueSheetName(workbook, '06_Hydraulic_Structures'), {
    views: [{ showGridLines: true }],
  });
  ws5.columns = [
    { width: 16 },
    { width: 24 },
    { width: 18 },
    { width: 10 },
    { width: 18 },
    { width: 15 },
    { width: 20 },
    { width: 42 },
  ];
  buildTitleBanner(ws5, meta, 8);

  const headerRow5 = ws5.addRow([
    'Structure ID',
    'Structure Name',
    'Structure Type',
    'Status',
    'CAD Layer',
    'Affected Cells',
    'Key Elevation (m MSL)',
    'Governing Geometry',
  ]);
  headerRow5.eachCell((c) => {
    c.fill = HEADER_FILL;
    c.font = HEADER_FONT;
  });

  if (structures.length === 0) {
    ws5.addRow(['N/A', 'No structures placed in reach', 'NONE', 'N/A', 'Default', 0, 'N/A', '-']);
  } else {
    for (const s of structures) {
      let keyElev: number | null = null;
      let geomDesc = '';

      switch (s.type) {
        case 'levee':
          keyElev = s.crestElevationM;
          geomDesc = `Top width: ${s.topWidthM}m, Side slope: ${s.sideSlopeHtoV}H:1V`;
          break;
        case 'weir':
          keyElev = s.crestElevationM;
          geomDesc = `Length: ${s.crestLengthM}m, Cd: ${s.dischargeCoefficient}, Type: ${s.weirType}`;
          break;
        case 'bridge':
          keyElev = s.deckElevationM;
          geomDesc = `Low chord: ${s.lowChordElevationM}m, Piers: ${s.pierCount} x ${s.pierWidthM}m (K=${s.pierDragCoeff})`;
          break;
        case 'culvert':
          keyElev = s.inletInvertM;
          geomDesc = `Barrels: ${s.barrelCount}, Span: ${s.diameterOrSpanM}m, Rise: ${s.riseM}m, n=${s.manningN}`;
          break;
        case 'gate':
          keyElev = s.crestElevationM;
          geomDesc = `Opening: ${s.openingM}m, Width: ${s.gateWidthM}m, Cd=${s.dischargeCoefficient}`;
          break;
        case 'embankment':
          keyElev = s.crestElevationM;
          geomDesc = `Top width: ${s.topWidthM}m, Slope: ${s.sideSlopeHtoV}H:1V, Cd=${s.overtopDischargeCoeff}`;
          break;
        case 'spurdike':
          keyElev = s.crestElevationM;
          geomDesc = `${s.bank} bank, L=${s.lengthM}m, Angle=${s.deflectionAngleDeg}°, Perm=${s.permeability}, Scour=${s.headScourDepthM ?? 0}m`;
          break;
        case 'bridge-pier':
          keyElev = s.topElevationM ?? s.crestElevationM ?? null;
          geomDesc = `Shape: ${s.shape}, W=${s.widthM}m x L=${s.lengthM}m, Cd=${s.dragCoefficientCd}, Scour=${s.scourDepthM ?? 0}m`;
          break;
        case 'custom-deflector':
          keyElev = s.crestElevationM ?? null;
          geomDesc = `H=${s.heightM}m, Thickness=${s.wallThicknessM}m, Eff=${(s.deflectionEfficiency * 100).toFixed(0)}%, Cd=${s.dragCoeff}`;
          break;
        case 'circle':
          keyElev = s.topElevationM ?? s.crestElevationM ?? null;
          geomDesc = `Center circle R=${s.radiusM}m, Solid=${s.solidMasking ?? true}, Cd=${s.dragCoefficientCd}`;
          break;
        case 'polygon':
        case 'rectangle':
        case 'obstacle':
          keyElev = s.crestElevationM;
          geomDesc = `Closed solid block (${s.coordinates.length} pts), SolidMask=${s.solidMasking ?? s.isClosedSolid}`;
          break;
        case 'line':
        case 'polyline':
          keyElev = s.crestElevationM;
          geomDesc = `Wall thickness: ${s.wallThicknessM}m, Perm=${s.permeability}, Cd=${s.dragCoefficientCd}`;
          break;
      }

      const row = ws5.addRow([
        s.id,
        s.name,
        s.type.toUpperCase(),
        s.enabled ? 'ACTIVE' : 'BYPASSED',
        s.cadProperties?.layerName || 'CIVIL_HYDRAULIC',
        s.cellIndices.length,
        keyElev !== null ? Number(keyElev.toFixed(2)) : 'N/A',
        geomDesc,
      ]);
      if (keyElev !== null) row.getCell(7).numFmt = '0.00';
      row.eachCell((cellObj) => {
        cellObj.border = THIN_BORDER;
      });
    }
    const totStruct = ws5.addRow([
      'TOTAL',
      `${structures.length} Structures`,
      '',
      '',
      '',
      { formula: `SUM(F8:F${lastStructRow})`, result: structures.reduce((a, b) => a + b.cellIndices.length, 0) },
      '',
      '',
    ]);
    totStruct.font = { bold: true };
  }

  // =========================================================================
  // Sheet 7: 07_SWOT_Calibration (Honest Untested / Measured Reporting)
  // =========================================================================
  const ws6 = workbook.addWorksheet(uniqueSheetName(workbook, '07_SWOT_Calibration'), {
    views: [{ showGridLines: true }],
  });
  ws6.columns = [{ width: 34 }, { width: 24 }, { width: 14 }, { width: 40 }];
  buildTitleBanner(ws6, meta, 4);

  const headerRow6 = ws6.addRow([
    'Calibration Parameter',
    'Value',
    'Units',
    'Evaluation Notes',
  ]);
  headerRow6.eachCell((c) => {
    c.fill = HEADER_FILL;
    c.font = HEADER_FONT;
  });

  const calData: [string, any, string, string][] = [
    [
      'NASA SWOT Observed WSE',
      calibrationResult ? Number(calibrationResult.observedWseM.toFixed(3)) : 'N/A',
      'm MSL',
      'Satellite KaRIn radar pass elevation',
    ],
    [
      'Simulated Mean WSE',
      calibrationResult ? Number(calibrationResult.simulatedMeanWseM.toFixed(3)) : Number(summary.maxWseM.toFixed(3)),
      'm MSL',
      calibrationResult ? 'Area-weighted wet cell mean' : 'Simulated domain max WSE (calibration untested)',
    ],
    [
      'Elevation Discrepancy (Sim - Obs)',
      calibrationResult ? Number(calibrationResult.differenceM.toFixed(3)) : 'N/A',
      'm',
      calibrationResult ? 'Systematic datum or friction offset' : 'Run SWOT calibration before auditing offset',
    ],
    [
      'WSE Root-Mean-Square Error (RMSE)',
      calibrationResult ? Number(calibrationResult.wseRmseM.toFixed(3)) : 'N/A',
      'm',
      'Benchmark criteria: <0.15m excellent, <0.40m good',
    ],
    [
      'Nash-Sutcliffe Efficiency (NSE)',
      calibrationResult && calibrationResult.nse !== null ? Number(calibrationResult.nse.toFixed(3)) : 'N/A',
      '-',
      calibrationResult && calibrationResult.nse === null
        ? 'Undefined for single/constant satellite pass variance'
        : '1.0 = perfect fit along reach profile',
    ],
    [
      'Calibrated Manning Roughness n',
      calibrationResult ? Number(calibrationResult.calibratedManningN.toFixed(4)) : Number(reach.defaultManningN.toFixed(4)),
      '-',
      'Channel roughness coefficient',
    ],
    [
      'Agreement Status',
      calibrationResult ? calibrationResult.agreementStatus : 'UNTESTED',
      '-',
      calibrationResult ? calibrationResult.recommendation : 'Run SWOT calibration evaluation against KaRIn observations',
    ],
  ];

  for (const r of calData) {
    const row = ws6.addRow(r);
    if (typeof r[1] === 'number') row.getCell(2).numFmt = '0.000';
    row.eachCell((cellObj) => {
      cellObj.border = THIN_BORDER;
    });
  }

  void SUBHEADER_FILL;
  return await workbook.xlsx.writeBuffer();
}

/**
 * Generate GeoJSON FeatureCollection of 2D Computational Cells
 */
export function exportRiverToGeoJson(
  mesh: RiverGridMesh,
  hydro: HydrodynamicsState,
  turb: TurbulenceState,
  sed: SedimentState
): string {
  const features = mesh.cells.map((cell, idx) => {
    // Quad polygon coordinates: corners in [lng, lat] format for GeoJSON
    const polyCoords = cell.corners.map(([lat, lng]) => [lng, lat]);
    // Close polygon
    polyCoords.push([cell.corners[0][1], cell.corners[0][0]]);

    return {
      type: 'Feature' as const,
      properties: {
        id: cell.id,
        i: cell.i,
        j: cell.j,
        bedElevationM: cell.bedElevation,
        depthM: hydro.depth[idx],
        wseM: hydro.wse[idx],
        uMs: hydro.u[idx],
        vMs: hydro.v[idx],
        velocityMagMs: hydro.velocityMag[idx],
        froude: hydro.froude[idx],
        shearStressPa: hydro.shearStress[idx],
        eddyViscosityNuT: turb.nuT[idx],
        turbulentKineticEnergyK: turb.k[idx],
        suspendedConcentrationKgM3: sed.concentrationKgM3[idx],
        sedimentTransportRateM2s: sed.transportRateM2s[idx],
        bedElevationChangeM: sed.bedElevationChangeM[idx],
        isWet: hydro.isWet[idx] === 1,
      },
      geometry: {
        type: 'Polygon' as const,
        coordinates: [polyCoords],
      },
    };
  });

  const geoJson = {
    type: 'FeatureCollection' as const,
    name: `${mesh.name}_2D_CFD_Results`,
    crs: {
      type: 'name' as const,
      properties: { name: 'urn:ogc:def:crs:OGC:1.3:CRS84' },
    },
    features,
  };

  return JSON.stringify(geoJson, null, 2);
}

/**
 * Generate True North-Up Georeferenced ESRI ASCII Raster Grid (.asc)
 * Resamples the curvilinear FVM quad grid onto an isotropic North-up regular raster grid
 */
export function exportRiverToAsciiGrid(
  mesh: RiverGridMesh,
  field: 'depth' | 'wse' | 'velocity' | 'bed',
  hydro: HydrodynamicsState
): string {
  const nodata = -9999;
  if (mesh.cells.length === 0) {
    return `ncols 1\nnrows 1\nxllcorner 0\nyllcorner 0\ncellsize 0.0001\nNODATA_value ${nodata}\n${nodata}\n`;
  }

  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLng = Infinity;
  let maxLng = -Infinity;

  for (const c of mesh.cells) {
    for (const [lat, lng] of c.corners) {
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
      if (lng < minLng) minLng = lng;
      if (lng > maxLng) maxLng = lng;
    }
  }

  const dLatSpan = Math.max(1e-5, maxLat - minLat);
  const dLngSpan = Math.max(1e-5, maxLng - minLng);
  const targetDim = Math.max(24, Math.min(96, Math.max(mesh.nx, mesh.ny) * 2));
  const cellsize = Math.max(dLatSpan, dLngSpan) / targetDim;
  const ncols = Math.max(2, Math.ceil(dLngSpan / cellsize));
  const nrows = Math.max(2, Math.ceil(dLatSpan / cellsize));

  const pointInQuad = (lat: number, lng: number, corners: [number, number][]): boolean => {
    let inside = false;
    for (let i = 0, j = corners.length - 1; i < corners.length; j = i++) {
      const yi = corners[i][0];
      const xi = corners[i][1];
      const yj = corners[j][0];
      const xj = corners[j][1];
      const intersect = (yi > lat) !== (yj > lat) && lng < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-15) + xi;
      if (intersect) inside = !inside;
    }
    return inside;
  };

  const cellValue = (idx: number): number => {
    if (field === 'depth') return hydro.depth[idx] ?? 0;
    if (field === 'wse') return hydro.wse[idx] ?? mesh.cells[idx].bedElevation;
    if (field === 'velocity') return hydro.velocityMag[idx] ?? 0;
    return mesh.cells[idx].bedElevation;
  };

  let header = `ncols         ${ncols}\n`;
  header += `nrows         ${nrows}\n`;
  header += `xllcorner     ${minLng.toFixed(6)}\n`;
  header += `yllcorner     ${minLat.toFixed(6)}\n`;
  header += `cellsize      ${cellsize.toFixed(8)}\n`;
  header += `NODATA_value  ${nodata}\n`;

  // Row 0 is Northernmost edge (North-up ESRI ASCII standard)
  const rowsOut: string[] = [];
  for (let r = 0; r < nrows; r++) {
    const lat = minLat + (nrows - 1 - r + 0.5) * cellsize;
    const rowVals: string[] = [];
    for (let c = 0; c < ncols; c++) {
      const lng = minLng + (c + 0.5) * cellsize;
      let val = nodata;
      for (let i = 0; i < mesh.cells.length; i++) {
        const cell = mesh.cells[i];
        if (cell.corners.length >= 3 && pointInQuad(lat, lng, cell.corners)) {
          val = cellValue(i);
          break;
        }
      }
      rowVals.push(val === nodata ? `${nodata}` : val.toFixed(3));
    }
    rowsOut.push(rowVals.join(' '));
  }

  return header + rowsOut.join('\n') + '\n';
}

/**
 * Generate CSV Hydraulic Profile & Cell Attributes Export
 */
export function exportRiverToCsv(
  mesh: RiverGridMesh,
  hydro: HydrodynamicsState,
  turb: TurbulenceState,
  sed: SedimentState
): string {
  const header = 'CellID,i,j,Lat,Lng,LocalX_m,LocalY_m,BedElev_m,Depth_m,WSE_m,U_ms,V_ms,VelMag_ms,Froude,ShearPa,NuT_m2s,Conc_kgm3,BedChange_m';
  const rows = [header];
  for (let c = 0; c < mesh.cells.length; c++) {
    const cell = mesh.cells[c];
    rows.push(
      [
        cell.id,
        cell.i,
        cell.j,
        cell.centerLat.toFixed(6),
        cell.centerLng.toFixed(6),
        cell.centerX.toFixed(2),
        cell.centerY.toFixed(2),
        cell.bedElevation.toFixed(3),
        (hydro.depth[c] || 0).toFixed(3),
        (hydro.wse[c] || cell.bedElevation).toFixed(3),
        (hydro.u[c] || 0).toFixed(3),
        (hydro.v[c] || 0).toFixed(3),
        (hydro.velocityMag[c] || 0).toFixed(3),
        (hydro.froude[c] || 0).toFixed(3),
        (hydro.shearStress[c] || 0).toFixed(2),
        (turb.nuT[c] || 0).toFixed(5),
        (sed.concentrationKgM3[c] || 0).toFixed(4),
        (sed.bedElevationChangeM[c] || 0).toFixed(4),
      ].join(',')
    );
  }
  return rows.join('\n') + '\n';
}

/**
 * Trigger download of Blob in browser
 */
export function triggerFileDownload(blob: Blob, filename: string): void {
  if (typeof window === 'undefined') return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    try {
      if (a.parentNode) a.parentNode.removeChild(a);
    } catch {}
    URL.revokeObjectURL(url);
  }, 10000);
}
