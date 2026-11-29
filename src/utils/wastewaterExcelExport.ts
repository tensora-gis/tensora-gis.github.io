/**
 * Comprehensive Wastewater & Sanitary Sewer Calculation Excel Exporter
 *
 * Generates an engineering-grade, multi-worksheet calculation workbook (.xlsx)
 * documenting codal constants (CPHEEO 2013 vs WEF MOP 9 / ASCE), network topology,
 * nodal sanitary flow generation, gravity pipe Manning hydraulics with live Excel
 * formulas, lift stations & pumps, pressurized force mains, 24-hr diurnal EPS
 * routing, pipe sizing optimization, Pomeroy-Parkhurst H2S corrosion assessment,
 * inflow/infiltration analysis, terminal outfalls, and 1D Saint-Venant dynamic
 * wave & two-phase air geyser transient results.
 */

import type ExcelJS from 'exceljs';
import { loadExcelJS } from './excelLoader';
import {
  DPR_COLORS,
  DPR_BORDERS,
  DprDesignStandard,
  buildTitleBanner,
  buildSectionHeader,
  getDefaultDprMetadata,
  uniqueSheetName,
} from './dprExcelBase';
import {
  WastewaterNetwork,
  WastewaterSimulationSummary,
} from '../types/wastewater';

export async function generateWastewaterExcel(
  network: WastewaterNetwork,
  summary: WastewaterSimulationSummary
): Promise<Blob> {
  const ExcelJS = await loadExcelJS();
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Tensora GIS - Wastewater Collection Hydraulics Engine';
  workbook.lastModifiedBy = 'Tensora GIS';
  workbook.created = new Date();
  workbook.modified = new Date();

  const designStd = summary.designStandard ?? network.designStandard ?? 'CPHEEO';
  const isCpheeo = designStd === 'CPHEEO';
  const dprStd: DprDesignStandard = isCpheeo ? 'INDIAN_DPR' : 'INTERNATIONAL';
  const routingMethod = summary.routingMethod ?? network.routingMethod ?? 'STEADY';
  const routingLabel =
    routingMethod === 'DYNAMICWAVE'
      ? '1D Saint-Venant Dynamic Wave (Preissmann Slot)'
      : routingMethod === 'KINEMATIC'
      ? 'Kinematic Wave (Manning Channel Routing)'
      : 'Steady-State Manning + 24h Diurnal EPS';
  const demSourceText =
    summary.demSource || 'User-defined / Network Input Elevations (No live DEM override)';
  const largePipeDdLimit = 0.80;

  const meta = {
    ...getDefaultDprMetadata('wastewater', dprStd),
    projectTitle: isCpheeo
      ? `DETAILED PROJECT REPORT (DPR) — ${network.name.toUpperCase()} SEWERAGE`
      : `SANITARY SEWERAGE COLLECTION REPORT — ${network.name.toUpperCase()}`,
    designCodeStandard: isCpheeo
      ? 'CPHEEO Manual on Sewerage & Sewage Treatment (2013) / IS 1742'
      : 'WEF MOP 9 / ASCE Gravity Sanitary Sewer Design Manual',
    demProvenance: demSourceText,
    timestamp: summary.runTimestamp || new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC',
  };

  const headerFill: ExcelJS.Fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF1E293B' },
  };

  const headerFont: Partial<ExcelJS.Font> = {
    name: 'Segoe UI',
    size: 10,
    bold: true,
    color: { argb: 'FFFFFFFF' },
  };

  const boldFont: Partial<ExcelJS.Font> = {
    name: 'Segoe UI',
    size: 10,
    bold: true,
  };

  const regularFont: Partial<ExcelJS.Font> = {
    name: 'Segoe UI',
    size: 10,
  };

  const thinBorder: Partial<ExcelJS.Borders> = {
    top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
    bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
    left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
    right: { style: 'thin', color: { argb: 'FFE2E8F0' } },
  };

  const styleTableHeader = (sheet: ExcelJS.Worksheet, rowIndex: number) => {
    const row = sheet.getRow(rowIndex);
    row.font = headerFont;
    row.height = 24;
    row.eachCell((cell) => {
      cell.fill = headerFill;
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
      cell.border = DPR_BORDERS.thin;
    });
  };

  // ==========================================
  // SHEET 0: 00_CODAL_CONSTANTS
  // ==========================================
  const codalSheet = workbook.addWorksheet(uniqueSheetName(workbook, '00_Codal_Constants'), {
    views: [{ showGridLines: true }],
  });
  codalSheet.columns = [
    { width: 38 },
    { width: 28 },
    { width: 16 },
    { width: 14 },
    { width: 22 },
    { width: 46 },
  ];
  buildTitleBanner(codalSheet, meta, 6);
  buildSectionHeader(codalSheet, '1. GOVERNING DESIGN STANDARDS & HYDRAULIC CONSTANTS', 6); // Row 7
  codalSheet.addRow(['Parameter', 'Codal Clause / Reference', 'Value', 'Unit', 'Standard Scope', 'Engineering Basis']); // Row 8
  styleTableHeader(codalSheet, 8);

  const codalRows: Array<[string, string, string | number, string, string, string]> = [
    ['Active Design Standard', isCpheeo ? 'CPHEEO (2013)' : 'WEF MOP 9 / ASCE', designStd, 'Code', 'Governing Standard', isCpheeo ? 'Indian CPHEEO Sewerage Manual criteria' : 'WEF/ASCE sanitary collection criteria'], // 9
    ['Gravitational Acceleration (g)', 'SI Physical Constant', 9.81, 'm/s²', 'All Solvers', 'Standard gravity for Froude & pump shaft power'], // 10
    ['Unit Weight of Wastewater (γ)', 'ρ · g (1000 × 9.81)', 9810, 'N/m³', 'Tractive Shear', 'Used in boundary shear stress τ = γ · Rh · S'], // 11
    ['Minimum Self-Cleansing Velocity', 'CPHEEO Cl. 3.4.3 / WEF', 0.60, 'm/s', 'Gravity Conduits', 'Prevents organic/inorganic grit deposition at peak flow'], // 12
    ['Maximum Non-Scour Velocity', 'CPHEEO / ASTM C76', 3.00, 'm/s', 'Gravity Conduits', 'Prevents pipe invert abrasion and crown erosion'], // 13
    ['Minimum Tractive Shear Stress (τ)', 'CEN EN 752 / CPHEEO', 1.50, 'Pa', 'Gravity Conduits', 'Shields-based minimum bed shear for sediment transport'], // 14
    ['Max Fullness d/D (Dia <= 400 mm)', isCpheeo ? 'CPHEEO Cl. 3.4.2' : 'WEF MOP 9', isCpheeo ? 0.67 : 0.80, 'ratio', 'Small Sewers', isCpheeo ? '0.67 max design depth (ventilation headroom)' : '0.80 max design depth ratio'], // 15
    ['Max Fullness d/D (401 - 900 mm)', isCpheeo ? 'CPHEEO Cl. 3.4.2' : 'WEF MOP 9', isCpheeo ? 0.75 : 0.80, 'ratio', 'Medium Sewers', isCpheeo ? '0.75 max design depth' : '0.80 max design depth ratio'], // 16
    ['Max Fullness d/D (Dia > 900 mm)', isCpheeo ? 'CPHEEO Cl. 3.4.2' : 'WEF MOP 9', largePipeDdLimit, 'ratio', 'Trunk Sewers', '0.80 max design depth for trunk collectors'], // 17
    ['Force Main Min Velocity', 'Silt Settling Prevention', 0.80, 'm/s', 'Pressurized Mains', 'Minimum velocity to avoid grit settling in rising mains'], // 18
    ['Force Main Max Velocity', 'Surge & Headloss Control', 2.50, 'm/s', 'Pressurized Mains', 'Upper velocity limit to moderate water hammer surge'], // 19
    ['Hazen-Williams SI Coefficient', 'Standard Metric Form', 10.67, '-', 'Force Mains', 'hf = 10.67 · L · (Q/C)^1.852 · D^-4.87'], // 20
    ['Max Pump Starts per Hour', 'NEMA / CPHEEO Cl. 4.6', 10, 'starts/hr', 'Lift Stations', 'Thermal motor cycling limit (min 6 min cycle time)'], // 21
    ['Flow Conversion (L/s to m³/h)', 'SI Unit Identity', 3.6, 'm³/h per L/s', 'EPS Summary', '3600 s/hr ÷ 1000 L/m³'], // 22
    ['Flow Conversion (L/s to m³/day)', 'SI Unit Identity', 86.4, 'm³/d per L/s', 'Outfall Summary', '86400 s/day ÷ 1000 L/m³'], // 23
  ];

  codalRows.forEach((vals, idx) => {
    const r = codalSheet.addRow(vals);
    r.font = regularFont;
    r.eachCell((c, colNo) => {
      c.border = thinBorder;
      if (colNo === 3) {
        c.font = { ...boldFont, color: { argb: DPR_COLORS.accentBlue } };
        c.alignment = { vertical: 'middle', horizontal: 'right' };
        if (typeof vals[2] === 'number' && !Number.isInteger(vals[2])) {
          c.numFmt = idx >= 6 && idx <= 8 ? '0.00' : '0.00';
        }
      } else {
        c.alignment = { vertical: 'middle', horizontal: 'left' };
      }
    });
  });

  // ==========================================
  // SHEET 1: EXECUTIVE SUMMARY (Populated after detail sheets)
  // ==========================================
  const sumSheet = workbook.addWorksheet(uniqueSheetName(workbook, 'Executive_Summary'), {
    views: [{ showGridLines: true }],
  });
  sumSheet.columns = [
    { width: 34 },
    { width: 18 },
    { width: 16 },
    { width: 34 },
    { width: 18 },
    { width: 18 },
  ];

  // ==========================================
  // SHEET 2: MANHOLE SCHEDULE & SANITARY LOADS
  // ==========================================
  const mhSheet = workbook.addWorksheet(uniqueSheetName(workbook, 'Manhole_Schedule'), {
    views: [{ showGridLines: true }],
  });

  mhSheet.columns = [
    { header: 'Manhole ID', key: 'id', width: 14 }, // A
    { header: 'Label', key: 'label', width: 22 }, // B
    { header: 'Latitude (°N)', key: 'lat', width: 14 }, // C
    { header: 'Longitude (°E)', key: 'lng', width: 14 }, // D
    { header: 'Rim Elev (m MSL)', key: 'rim', width: 16 }, // E
    { header: 'Invert Elev (m MSL)', key: 'inv', width: 16 }, // F
    { header: 'Depth (m)', key: 'depth', width: 12 }, // G
    { header: 'Diameter (mm)', key: 'dia', width: 14 }, // H
    { header: 'Population', key: 'pop', width: 12 }, // I
    { header: 'Base ADWF (L/s)', key: 'adwf', width: 15 }, // J
    { header: 'Peaking Formula', key: 'formula', width: 16 }, // K
    { header: 'Peak Sanitary (L/s)', key: 'peak', width: 17 }, // L
    { header: 'I&I (L/s)', key: 'ii', width: 12 }, // M
    { header: 'Total Inflow (L/s)', key: 'total', width: 16 }, // N
    { header: 'Water Depth (m)', key: 'wDepth', width: 15 }, // O
    { header: 'HGL Elev (m MSL)', key: 'hgl', width: 16 }, // P
    { header: 'Surcharge (m)', key: 'sur', width: 14 }, // Q
    { header: 'Freeboard to Rim (m)', key: 'fb', width: 18 }, // R
    { header: 'Drop Structure', key: 'drop', width: 18 }, // S
    { header: 'Status', key: 'status', width: 18 }, // T
  ];
  styleTableHeader(mhSheet, 1);

  network.manholes.forEach((m, idx) => {
    const r = idx + 2;
    const rimVal = Number(m.rimElevation.toFixed(3));
    const invVal = Number(m.invertElevation.toFixed(3));
    const depthResult = Number((rimVal - invVal).toFixed(3));
    const peakSanVal = Number((m.peakSanitaryFlowLs ?? 0).toFixed(3));
    const iiVal = Number((m.inflowInfiltrationLs ?? 0).toFixed(3));
    const totalVal = Number((m.totalInflowLs ?? 0).toFixed(3));
    const totalMatchesSum = Math.abs(totalVal - (peakSanVal + iiVal)) < 0.05;
    const wDepthVal = Number((m.waterDepthM ?? 0).toFixed(3));
    const hglVal = Number((m.waterElevationM ?? invVal).toFixed(3));
    const hglMatchesInvPlusDepth = Math.abs(hglVal - (invVal + wDepthVal)) < 0.05;
    const surVal = Number((m.surchargeDepthM ?? 0).toFixed(3));
    const freeboardVal = Number((rimVal - hglVal).toFixed(3));

    let statusText = 'Normal Gravity';
    if (m.isFlooding || freeboardVal <= 0) statusText = 'SURFACE FLOODING';
    else if (m.isSurcharged || surVal > 0) statusText = 'Surcharged';

    const row = mhSheet.addRow({
      id: m.id,
      label: m.label,
      lat: Number(m.lat.toFixed(6)),
      lng: Number(m.lng.toFixed(6)),
      rim: rimVal,
      inv: invVal,
      depth: { formula: `E${r}-F${r}`, result: depthResult },
      dia: m.diameterMm,
      pop: m.population,
      adwf: Number((m.averageSanitaryFlowLs ?? 0).toFixed(3)),
      formula: m.peakingFormula.toUpperCase(),
      peak: peakSanVal,
      ii: iiVal,
      total: totalMatchesSum
        ? { formula: `L${r}+M${r}`, result: Number((peakSanVal + iiVal).toFixed(3)) }
        : totalVal,
      wDepth: wDepthVal,
      hgl: hglMatchesInvPlusDepth
        ? { formula: `F${r}+O${r}`, result: Number((invVal + wDepthVal).toFixed(3)) }
        : hglVal,
      sur: surVal,
      fb: { formula: `E${r}-P${r}`, result: freeboardVal },
      drop: m.hasDropConnection ? `Yes (${m.dropHeightM ?? 0}m drop)` : 'Direct Invert',
      status: {
        formula: `IF(R${r}<=0,"SURFACE FLOODING",IF(Q${r}>0,"Surcharged","Normal Gravity"))`,
        result: statusText,
      },
    });
    row.font = regularFont;
    row.eachCell((cell) => (cell.border = thinBorder));

    if (statusText === 'SURFACE FLOODING') {
      row.getCell('status').font = { ...boldFont, color: { argb: 'FFDC2626' } };
    } else if (statusText === 'Surcharged') {
      row.getCell('status').font = { ...boldFont, color: { argb: 'FFD97706' } };
    }
  });
  const lastMhRow = Math.max(2, network.manholes.length + 1);

  // ==========================================
  // SHEET 3: GRAVITY CONDUIT HYDRAULICS
  // ==========================================
  const pipeSheet = workbook.addWorksheet(uniqueSheetName(workbook, 'Gravity_Conduit_Hydraulics'), {
    views: [{ showGridLines: true }],
  });

  pipeSheet.columns = [
    { header: 'Conduit ID', key: 'id', width: 14 }, // A
    { header: 'Label', key: 'label', width: 22 }, // B
    { header: 'From Node', key: 'from', width: 14 }, // C
    { header: 'To Node', key: 'to', width: 14 }, // D
    { header: 'Diameter (mm)', key: 'dia', width: 14 }, // E
    { header: 'Material', key: 'mat', width: 12 }, // F
    { header: 'Manning n', key: 'n', width: 11 }, // G
    { header: 'Length (m)', key: 'len', width: 12 }, // H
    { header: 'Up Invert (m)', key: 'upInv', width: 14 }, // I
    { header: 'Dn Invert (m)', key: 'dnInv', width: 14 }, // J
    { header: 'Slope (%)', key: 'slopePct', width: 12 }, // K
    { header: 'Design Q (L/s)', key: 'flow', width: 14 }, // L
    { header: 'Full Q (L/s)', key: 'qFull', width: 14 }, // M
    { header: 'Velocity (m/s)', key: 'vel', width: 14 }, // N
    { header: 'Full V (m/s)', key: 'vFull', width: 14 }, // O
    { header: 'Depth d (m)', key: 'depth', width: 12 }, // P
    { header: 'Fullness d/D', key: 'ratio', width: 14 }, // Q
    { header: 'Max Allowed d/D', key: 'maxRatio', width: 15 }, // R
    { header: 'Hyd Radius (m)', key: 'rh', width: 14 }, // S
    { header: 'Froude No.', key: 'fr', width: 12 }, // T
    { header: 'Regime', key: 'regime', width: 14 }, // U
    { header: 'Tractive Shear (Pa)', key: 'tau', width: 17 }, // V
    { header: 'Tractive Check', key: 'tauCheck', width: 18 }, // W
    { header: 'Cleansing Check', key: 'clean', width: 18 }, // X
    { header: 'Scour Check', key: 'scour', width: 18 }, // Y
    { header: 'Capacity Compliance', key: 'capStatus', width: 18 }, // Z
  ];
  styleTableHeader(pipeSheet, 1);

  network.conduits.forEach((c, idx) => {
    const r = idx + 2;
    const lenVal = Number(c.lengthM.toFixed(2));
    const upInvVal = Number(c.upstreamInvertM.toFixed(3));
    const dnInvVal = Number(c.downstreamInvertM.toFixed(3));
    const slopeDec = lenVal > 0 ? (upInvVal - dnInvVal) / lenVal : c.slopeMPerM;
    const slopePctVal = Number((slopeDec * 100).toFixed(4));
    const diaM = c.diameterMm / 1000;
    const areaFull = diaM > 0 ? (Math.PI * diaM * diaM) / 4 : 0;
    const qFullCalc =
      c.manningN > 0 && slopeDec > 0 && diaM > 0
        ? 1000 * (1 / c.manningN) * areaFull * Math.pow(diaM / 4, 2 / 3) * Math.sqrt(slopeDec)
        : 0;
    const vFullCalc = areaFull > 0 ? (qFullCalc / 1000) / areaFull : 0;

    const velVal = Number((c.actualVelocityMs ?? 0).toFixed(3));
    const depthVal = Number((c.flowDepthM ?? 0).toFixed(4));
    const ratioCalc = diaM > 0 ? Number((depthVal / diaM).toFixed(4)) : 0;
    const maxDdAllowed = isCpheeo
      ? c.diameterMm <= 400
        ? 0.67
        : c.diameterMm <= 900
        ? 0.75
        : 0.80
      : 0.80;

    const rhVal = Number((c.hydraulicRadiusM ?? 0).toFixed(4));
    const fr = Number((c.froudeNumber ?? 0).toFixed(3));
    const regime = fr > 1.05 ? 'Supercritical' : fr < 0.95 ? 'Subcritical' : 'Critical Flow';
    const tauCalc =
      depthVal > 0 && slopeDec > 0 ? Number((9810 * rhVal * slopeDec).toFixed(2)) : 0;
    const tauText = tauCalc >= 1.5 ? 'PASS (tau >= 1.5 Pa)' : 'FAIL (< 1.5 Pa)';
    const cleanText = velVal >= 0.6 ? 'PASS (V >= 0.6 m/s)' : 'FAIL (< 0.6 m/s)';
    const scourText = velVal <= 3.0 ? 'PASS (V <= 3.0 m/s)' : 'FAIL (> 3.0 m/s)';
    const capText =
      ratioCalc > maxDdAllowed
        ? 'FAIL (Exceeded)'
        : ratioCalc > maxDdAllowed * 0.9
        ? 'MARGINAL'
        : 'PASS';

    const row = pipeSheet.addRow({
      id: c.id,
      label: c.label,
      from: c.startNodeId,
      to: c.endNodeId,
      dia: c.diameterMm,
      mat: c.material,
      n: c.manningN,
      len: lenVal,
      upInv: upInvVal,
      dnInv: dnInvVal,
      slopePct: {
        formula: `IF(H${r}>0,((I${r}-J${r})/H${r})*100,0)`,
        result: slopePctVal,
      },
      flow: Number((c.designFlowLs ?? 0).toFixed(3)),
      qFull: {
        formula: `IF(AND(G${r}>0,K${r}>0,E${r}>0),1000*(1/G${r})*(PI()*POWER(E${r}/1000,2)/4)*POWER(E${r}/4000,2/3)*SQRT(K${r}/100),0)`,
        result: Number(qFullCalc.toFixed(3)),
      },
      vel: velVal,
      vFull: {
        formula: `IF(E${r}>0,(M${r}/1000)/(PI()*POWER(E${r}/1000,2)/4),0)`,
        result: Number(vFullCalc.toFixed(3)),
      },
      depth: depthVal,
      ratio: {
        formula: `IF(E${r}>0,P${r}/(E${r}/1000),0)`,
        result: ratioCalc,
      },
      maxRatio: {
        formula: `IF(E${r}<=400,'00_Codal_Constants'!$C$15,IF(E${r}<=900,'00_Codal_Constants'!$C$16,'00_Codal_Constants'!$C$17))`,
        result: maxDdAllowed,
      },
      rh: rhVal,
      fr,
      regime: {
        formula: `IF(T${r}>1.05,"Supercritical",IF(T${r}<0.95,"Subcritical","Critical Flow"))`,
        result: regime,
      },
      tau: {
        formula: `IF(AND(P${r}>0,K${r}>0),'00_Codal_Constants'!$C$11*S${r}*(K${r}/100),0)`,
        result: tauCalc,
      },
      tauCheck: {
        formula: `IF(V${r}>='00_Codal_Constants'!$C$14,"PASS (tau >= 1.5 Pa)","FAIL (< 1.5 Pa)")`,
        result: tauText,
      },
      clean: {
        formula: `IF(N${r}>='00_Codal_Constants'!$C$12,"PASS (V >= 0.6 m/s)","FAIL (< 0.6 m/s)")`,
        result: cleanText,
      },
      scour: {
        formula: `IF(N${r}<='00_Codal_Constants'!$C$13,"PASS (V <= 3.0 m/s)","FAIL (> 3.0 m/s)")`,
        result: scourText,
      },
      capStatus: {
        formula: `IF(Q${r}>R${r},"FAIL (Exceeded)",IF(Q${r}>R${r}*0.9,"MARGINAL","PASS"))`,
        result: capText,
      },
    });
    row.font = regularFont;
    row.eachCell((cell) => (cell.border = thinBorder));

    if (velVal < 0.6) {
      row.getCell('clean').font = { ...boldFont, color: { argb: 'FFD97706' } };
    }
    if (velVal > 3.0) {
      row.getCell('scour').font = { ...boldFont, color: { argb: 'FFDC2626' } };
    }
    if (ratioCalc > maxDdAllowed) {
      row.getCell('ratio').font = { ...boldFont, color: { argb: 'FFDC2626' } };
      row.getCell('capStatus').font = { ...boldFont, color: { argb: 'FFDC2626' } };
    }
  });
  const lastPipeRow = Math.max(2, network.conduits.length + 1);

  // ==========================================
  // SHEET 4: LIFT STATIONS & PUMP UNITS
  // (Separated tables so no strings mix into numeric columns)
  // ==========================================
  const pumpSheet = workbook.addWorksheet(uniqueSheetName(workbook, 'Lift_Stations_And_Pumps'), {
    views: [{ showGridLines: true }],
  });

  pumpSheet.columns = [
    { width: 16 }, // A
    { width: 24 }, // B
    { width: 16 }, // C
    { width: 16 }, // D
    { width: 15 }, // E
    { width: 16 }, // F
    { width: 16 }, // G
    { width: 16 }, // H
    { width: 16 }, // I
    { width: 18 }, // J
    { width: 22 }, // K
  ];

  buildSectionHeader(pumpSheet, '1. LIFT STATION WET WELLS / SUMPS', 11); // Row 1
  pumpSheet.addRow([
    'Wet Well ID',
    'Label',
    'Rim Elev (m MSL)',
    'Floor Elev (m MSL)',
    'Diameter (m)',
    'Storage Vol (m³)',
    'Design Inflow (L/s)',
    'Cycle Time (min)',
    'Starts / Hour',
    'Max Starts (/hr)',
    'Cycling Compliance',
  ]); // Row 2
  styleTableHeader(pumpSheet, 2);

  network.wetWells.forEach((w, idx) => {
    const r = idx + 3;
    const cycle = (summary.liftStationCycleResults || []).find((c) => c.wetWellId === w.id);
    const cycleMin = cycle?.cycleTimeMinutes ?? 0;
    const startsHr = cycleMin > 0 ? Number((60 / cycleMin).toFixed(2)) : (cycle?.startsPerHour ?? 0);
    const statusTxt = startsHr > 10 ? 'FAIL (Excessive Cycling)' : 'PASS';
    const row = pumpSheet.addRow([
      w.id,
      w.label,
      Number(w.rimElevation.toFixed(3)),
      Number(w.floorElevation.toFixed(3)),
      w.diameterM,
      Number(w.storageVolumeM3.toFixed(2)),
      Number((w.inflowLs ?? 0).toFixed(2)),
      Number(cycleMin.toFixed(2)),
      { formula: `IF(H${r}>0,60/H${r},0)`, result: startsHr },
      { formula: `'00_Codal_Constants'!$C$21`, result: 10 },
      { formula: `IF(I${r}>J${r},"FAIL (Excessive Cycling)","PASS")`, result: statusTxt },
    ]);
    row.font = regularFont;
    row.eachCell((cell) => (cell.border = thinBorder));
  });

  pumpSheet.addRow([]);
  const pumpSecHeader = buildSectionHeader(pumpSheet, '2. SEWAGE LIFT PUMPS & HYDRAULIC POWER', 11);
  const pumpHeaderRowNum = pumpSecHeader.number + 1;
  pumpSheet.addRow([
    'Pump ID',
    'Label',
    'From Wet Well',
    'To Node',
    'Duty Status',
    'Rated Q (L/s)',
    'Rated TDH (m)',
    'Operating Q (L/s)',
    'Operating TDH (m)',
    'Efficiency (%)',
    'Input Power (kW)',
  ]);
  styleTableHeader(pumpSheet, pumpHeaderRowNum);

  const pumpStartRow = pumpHeaderRowNum + 1;
  network.pumps.forEach((p, idx) => {
    const r = pumpStartRow + idx;
    const opQ = p.status === 'ON' ? Number((p.operatingFlowLs ?? p.ratedDischargeLs).toFixed(3)) : 0;
    const opH = p.status === 'ON' ? Number((p.operatingHeadM ?? p.dynamicHeadM).toFixed(3)) : 0;
    const eff = p.efficiencyPercent > 0 ? p.efficiencyPercent : 75;
    const calcKw =
      p.status === 'ON' && eff > 0
        ? Number((((9.81 * (opQ / 1000) * opH) / (eff / 100))).toFixed(3))
        : 0;
    const row = pumpSheet.addRow([
      p.id,
      p.label,
      p.startNodeId,
      p.endNodeId,
      p.status,
      p.ratedDischargeLs,
      p.dynamicHeadM,
      opQ,
      opH,
      eff,
      {
        formula: `IF(AND(E${r}="ON",J${r}>0),('00_Codal_Constants'!$C$10*(H${r}/1000)*I${r})/(J${r}/100),0)`,
        result: calcKw,
      },
    ]);
    row.font = regularFont;
    row.eachCell((cell) => (cell.border = thinBorder));
  });
  const pumpEndRow = network.pumps.length > 0 ? pumpStartRow + network.pumps.length - 1 : pumpStartRow;

  // ==========================================
  // SHEET 5: FORCE MAIN HYDRAULICS
  // ==========================================
  const fmSheet = workbook.addWorksheet(uniqueSheetName(workbook, 'Force_Main_Hydraulics'), {
    views: [{ showGridLines: true }],
  });

  fmSheet.columns = [
    { header: 'Force Main ID', key: 'id', width: 16 }, // A
    { header: 'Label', key: 'label', width: 24 }, // B
    { header: 'From Station', key: 'from', width: 15 }, // C
    { header: 'To Node', key: 'to', width: 15 }, // D
    { header: 'Diameter (mm)', key: 'dia', width: 14 }, // E
    { header: 'Material', key: 'mat', width: 12 }, // F
    { header: 'Length (m)', key: 'len', width: 12 }, // G
    { header: 'Hazen-Williams C', key: 'c', width: 16 }, // H
    { header: 'Operating Q (L/s)', key: 'qLs', width: 16 }, // I
    { header: 'Flow Velocity (m/s)', key: 'vel', width: 16 }, // J
    { header: 'Friction Loss (m)', key: 'hf', width: 16 }, // K
    { header: 'Unit Loss (m/km)', key: 'unitLoss', width: 16 }, // L
    { header: 'Velocity Rating', key: 'rating', width: 22 }, // M
  ];
  styleTableHeader(fmSheet, 1);

  network.forceMains.forEach((fm, idx) => {
    const r = idx + 2;
    const diaM = fm.diameterMm / 1000;
    const areaM2 = diaM > 0 ? (Math.PI * diaM * diaM) / 4 : 0;
    const velVal = Number((fm.velocityMs ?? 0).toFixed(3));
    const qLs = Number((velVal * areaM2 * 1000).toFixed(3));
    const velFromQ = areaM2 > 0 ? Number(((qLs / 1000) / areaM2).toFixed(3)) : 0;
    const hfCalc =
      diaM > 0 && fm.cFactor > 0 && qLs > 0
        ? Number(
            (
              10.67 *
              fm.lengthM *
              Math.pow(qLs / 1000 / fm.cFactor, 1.852) *
              Math.pow(diaM, -4.87)
            ).toFixed(3)
          )
        : 0;
    const unitLoss = fm.lengthM > 0 ? Number(((hfCalc / fm.lengthM) * 1000).toFixed(2)) : 0;
    const rating =
      velFromQ < 0.8
        ? 'Low (Risk of settling)'
        : velFromQ > 2.5
        ? 'High (Surge risk)'
        : 'Optimal (0.8 - 2.5 m/s)';

    const row = fmSheet.addRow({
      id: fm.id,
      label: fm.label,
      from: fm.startNodeId,
      to: fm.endNodeId,
      dia: fm.diameterMm,
      mat: fm.material,
      len: Number(fm.lengthM.toFixed(2)),
      c: fm.cFactor,
      qLs,
      vel: {
        formula: `IF(E${r}>0,(I${r}/1000)/(PI()*POWER(E${r}/1000,2)/4),0)`,
        result: velFromQ,
      },
      hf: {
        formula: `IF(AND(E${r}>0,H${r}>0,I${r}>0),'00_Codal_Constants'!$C$20*G${r}*POWER((I${r}/1000)/H${r},1.852)*POWER(E${r}/1000,-4.87),0)`,
        result: hfCalc,
      },
      unitLoss: {
        formula: `IF(G${r}>0,(K${r}/G${r})*1000,0)`,
        result: unitLoss,
      },
      rating: {
        formula: `IF(J${r}<'00_Codal_Constants'!$C$18,"Low (Risk of settling)",IF(J${r}>'00_Codal_Constants'!$C$19,"High (Surge risk)","Optimal (0.8 - 2.5 m/s)"))`,
        result: rating,
      },
    });
    row.font = regularFont;
    row.eachCell((cell) => (cell.border = thinBorder));
  });
  const lastFmRow = Math.max(2, network.forceMains.length + 1);

  // ==========================================
  // SHEET 6: EPS 24-HR DYNAMIC ROUTING
  // ==========================================
  const epsSheet = workbook.addWorksheet(uniqueSheetName(workbook, 'EPS_24Hr_Dynamic_Routing'), {
    views: [{ showGridLines: true }],
  });

  epsSheet.columns = [
    { header: 'Hour', key: 'hour', width: 10 }, // A
    { header: 'Time Label', key: 'time', width: 14 }, // B
    { header: 'Diurnal Multiplier', key: 'mult', width: 18 }, // C
    { header: 'Total Flow (L/s)', key: 'flow', width: 16 }, // D
    { header: 'Hourly Volume (m³/h)', key: 'vol', width: 20 }, // E
    { header: 'Critical Conduit', key: 'conduit', width: 16 }, // F
    { header: 'Max Fullness (d/D)', key: 'cap', width: 18 }, // G
    { header: 'Wet Well Level (m MSL)', key: 'level', width: 22 }, // H
    { header: 'Lift Pump Duty', key: 'pump', width: 16 }, // I
    { header: 'Hydraulic Regime', key: 'regime', width: 18 }, // J
  ];
  styleTableHeader(epsSheet, 1);

  (summary.hourlySimulationPoints || []).forEach((pt, idx) => {
    const r = idx + 2;
    const flowVal = Number(pt.totalFlowLs.toFixed(3));
    const volM3h = Number((flowVal * 3.6).toFixed(2));
    const regime =
      pt.maxCapacityUtilization > 0.80
        ? 'Heavy Loading'
        : pt.maxCapacityUtilization < 0.35
        ? 'Low Flow'
        : 'Normal Gravity';

    const row = epsSheet.addRow({
      hour: pt.hour,
      time: pt.timeLabel,
      mult: Number(pt.diurnalMultiplier.toFixed(3)),
      flow: flowVal,
      vol: {
        formula: `D${r}*'00_Codal_Constants'!$C$22`,
        result: volM3h,
      },
      conduit: pt.criticalConduitId,
      cap: Number(pt.maxCapacityUtilization.toFixed(4)),
      level: Number(pt.wetWellWaterLevelM.toFixed(3)),
      pump: pt.pumpOperatingState,
      regime: {
        formula: `IF(G${r}>'00_Codal_Constants'!$C$17,"Heavy Loading",IF(G${r}<0.35,"Low Flow","Normal Gravity"))`,
        result: regime,
      },
    });
    row.font = regularFont;
    row.eachCell((cell) => (cell.border = thinBorder));
  });

  // ==========================================
  // SHEET 7: AUTOMATED PIPE SIZING & OPTIMIZATION
  // ==========================================
  const optSheet = workbook.addWorksheet(uniqueSheetName(workbook, 'Automated_Pipe_Sizing_Design'), {
    views: [{ showGridLines: true }],
  });

  optSheet.columns = [
    { header: 'Conduit ID', key: 'id', width: 14 }, // A
    { header: 'Current Diam (mm)', key: 'currDia', width: 18 }, // B
    { header: 'Optimized Diam (mm)', key: 'recDia', width: 20 }, // C
    { header: 'Diam Delta (mm)', key: 'delta', width: 16 }, // D
    { header: 'Current Slope (%)', key: 'currSlope', width: 16 }, // E
    { header: 'Optimized Slope (%)', key: 'recSlope', width: 18 }, // F
    { header: 'Soil Cover (m)', key: 'cover', width: 14 }, // G
    { header: 'Design Status', key: 'status', width: 26 }, // H
    { header: 'Engineering Recommendation & Civil Action', key: 'note', width: 50 }, // I
  ];
  styleTableHeader(optSheet, 1);

  (summary.constraintDesignResults || []).forEach((opt, idx) => {
    const r = idx + 2;
    const row = optSheet.addRow({
      id: opt.conduitId,
      currDia: opt.currentDiameterMm,
      recDia: opt.recommendedDiameterMm,
      delta: { formula: `C${r}-B${r}`, result: opt.recommendedDiameterMm - opt.currentDiameterMm },
      currSlope: opt.currentSlopePercent,
      recSlope: opt.recommendedSlopePercent,
      cover: opt.coverDepthM,
      status: opt.designStatus,
      note: opt.designNote,
    });
    row.font = regularFont;
    row.eachCell((cell) => (cell.border = thinBorder));

    if (opt.designStatus !== 'Optimal') {
      row.getCell('status').font = { ...boldFont, color: { argb: 'FFD97706' } };
    }
  });

  // ==========================================
  // SHEET 8: H2S CORROSION & ODOR ASSESSMENT
  // ==========================================
  const h2sSheet = workbook.addWorksheet(uniqueSheetName(workbook, 'H2S_Corrosion_and_Odor_Risk'), {
    views: [{ showGridLines: true }],
  });

  h2sSheet.columns = [
    { header: 'Conduit ID', key: 'id', width: 14 },
    { header: 'BOD5 (mg/L)', key: 'bod', width: 14 },
    { header: 'Temp (°C)', key: 'temp', width: 12 },
    { header: 'Pomeroy Z-Index', key: 'z', width: 16 },
    { header: 'Sulfide Rate (mg/L·hr)', key: 'rate', width: 20 },
    { header: 'Odor Potential', key: 'odor', width: 16 },
    { header: 'Crown Loss (mm/yr)', key: 'loss', width: 18 },
    { header: 'Corrosion Potential', key: 'pot', width: 20 },
  ];
  styleTableHeader(h2sSheet, 1);

  (summary.h2sCorrosionResults || []).forEach((h) => {
    const row = h2sSheet.addRow({
      id: h.conduitId,
      bod: h.bod5MgL,
      temp: h.temperatureC,
      z: h.zFactor,
      rate: h.sulfideBuildupRateMgLHr,
      odor: h.odorRisk,
      loss: h.crownLossMmPerYear,
      pot: h.corrosionPotential,
    });
    row.font = regularFont;
    row.eachCell((cell) => (cell.border = thinBorder));

    if (h.corrosionPotential === 'Severe') {
      row.getCell('pot').font = { ...boldFont, color: { argb: 'FFDC2626' } };
    } else if (h.corrosionPotential === 'Moderate') {
      row.getCell('pot').font = { ...boldFont, color: { argb: 'FFD97706' } };
    }
  });

  // ==========================================
  // SHEET 9: INFLOW & INFILTRATION ANALYSIS
  // ==========================================
  const iiSheet = workbook.addWorksheet(uniqueSheetName(workbook, 'Inflow_Infiltration_Analysis'), {
    views: [{ showGridLines: true }],
  });

  iiSheet.columns = [
    { header: 'Manhole ID', key: 'id', width: 14 }, // A
    { header: 'Base ADWF (L/s)', key: 'adwf', width: 16 }, // B
    { header: 'Groundwater GWI (L/s)', key: 'gwi', width: 20 }, // C
    { header: 'Storm RDII (L/s)', key: 'rdii', width: 16 }, // D
    { header: 'Total Wet Weather (L/s)', key: 'total', width: 22 }, // E
    { header: 'Dilution Ratio', key: 'dil', width: 16 }, // F
    { header: 'Infiltration Priority', key: 'priority', width: 22 }, // G
  ];
  styleTableHeader(iiSheet, 1);

  (summary.inflowInfiltrationResults || []).forEach((ii, idx) => {
    const r = idx + 2;
    const adwf = Number(ii.dryWeatherFlowLs.toFixed(3));
    const gwi = Number(ii.gwiFlowLs.toFixed(3));
    const rdii = Number(ii.rdiiFlowLs.toFixed(3));
    const totalWet = Number(ii.totalWetWeatherPeakLs.toFixed(3));
    const matchesSum = Math.abs(totalWet - (adwf + gwi + rdii)) < 0.05;
    const dilCalc = adwf > 0 ? Number((totalWet / adwf).toFixed(2)) : Number(ii.dilutionRatio.toFixed(2));
    const priority = dilCalc > 4.0 ? 'High Infiltration Risk' : dilCalc > 2.5 ? 'Moderate' : 'Low / Sealed';

    const row = iiSheet.addRow({
      id: ii.manholeId,
      adwf,
      gwi,
      rdii,
      total: matchesSum
        ? { formula: `B${r}+C${r}+D${r}`, result: Number((adwf + gwi + rdii).toFixed(3)) }
        : totalWet,
      dil:
        adwf > 0
          ? { formula: `IF(B${r}>0,E${r}/B${r},0)`, result: dilCalc }
          : dilCalc,
      priority: {
        formula: `IF(F${r}>4,"High Infiltration Risk",IF(F${r}>2.5,"Moderate","Low / Sealed"))`,
        result: priority,
      },
    });
    row.font = regularFont;
    row.eachCell((cell) => (cell.border = thinBorder));
  });

  // ==========================================
  // SHEET 10: OUTFALL EFFLUENT DISCHARGES
  // ==========================================
  const outSheet = workbook.addWorksheet(uniqueSheetName(workbook, 'Outfall_and_Discharge_Summary'), {
    views: [{ showGridLines: true }],
  });

  outSheet.columns = [
    { header: 'Outfall ID', key: 'id', width: 16 }, // A
    { header: 'Label', key: 'label', width: 26 }, // B
    { header: 'Latitude (°N)', key: 'lat', width: 15 }, // C
    { header: 'Longitude (°E)', key: 'lng', width: 15 }, // D
    { header: 'Invert Elev (m MSL)', key: 'inv', width: 18 }, // E
    { header: 'Receiving Water (m MSL)', key: 'water', width: 22 }, // F
    { header: 'Total Effluent Flow (L/s)', key: 'qLs', width: 22 }, // G
    { header: 'Discharge Volume (m³/day)', key: 'm3d', width: 24 }, // H
    { header: 'Free Outfall Margin (m)', key: 'margin', width: 22 }, // I
    { header: 'Boundary Regime', key: 'regime', width: 20 }, // J
  ];
  styleTableHeader(outSheet, 1);

  network.outfalls.forEach((o, idx) => {
    const r = idx + 2;
    const invVal = Number(o.invertElevation.toFixed(3));
    const waterVal = Number(o.receivingWaterElevation.toFixed(3));
    const flowLs = Number((o.totalDischargeLs ?? 0).toFixed(3));
    const m3Day = Number((flowLs * 86.4).toFixed(1));
    const marginVal = Number((invVal - waterVal).toFixed(3));
    const regimeText = marginVal >= 0 ? 'Free Outfall' : 'Submerged Tailwater';

    const row = outSheet.addRow({
      id: o.id,
      label: o.label,
      lat: Number(o.lat.toFixed(6)),
      lng: Number(o.lng.toFixed(6)),
      inv: invVal,
      water: waterVal,
      qLs: flowLs,
      m3d: {
        formula: `G${r}*'00_Codal_Constants'!$C$23`,
        result: m3Day,
      },
      margin: {
        formula: `E${r}-F${r}`,
        result: marginVal,
      },
      regime: {
        formula: `IF(I${r}>=0,"Free Outfall","Submerged Tailwater")`,
        result: regimeText,
      },
    });
    row.font = regularFont;
    row.eachCell((cell) => (cell.border = thinBorder));
  });
  const lastOutRow = Math.max(2, network.outfalls.length + 1);

  // ==========================================
  // SHEET 11: 1D SAINT-VENANT DYNAMIC WAVE & GEYSER RESULTS
  // ==========================================
  const dwSheet = workbook.addWorksheet(uniqueSheetName(workbook, 'Dynamic_Wave_Geyser_Results'), {
    views: [{ showGridLines: true }],
  });
  dwSheet.columns = [
    { width: 24 }, // A
    { width: 16 }, // B
    { width: 16 }, // C
    { width: 16 }, // D
    { width: 16 }, // E
    { width: 16 }, // F
    { width: 16 }, // G
    { width: 18 }, // H
    { width: 18 }, // I
    { width: 18 }, // J
  ];

  const dw = summary.dynamicWaveSimulationResult;
  buildSectionHeader(dwSheet, '1. 1D SAINT-VENANT DYNAMIC WAVE SOLVER TELEMETRY', 10); // Row 1
  const dwHeaderRow = dwSheet.addRow([
    'Routing Engine',
    'Solver Status',
    'Newton Iterations',
    'Continuity Error (%)',
    'Duration (s)',
    'Time Step dt (s)',
    'Geyser Risk Nodes',
    'Surcharged Conduits',
    'Max Conduit d/D',
    'Flooded Nodes',
  ]);
  styleTableHeader(dwSheet, dwHeaderRow.number);

  let dwMaxFloodedCount = 0;
  let dwMaxRatio = 0;
  if (dw) {
    dw.manholeResults.forEach((mr) => {
      if (mr.isFlooded) dwMaxFloodedCount++;
    });
    dw.conduitResults.forEach((cr) => {
      if (cr.maxCapacityRatio > dwMaxRatio) dwMaxRatio = cr.maxCapacityRatio;
    });
  }

  const dwTelemetryRow = dwSheet.addRow([
    routingMethod,
    dw ? (dw.converged ? 'Converged' : 'Did Not Converge') : 'Not Executed (Use DYNAMICWAVE)',
    dw ? dw.iterationsCount : 0,
    dw ? Number(dw.continuityErrorPercent.toFixed(4)) : null,
    dw ? dw.durationSec : 0,
    dw ? dw.dtSec : 0,
    dw ? dw.criticalGeyserManholes.length : 0,
    dw ? dw.surchargedConduitIds.length : 0,
    dw ? Number(dwMaxRatio.toFixed(4)) : null,
    dwMaxFloodedCount,
  ]);
  dwTelemetryRow.font = boldFont;
  dwTelemetryRow.eachCell((cell) => (cell.border = thinBorder));
  const dwContinuityCellRef = `Dynamic_Wave_Geyser_Results!D${dwTelemetryRow.number}`;

  dwSheet.addRow([]);
  const dwCondSec = buildSectionHeader(dwSheet, '2. CONDUIT DYNAMIC WAVE ENVELOPE (PREISSMANN VIRTUAL SLOT)', 10);
  dwSheet.addRow([
    'Conduit ID',
    'Max Depth (m)',
    'Max d/D',
    'Peak Flow (L/s)',
    'Min Flow (L/s)',
    'Peak Velocity (m/s)',
    'Surcharged',
    'Flow Reversal',
    'Final Up HGL (m)',
    'Final Dn HGL (m)',
  ]);
  styleTableHeader(dwSheet, dwCondSec.number + 1);

  if (dw && dw.conduitResults.size > 0) {
    dw.conduitResults.forEach((cr) => {
      const r = dwSheet.addRow([
        cr.conduitId,
        Number(cr.maxDepthM.toFixed(4)),
        Number(cr.maxCapacityRatio.toFixed(4)),
        Number(cr.peakFlowLs.toFixed(3)),
        Number(cr.minFlowLs.toFixed(3)),
        Number(cr.peakVelocityMs.toFixed(3)),
        cr.isSurcharged ? 'YES' : 'NO',
        cr.hadFlowReversal ? 'YES' : 'NO',
        Number(cr.finalHglUpstreamM.toFixed(3)),
        Number(cr.finalHglDownstreamM.toFixed(3)),
      ]);
      r.font = regularFont;
      r.eachCell((cell) => (cell.border = thinBorder));
    });
  } else {
    const emptyR = dwSheet.addRow(['No Dynamic Wave conduit results recorded for this run.']);
    emptyR.font = { ...regularFont, italic: true };
  }

  dwSheet.addRow([]);
  const dwMhSec = buildSectionHeader(dwSheet, '3. MANHOLE SURCHARGE, FLOODING & TWO-PHASE GEYSER RISK', 9);
  dwSheet.addRow([
    'Manhole ID',
    'Peak HGL (m MSL)',
    'Max Depth (m)',
    'Surcharged',
    'Surface Flooded',
    'Flooded Vol (m³)',
    'Peak Air Press (kPa)',
    'Air Entrainment (L/s)',
    'Geyser Risk Rating',
  ]);
  styleTableHeader(dwSheet, dwMhSec.number + 1);

  if (dw && dw.manholeResults.size > 0) {
    dw.manholeResults.forEach((mr) => {
      const r = dwSheet.addRow([
        mr.manholeId,
        Number(mr.peakHglM.toFixed(3)),
        Number(mr.maxDepthM.toFixed(3)),
        mr.isSurcharged ? 'YES' : 'NO',
        mr.isFlooded ? 'YES' : 'NO',
        Number(mr.floodedVolumeM3.toFixed(3)),
        Number(mr.peakAirPressureKPa.toFixed(2)),
        Number(mr.maxDropshaftAirEntrainmentLs.toFixed(2)),
        mr.geyserRisk,
      ]);
      r.font = regularFont;
      r.eachCell((cell) => (cell.border = thinBorder));
    });
  } else {
    const emptyR = dwSheet.addRow(['No Dynamic Wave manhole results recorded for this run.']);
    emptyR.font = { ...regularFont, italic: true };
  }

  dwSheet.addRow([]);
  const dwTsSec = buildSectionHeader(dwSheet, '4. DYNAMIC WAVE TIME SERIES (REAL TRANSIENT SOLVER OUTPUT)', 7);
  dwSheet.addRow([
    'Time (s)',
    'Total Inflow (L/s)',
    'Total Outflow (L/s)',
    'Net Storage Rate (L/s)',
    'Flooded Nodes',
    'Surcharged Conduits',
    'Max Fullness (d/D)',
  ]);
  styleTableHeader(dwSheet, dwTsSec.number + 1);

  if (dw && dw.timeSeries.length > 0) {
    dw.timeSeries.forEach((pt) => {
      const inflow = Number(pt.totalInflowLs.toFixed(3));
      const outflow = Number(pt.totalOutflowLs.toFixed(3));
      const row = dwSheet.addRow([
        pt.timeSec,
        inflow,
        outflow,
        null, // formula below using row.number
        pt.floodedManholesCount,
        pt.surchargedPipesCount,
        Number(pt.maxCapacityRatio.toFixed(4)),
      ]);
      row.getCell(4).value = {
        formula: `B${row.number}-C${row.number}`,
        result: Number((inflow - outflow).toFixed(3)),
      };
      row.font = regularFont;
      row.eachCell((cell) => (cell.border = thinBorder));
    });
  }

  // ==========================================
  // POPULATE SHEET 1: EXECUTIVE SUMMARY WITH LIVE FORMULAS
  // ==========================================
  buildTitleBanner(sumSheet, meta, 6); // Rows 1..5, row 6 spacer
  buildSectionHeader(sumSheet, 'SYSTEM FLOW CONTINUITY & NETWORK INVENTORY', 6); // Row 7

  const popSum = network.manholes.reduce((s, m) => s + m.population, 0);
  const adwfSum = Number(network.manholes.reduce((s, m) => s + (m.averageSanitaryFlowLs ?? 0), 0).toFixed(3));
  const peakSanSum = Number(network.manholes.reduce((s, m) => s + (m.peakSanitaryFlowLs ?? 0), 0).toFixed(3));
  const iiSum = Number(network.manholes.reduce((s, m) => s + (m.inflowInfiltrationLs ?? 0), 0).toFixed(3));
  const outfallSum = Number(network.outfalls.reduce((s, o) => s + (o.totalDischargeLs ?? 0), 0).toFixed(3));
  const gravLenSum = Number(network.conduits.reduce((s, c) => s + c.lengthM, 0).toFixed(2));
  const fmLenSum = Number(network.forceMains.reduce((s, fm) => s + fm.lengthM, 0).toFixed(2));
  const maxRatio = network.conduits.reduce((m, c) => {
    const r = c.diameterMm > 0 ? (c.flowDepthM ?? 0) / (c.diameterMm / 1000) : 0;
    return Math.max(m, r);
  }, 0);
  const minVel = network.conduits.length > 0
    ? Math.min(...network.conduits.map((c) => c.actualVelocityMs ?? 0))
    : 0;
  const maxVel = network.conduits.length > 0
    ? Math.max(...network.conduits.map((c) => c.actualVelocityMs ?? 0))
    : 0;
  const totalPowerKw = Number(
    network.pumps
      .reduce((s, p) => {
        if (p.status !== 'ON' || p.efficiencyPercent <= 0) return s;
        const q = p.operatingFlowLs ?? p.ratedDischargeLs;
        const h = p.operatingHeadM ?? p.dynamicHeadM;
        return s + (9.81 * (q / 1000) * h) / (p.efficiencyPercent / 100);
      }, 0)
      .toFixed(3)
  );

  const hasMh = network.manholes.length > 0;
  const hasPipes = network.conduits.length > 0;
  const hasOut = network.outfalls.length > 0;
  const hasPumps = network.pumps.length > 0;
  const hasFm = network.forceMains.length > 0;

  const peakRowIdx = 10;
  const iiRowIdx = 11;
  const outfallRowIdx = 12;

  const execRows1: Array<[string, ExcelJS.CellValue, string, string, ExcelJS.CellValue, string]> = [
    [
      'Total Contributing Population',
      hasMh ? { formula: `SUM(Manhole_Schedule!I2:I${lastMhRow})`, result: popSum } : 0,
      'Capita',
      'Total Manhole Chambers',
      network.manholes.length,
      'Nos',
    ],
    [
      'Total Base ADWF',
      hasMh ? { formula: `SUM(Manhole_Schedule!J2:J${lastMhRow})`, result: adwfSum } : 0,
      'L/s',
      'Gravity Sewer Conduits',
      network.conduits.length,
      'Nos',
    ],
    [
      'Total Peak Sanitary Inflow',
      hasMh ? { formula: `SUM(Manhole_Schedule!L2:L${lastMhRow})`, result: peakSanSum } : 0,
      'L/s',
      'Terminal Outfall Structures',
      network.outfalls.length,
      'Nos',
    ],
    [
      'Total Inflow & Infiltration (I&I)',
      hasMh ? { formula: `SUM(Manhole_Schedule!M2:M${lastMhRow})`, result: iiSum } : 0,
      'L/s',
      'Lift Stations & Wet Wells',
      network.wetWells.length,
      'Nos',
    ],
    [
      'Total Effluent Outfall Discharge',
      hasOut ? { formula: `SUM(Outfall_and_Discharge_Summary!G2:G${lastOutRow})`, result: outfallSum } : 0,
      'L/s',
      'Sewage Pumps Installed',
      network.pumps.length,
      'Nos',
    ],
    [
      'Mass Flow Imbalance (Inflow - Outfall)',
      { formula: `B${peakRowIdx}+B${iiRowIdx}-B${outfallRowIdx}`, result: Number((peakSanSum + iiSum - outfallSum).toFixed(3)) },
      'L/s',
      'Pressurized Force Mains',
      network.forceMains.length,
      'Nos',
    ],
    [
      'Total Gravity Sewer Length',
      hasPipes ? { formula: `SUM(Gravity_Conduit_Hydraulics!H2:H${lastPipeRow})`, result: gravLenSum } : 0,
      'm',
      'Force Main Piping Length',
      hasFm ? { formula: `SUM(Force_Main_Hydraulics!G2:G${lastFmRow})`, result: fmLenSum } : 0,
      'm',
    ],
    [
      'Dynamic Wave Continuity Error',
      dw ? { formula: dwContinuityCellRef, result: Number(dw.continuityErrorPercent.toFixed(4)) } : null,
      '%',
      'Active Hydraulic Engine',
      routingLabel,
      routingMethod,
    ],
    [
      'Elevation Provenance',
      demSourceText,
      '-',
      'Design Standard',
      designStd,
      isCpheeo ? 'CPHEEO (2013)' : 'WEF MOP 9',
    ],
  ];

  // Add rows and bind exact imbalance formula using actual row numbers
  const addedExec1 = execRows1.map((vals) => {
    const r = sumSheet.addRow(vals);
    r.font = regularFont;
    r.eachCell((cell, col) => {
      cell.border = thinBorder;
      if (col === 2 || col === 5) {
        cell.font = boldFont;
        cell.alignment = { vertical: 'middle', horizontal: typeof vals[col - 1] === 'string' ? 'left' : 'right' };
      }
    });
    return r;
  });
  addedExec1[5].getCell(2).value = {
    formula: `B${addedExec1[2].number}+B${addedExec1[3].number}-B${addedExec1[4].number}`,
    result: Number((peakSanSum + iiSum - outfallSum).toFixed(3)),
  };

  sumSheet.addRow([]); // Row 17
  buildSectionHeader(sumSheet, 'HYDRAULIC PERFORMANCE, COMPLIANCE & PUMPING TELEMETRY', 6); // Row 18

  const execRows2: Array<[string, ExcelJS.CellValue, string, string, ExcelJS.CellValue, string]> = [
    [
      'Maximum Fullness Ratio (d/D)',
      hasPipes ? { formula: `MAX(Gravity_Conduit_Hydraulics!Q2:Q${lastPipeRow})`, result: Number(maxRatio.toFixed(4)) } : 0,
      'ratio',
      'Critical Conduit Location',
      summary.criticalConduitId || 'N/A',
      'ID',
    ],
    [
      'Minimum Conduit Velocity',
      hasPipes ? { formula: `MIN(Gravity_Conduit_Hydraulics!N2:N${lastPipeRow})`, result: Number(minVel.toFixed(3)) } : 0,
      'm/s',
      'Self-Cleansing Check (V >= 0.6)',
      summary.subCleansingConduitIds.length === 0 ? 'Compliant' : `${summary.subCleansingConduitIds.length} sub-cleansing`,
      'Status',
    ],
    [
      'Maximum Conduit Velocity',
      hasPipes ? { formula: `MAX(Gravity_Conduit_Hydraulics!N2:N${lastPipeRow})`, result: Number(maxVel.toFixed(3)) } : 0,
      'm/s',
      'Scour Check (V <= 3.0)',
      summary.scourWarningConduitIds.length === 0 ? 'Compliant' : `${summary.scourWarningConduitIds.length} scouring risks`,
      'Status',
    ],
    [
      'Surcharged Gravity Conduits',
      summary.surchargedConduitIds.length,
      'Nos',
      'Reverse / Flat Slope Warnings',
      summary.reverseSlopeConduitIds.length,
      'Nos',
    ],
    [
      'Surface Flooding Manholes',
      summary.floodedManholeIds.length,
      'Nos',
      'Geyser Risk Manholes (DW)',
      dw ? dw.criticalGeyserManholes.length : 0,
      'Nos',
    ],
    [
      'Total Lift Pumping Power',
      hasPumps ? { formula: `SUM(Lift_Stations_And_Pumps!K${pumpStartRow}:K${pumpEndRow})`, result: totalPowerKw } : 0,
      'kW',
      'Daily Pumping Energy',
      Number((summary.dailyEnergyKwh ?? 0).toFixed(2)),
      'kWh/day',
    ],
    [
      'Estimated Annual Power Cost',
      Number((summary.annualEnergyCostUsd ?? 0).toFixed(2)),
      'USD/yr',
      'Severe H2S Corrosion Conduits',
      (summary.h2sCorrosionResults || []).filter((h) => h.corrosionPotential === 'Severe').length,
      'Nos',
    ],
    [
      'Sizing Upgrades Recommended',
      (summary.constraintDesignResults || []).filter((s) => s.designStatus !== 'Optimal').length,
      'Nos',
      'Run Timestamp',
      summary.runTimestamp,
      'UTC',
    ],
  ];

  execRows2.forEach((vals) => {
    const r = sumSheet.addRow(vals);
    r.font = regularFont;
    r.eachCell((cell, col) => {
      cell.border = thinBorder;
      if (col === 2 || col === 5) {
        cell.font = boldFont;
        cell.alignment = { vertical: 'middle', horizontal: typeof vals[col - 1] === 'string' ? 'left' : 'right' };
      }
    });
  });

  const buffer = await workbook.xlsx.writeBuffer();
  return new Blob([buffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
}

export async function downloadWastewaterExcel(
  network: WastewaterNetwork,
  summary: WastewaterSimulationSummary
): Promise<void> {
  const blob = await generateWastewaterExcel(network, summary);
  const cleanName = network.name.replace(/[^a-zA-Z0-9_-]/g, '_');
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const filename = `Wastewater_Hydraulic_Calculation_${cleanName}_${timestamp}.xlsx`;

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
