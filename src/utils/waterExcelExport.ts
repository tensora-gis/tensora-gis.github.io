/**
 * Comprehensive Water Distribution Hydraulic Calculation Excel Exporter
 *
 * Generates an engineering-grade, multi-worksheet calculation workbook (.xlsx)
 * documenting network topology, nodal mass balance, pipe friction hydraulics,
 * pumping energy, and terrain elevation compliance.
 */

import type ExcelJS from 'exceljs';
import { loadExcelJS } from './excelLoader';
import {
  WaterDistributionNetwork,
  SimulationSummary,
} from '../types/waterDistribution';

export async function buildWaterExcelWorkbook(
  network: WaterDistributionNetwork,
  summary: SimulationSummary
) {
  const ExcelJS = await loadExcelJS();
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Tensora GIS - Water Distribution Hydraulic Engine';
  workbook.lastModifiedBy = 'Tensora GIS';
  workbook.created = new Date();
  workbook.modified = new Date();

  const headerFill: ExcelJS.Fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF1E293B' }, // Slate 800
  };

  const headerFont: Partial<ExcelJS.Font> = {
    name: 'Segoe UI',
    size: 10,
    bold: true,
    color: { argb: 'FFFFFFFF' },
  };

  const regularFont: Partial<ExcelJS.Font> = {
    name: 'Segoe UI',
    size: 10,
  };

  const boldFont: Partial<ExcelJS.Font> = {
    name: 'Segoe UI',
    size: 10,
    bold: true,
  };

  const thinBorder: Partial<ExcelJS.Borders> = {
    top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
    bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
    left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
    right: { style: 'thin', color: { argb: 'FFE2E8F0' } },
  };

  // ==========================================
  // SHEET 1: EXECUTIVE CALCULATION SUMMARY
  // ==========================================
  const sumSheet = workbook.addWorksheet('Executive_Summary', {
    views: [{ showGridLines: true }],
  });
  sumSheet.columns = [
    { width: 34 },
    { width: 28 },
    { width: 18 },
    { width: 36 },
  ];

  // Title Block
  sumSheet.mergeCells('A1:D1');
  const titleCell = sumSheet.getCell('A1');
  titleCell.value = 'HYDRAULIC NETWORK CALCULATION REPORT';
  titleCell.font = { name: 'Segoe UI', size: 14, bold: true, color: { argb: 'FF0F172A' } };
  titleCell.alignment = { vertical: 'middle' };
  sumSheet.getRow(1).height = 28;

  const formulaMode = network.headlossFormula || 'H-W';
  const formulaLabel =
    formulaMode === 'D-W'
      ? 'Darcy-Weisbach Formulation (Swamee-Jain f)'
      : formulaMode === 'C-M'
      ? 'Chezy-Manning Formulation (n = 2.0)'
      : 'Hazen-Williams Formulation (n = 1.852)';

  sumSheet.mergeCells('A2:D2');
  const subCell = sumSheet.getCell('A2');
  subCell.value = `Project Network: ${network.name} | ${formulaLabel} | Metric (SI) Units`;
  subCell.font = { name: 'Segoe UI', size: 10, italic: true, color: { argb: 'FF64748B' } };

  sumSheet.addRow([]);

  // Section 1: Computation Parameters
  sumSheet.addRow(['COMPUTATION PARAMETERS', '', 'MASS BALANCE', '']);
  sumSheet.getRow(4).font = boldFont;
  sumSheet.getCell('A4').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
  sumSheet.getCell('B4').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
  sumSheet.getCell('C4').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
  sumSheet.getCell('D4').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };

  sumSheet.addRow(['Hydraulic Engine:', 'EPANET 2.2 / GGA Solver', 'Total System Demand:', `${summary.totalDemandLs} L/s (${(summary.totalDemandLs * 3.6).toFixed(1)} m³/h)`]);
  sumSheet.addRow(['Friction Loss Formulation:', formulaLabel, 'Total Supply Inflow:', `${summary.totalSupplyLs} L/s (${(summary.totalSupplyLs * 3.6).toFixed(1)} m³/h)`]);
  sumSheet.addRow(['Algorithm Convergence:', summary.converged ? 'Converged' : 'Exceeded Max Iterations', 'Mass Imbalance:', `${summary.flowImbalanceLs} L/s`]);
  sumSheet.addRow(['Convergence Iterations:', summary.iterations, 'Relative Flow Residual:', `${summary.relativeFlowError} L/s`]);
  sumSheet.addRow(['Elevation Datum Source:', 'Copernicus GLO-30 / SRTM / Survey Elevation', 'Calculation Timestamp:', summary.runTimestamp]);

  sumSheet.addRow([]);

  // Section 2: Extreme Values & Critical Thresholds
  sumSheet.addRow(['SYSTEM HYDRAULIC EXTREMES', '', 'NETWORK COMPONENT INVENTORY', '']);
  sumSheet.getRow(11).font = boldFont;
  sumSheet.getCell('A11').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
  sumSheet.getCell('B11').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
  sumSheet.getCell('C11').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
  sumSheet.getCell('D11').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };

  sumSheet.addRow(['Minimum Service Pressure:', `${summary.minPressureM} m H2O (${(summary.minPressureM * 1.42233).toFixed(1)} psi)`, 'Total Junction Nodes:', network.junctions.length]);
  sumSheet.addRow(['Minimum Pressure Location:', `Node ${summary.minPressureNodeId || 'N/A'}`, 'Total Pipe Links:', network.pipes.length]);
  sumSheet.addRow(['Maximum Service Pressure:', `${summary.maxPressureM} m H2O (${(summary.maxPressureM * 1.42233).toFixed(1)} psi)`, 'Storage Tanks:', network.tanks.length]);
  sumSheet.addRow(['Maximum Pressure Location:', `Node ${summary.maxPressureNodeId || 'N/A'}`, 'Intake Reservoirs:', network.reservoirs.length]);
  sumSheet.addRow(['Maximum Pipe Velocity:', `${summary.maxVelocityMs} m/s`, 'Booster Pump Stations:', network.pumps.length]);
  sumSheet.addRow(['Maximum Velocity Location:', `Pipe ${summary.maxVelocityPipeId || 'N/A'}`, 'Pressure / Control Valves:', (network.valves || []).length]);
  sumSheet.addRow(['Total Pump Power:', `${summary.totalPumpPowerKw} kW`, 'Daily Energy Consumption:', `${summary.dailyEnergyKwh ?? 0} kWh/day`]);

  sumSheet.addRow([]);

  // Section 3: Engineering Compliance & Warning Log
  sumSheet.addRow(['ENGINEERING COMPLIANCE REGISTER', '', '', '']);
  sumSheet.getRow(19).font = boldFont;
  sumSheet.getCell('A19').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
  sumSheet.getCell('B19').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
  sumSheet.getCell('C19').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
  sumSheet.getCell('D19').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };

  const negCount = summary.negativePressureNodes.length;
  sumSheet.addRow([
    'Negative Pressure Nodes (< 0 m):',
    negCount === 0 ? 'Compliant (None)' : `${negCount} node(s) with vacuum condition`,
    'Status:',
    negCount === 0 ? 'PASS' : 'WARNING',
  ]);

  const lowCount = summary.lowPressureNodes.length;
  sumSheet.addRow([
    'Low Pressure Nodes (< 15 m):',
    lowCount === 0 ? 'Compliant (None)' : `${lowCount} node(s) below standard residual pressure`,
    'Status:',
    lowCount === 0 ? 'PASS' : 'ADVISORY',
  ]);

  const highVelCount = summary.highVelocityPipes.length;
  sumSheet.addRow([
    'Scouring Velocities (> 2.0 m/s):',
    highVelCount === 0 ? 'Compliant (None)' : `${highVelCount} pipe(s) exceed velocity threshold`,
    'Status:',
    highVelCount === 0 ? 'PASS' : 'ADVISORY',
  ]);

  // Format all cells in summary sheet
  sumSheet.eachRow((row, rowNumber) => {
    if (rowNumber > 3) {
      row.eachCell((cell) => {
        if (!cell.font) cell.font = regularFont;
        cell.border = thinBorder;
      });
    }
  });

  // ==========================================
  // SHEET 2: JUNCTION ANALYSIS
  // ==========================================
  const juncSheet = workbook.addWorksheet('Junction_Calculations', {
    views: [{ showGridLines: true }],
  });

  juncSheet.columns = [
    { header: 'Node ID', key: 'id', width: 14 },
    { header: 'Description / Tag', key: 'label', width: 26 },
    { header: 'Latitude (°N)', key: 'lat', width: 16 },
    { header: 'Longitude (°E)', key: 'lng', width: 16 },
    { header: 'Ground Elevation (m MSL)', key: 'elevation', width: 22 },
    { header: 'Base Demand (L/s)', key: 'demandLs', width: 18 },
    { header: 'Demand (m³/h)', key: 'demandM3h', width: 16 },
    { header: 'Hydraulic Head (m MSL)', key: 'head', width: 22 },
    { header: 'Pressure Head (m H2O)', key: 'pressureM', width: 22 },
    { header: 'Pressure (bar)', key: 'pressureBar', width: 16 },
    { header: 'Pressure (psi)', key: 'pressurePsi', width: 16 },
    { header: 'Status Flag', key: 'status', width: 20 },
  ];

  const juncHeaderRow = juncSheet.getRow(1);
  juncHeaderRow.height = 24;
  juncHeaderRow.eachCell((cell) => {
    cell.fill = headerFill;
    cell.font = headerFont;
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
  });

  network.junctions.forEach((j, idx) => {
    const rowIdx = idx + 2;
    const head = j.head ?? j.elevation;
    const pM = j.pressure ?? 0;
    const pBar = pM * 0.0980665;
    const pPsi = pM * 1.42233;

    let statusText = 'NORMAL';
    if (pM < 0) statusText = 'NEGATIVE PRESSURE';
    else if (pM < 15) statusText = 'LOW PRESSURE';
    else if (pM > 75) statusText = 'HIGH PRESSURE';

    const row = juncSheet.addRow({
      id: j.id,
      label: j.label || j.id,
      lat: Math.round(j.lat * 1e6) / 1e6,
      lng: Math.round(j.lng * 1e6) / 1e6,
      elevation: j.elevation,
      demandLs: j.baseDemand,
      demandM3h: { formula: `ROUND(F${rowIdx}*3.6,2)`, result: Math.round(j.baseDemand * 3.6 * 100) / 100 },
      head: Math.round(head * 100) / 100,
      pressureM: { formula: `ROUND(H${rowIdx}-E${rowIdx},2)`, result: Math.round(pM * 100) / 100 },
      pressureBar: { formula: `ROUND(I${rowIdx}*0.0980665,2)`, result: Math.round(pBar * 100) / 100 },
      pressurePsi: { formula: `ROUND(I${rowIdx}*1.42233,1)`, result: Math.round(pPsi * 10) / 10 },
      status: statusText,
    });

    row.eachCell((cell, colNum) => {
      cell.font = regularFont;
      cell.border = thinBorder;
      if (colNum >= 3 && colNum <= 11) {
        cell.alignment = { horizontal: 'right' };
      }
      if (colNum === 12) {
        cell.alignment = { horizontal: 'center' };
        if (statusText === 'NEGATIVE PRESSURE') {
          cell.font = { ...regularFont, color: { argb: 'FFDC2626' }, bold: true };
        } else if (statusText === 'LOW PRESSURE') {
          cell.font = { ...regularFont, color: { argb: 'FFD97706' }, bold: true };
        } else if (statusText === 'HIGH PRESSURE') {
          cell.font = { ...regularFont, color: { argb: 'FF9333EA' }, bold: true };
        }
      }
    });
  });

  // ==========================================
  // SHEET 3: PIPE HYDRAULIC CALCULATIONS
  // ==========================================
  const pipeSheet = workbook.addWorksheet('Pipe_Calculations', {
    views: [{ showGridLines: true }],
  });

  pipeSheet.columns = [
    { header: 'Pipe ID', key: 'id', width: 14 },
    { header: 'Description / Tag', key: 'label', width: 26 },
    { header: 'Start Node', key: 'start', width: 14 },
    { header: 'End Node', key: 'end', width: 14 },
    { header: 'Length (m)', key: 'length', width: 14 },
    { header: 'Diameter (mm)', key: 'diameter', width: 16 },
    { header: 'Roughness (C / mm / n)', key: 'roughness', width: 20 },
    { header: 'Status', key: 'status', width: 12 },
    { header: 'Flow Rate (L/s)', key: 'flowLs', width: 16 },
    { header: 'Flow Rate (m³/h)', key: 'flowM3h', width: 16 },
    { header: 'Velocity (m/s)', key: 'velocity', width: 16 },
    { header: 'Headloss (m/km)', key: 'unitLoss', width: 16 },
    { header: 'Total Loss (m)', key: 'totalLoss', width: 16 },
    { header: 'Velocity Regime', key: 'regime', width: 24 },
  ];

  const pipeHeaderRow = pipeSheet.getRow(1);
  pipeHeaderRow.height = 24;
  pipeHeaderRow.eachCell((cell) => {
    cell.fill = headerFill;
    cell.font = headerFont;
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
  });

  network.pipes.forEach((p, idx) => {
    const rowIdx = idx + 2;
    const flow = p.flow ?? 0;
    const v = p.velocity ?? 0;
    const unitLoss = p.unitHeadloss ?? 0;
    const totalLoss = p.totalHeadloss ?? 0;

    let regime = 'OPTIMAL (0.6 - 1.5 m/s)';
    if (p.status === 'CLOSED') regime = 'CLOSED (ISOLATED)';
    else if (v < 0.6) regime = 'LOW (< 0.6 m/s)';
    else if (v > 2.0) regime = 'HIGH VELOCITY (> 2.0 m/s)';

    const row = pipeSheet.addRow({
      id: p.id,
      label: p.label || p.id,
      start: p.startNodeId,
      end: p.endNodeId,
      length: p.length,
      diameter: p.diameter,
      roughness: p.roughness,
      status: p.status,
      flowLs: flow,
      flowM3h: { formula: `ROUND(I${rowIdx}*3.6,2)`, result: Math.round(flow * 3.6 * 100) / 100 },
      velocity: v,
      unitLoss: unitLoss,
      totalLoss: totalLoss,
      regime,
    });

    row.eachCell((cell, colNum) => {
      cell.font = regularFont;
      cell.border = thinBorder;
      if (colNum >= 5 && colNum <= 13) {
        cell.alignment = { horizontal: 'right' };
      }
      if (colNum === 14) {
        cell.alignment = { horizontal: 'center' };
      }
    });
  });

  // ==========================================
  // SHEET 4: PUMPS & ENERGY
  // ==========================================
  const pumpSheet = workbook.addWorksheet('Pumps_and_Energy', {
    views: [{ showGridLines: true }],
  });

  pumpSheet.columns = [
    { header: 'Pump ID', key: 'id', width: 14 },
    { header: 'Description', key: 'label', width: 26 },
    { header: 'Suction Node', key: 'start', width: 16 },
    { header: 'Discharge Node', key: 'end', width: 16 },
    { header: 'Operating Status', key: 'status', width: 20 },
    { header: 'Design Flow (L/s)', key: 'desFlow', width: 18 },
    { header: 'Design Head (m)', key: 'desHead', width: 18 },
    { header: 'Operating Flow (L/s)', key: 'opFlow', width: 20 },
    { header: 'Operating Head (m)', key: 'opHead', width: 20 },
    { header: 'Motor Power (kW)', key: 'powerKw', width: 18 },
    { header: 'Daily Energy (kWh/24h)', key: 'dailyKwh', width: 22 },
    { header: 'Est. Power Cost ($/day)', key: 'costDay', width: 22 },
  ];

  const pumpHeaderRow = pumpSheet.getRow(1);
  pumpHeaderRow.height = 24;
  pumpHeaderRow.eachCell((cell) => {
    cell.fill = headerFill;
    cell.font = headerFont;
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
  });

  network.pumps.forEach((pmp, idx) => {
    const rowIdx = idx + 2;
    const isRunning = pmp.status === 'OPEN';
    const kw = isRunning ? (pmp.operatingPowerKw ?? pmp.powerKw ?? 0) : 0;
    const dailyKwh = Math.round(kw * 24 * 10) / 10;
    const cost = Math.round(dailyKwh * 0.12 * 100) / 100; // $0.12/kWh industrial tariff
    const row = pumpSheet.addRow({
      id: pmp.id,
      label: pmp.label || pmp.id,
      start: pmp.startNodeId,
      end: pmp.endNodeId,
      status: isRunning ? 'RUNNING (ONLINE)' : 'STOPPED (OFFLINE)',
      desFlow: pmp.designFlow,
      desHead: pmp.designHead,
      opFlow: isRunning ? (pmp.operatingFlow ?? '—') : 0,
      opHead: isRunning ? (pmp.operatingHead ?? '—') : 0,
      powerKw: Math.round(kw * 100) / 100,
      dailyKwh: { formula: `ROUND(J${rowIdx}*24,1)`, result: dailyKwh },
      costDay: { formula: `ROUND(K${rowIdx}*0.12,2)`, result: cost },
    });
    row.getCell('costDay').numFmt = '$#,##0.00';
    row.eachCell((cell) => {
      cell.font = regularFont;
      cell.border = thinBorder;
    });
  });

  // ==========================================
  // SHEET 5: CONTROL VALVES
  // ==========================================
  const valveSheet = workbook.addWorksheet('Control_Valves', {
    views: [{ showGridLines: true }],
  });

  valveSheet.columns = [
    { header: 'Valve ID', key: 'id', width: 14 },
    { header: 'Valve Type', key: 'type', width: 24 },
    { header: 'Description', key: 'label', width: 26 },
    { header: 'Inlet Node', key: 'start', width: 16 },
    { header: 'Outlet Node', key: 'end', width: 16 },
    { header: 'Nominal Dia (mm)', key: 'diameter', width: 18 },
    { header: 'Regulatory Setting', key: 'setting', width: 20 },
    { header: 'Operational Status', key: 'status', width: 18 },
    { header: 'Through Flow (L/s)', key: 'flow', width: 20 },
    { header: 'Headloss (m)', key: 'headloss', width: 18 },
  ];

  const valveHeaderRow = valveSheet.getRow(1);
  valveHeaderRow.height = 24;
  valveHeaderRow.eachCell((cell) => {
    cell.fill = headerFill;
    cell.font = headerFont;
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
  });

  (network.valves || []).forEach((v) => {
    const settingUnit = v.valveType === 'FCV' ? 'L/s' : v.valveType === 'TCV' ? 'K' : v.valveType === 'GPV' ? 'curve' : 'm';
    const typeDesc =
      v.valveType === 'PRV'
        ? 'Pressure Reducing'
        : v.valveType === 'PSV'
        ? 'Pressure Sustaining'
        : v.valveType === 'PBV'
        ? 'Pressure Breaker'
        : v.valveType === 'FCV'
        ? 'Flow Control'
        : v.valveType === 'TCV'
        ? 'Throttle Control'
        : 'General Purpose';
    const row = valveSheet.addRow({
      id: v.id,
      type: `${v.valveType} (${typeDesc})`,
      label: v.label || v.id,
      start: v.startNodeId,
      end: v.endNodeId,
      diameter: v.diameter || 150,
      setting: `${v.setting} ${settingUnit}`,
      status: v.status,
      flow: v.flow ?? '—',
      headloss: v.headloss ?? '—',
    });
    row.eachCell((cell) => {
      cell.font = regularFont;
      cell.border = thinBorder;
    });
  });

  // ==========================================
  // SHEET 6: STORAGE TANKS & RESERVOIRS
  // ==========================================
  const srcSheet = workbook.addWorksheet('Sources_and_Storage', {
    views: [{ showGridLines: true }],
  });

  srcSheet.columns = [
    { header: 'Element ID', key: 'id', width: 14 },
    { header: 'Source Type', key: 'type', width: 22 },
    { header: 'Description', key: 'label', width: 26 },
    { header: 'Latitude (°N)', key: 'lat', width: 16 },
    { header: 'Longitude (°E)', key: 'lng', width: 16 },
    { header: 'Ground Elevation (m MSL)', key: 'elevation', width: 24 },
    { header: 'Water Surface Head (m MSL)', key: 'head', width: 26 },
    { header: 'Water Depth (m)', key: 'depth', width: 16 },
    { header: 'Net Discharge Flow (L/s)', key: 'flow', width: 24 },
  ];

  const srcHeaderRow = srcSheet.getRow(1);
  srcHeaderRow.height = 24;
  srcHeaderRow.eachCell((cell) => {
    cell.fill = headerFill;
    cell.font = headerFont;
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
  });

  network.reservoirs.forEach((r) => {
    const row = srcSheet.addRow({
      id: r.id,
      type: 'INTAKE RESERVOIR',
      label: r.label || r.id,
      lat: Math.round(r.lat * 1e6) / 1e6,
      lng: Math.round(r.lng * 1e6) / 1e6,
      elevation: r.elevation,
      head: r.totalHead,
      depth: Math.round((r.totalHead - r.elevation) * 10) / 10,
      flow: r.netFlow ?? '—',
    });
    row.eachCell((cell) => {
      cell.font = regularFont;
      cell.border = thinBorder;
    });
  });

  network.tanks.forEach((t) => {
    const row = srcSheet.addRow({
      id: t.id,
      type: 'ELEVATED STORAGE TANK',
      label: t.label || t.id,
      lat: Math.round(t.lat * 1e6) / 1e6,
      lng: Math.round(t.lng * 1e6) / 1e6,
      elevation: t.elevation,
      head: Math.round((t.elevation + t.initialLevel) * 100) / 100,
      depth: t.initialLevel,
      flow: t.netFlow ?? '—',
    });
    row.eachCell((cell) => {
      cell.font = regularFont;
      cell.border = thinBorder;
    });
  });

  // ==========================================
  // SHEET 7: 24-HOUR EXTENDED PERIOD SIMULATION (EPS)
  // ==========================================
  const epsSheet = workbook.addWorksheet('EPS_24Hr_Extended_Simulation', {
    views: [{ showGridLines: true }],
  });

  epsSheet.columns = [
    { header: 'Simulation Hour', key: 'hour', width: 16 },
    { header: 'Time Label', key: 'time', width: 14 },
    { header: 'Demand Pattern Multiplier', key: 'mult', width: 24 },
    { header: 'Hourly System Demand (L/s)', key: 'demandLs', width: 26 },
    { header: 'Hourly System Demand (m³/h)', key: 'demandM3h', width: 26 },
    { header: 'Min Pressure (m H2O)', key: 'minP', width: 20 },
    { header: 'Max Pressure (m H2O)', key: 'maxP', width: 20 },
  ];

  const epsHeaderRow = epsSheet.getRow(1);
  epsHeaderRow.height = 24;
  epsHeaderRow.eachCell((cell) => {
    cell.fill = headerFill;
    cell.font = headerFont;
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
  });

  (summary.hourlyEpsPoints || []).forEach((pt, idx) => {
    const rowIdx = idx + 2;
    const row = epsSheet.addRow({
      hour: pt.hour,
      time: pt.timeLabel,
      mult: Math.round(pt.demandMultiplier * 100) / 100,
      demandLs: Math.round(pt.totalDemandLs * 10) / 10,
      demandM3h: { formula: `ROUND(D${rowIdx}*3.6,1)`, result: Math.round(pt.totalDemandLs * 3.6 * 10) / 10 },
      minP: Math.round(pt.minPressureM * 100) / 100,
      maxP: Math.round(pt.maxPressureM * 100) / 100,
    });
    row.eachCell((cell) => {
      cell.font = regularFont;
      cell.border = thinBorder;
    });
  });

  // ==========================================
  // SHEET 8: FIRE FLOW CAPACITY REGISTER
  // ==========================================
  const ffSheet = workbook.addWorksheet('Fire_Flow_Capacity_Register', {
    views: [{ showGridLines: true }],
  });

  ffSheet.columns = [
    { header: 'Junction ID', key: 'id', width: 14 },
    { header: 'Description', key: 'label', width: 24 },
    { header: 'Elevation (m MSL)', key: 'elevation', width: 18 },
    { header: 'Base Demand (L/s)', key: 'baseDemand', width: 18 },
    { header: 'Available Fire Flow (L/s)', key: 'fireFlowLs', width: 24 },
    { header: 'Available Fire Flow (GPM)', key: 'fireFlowGpm', width: 24 },
    { header: 'Residual Pressure (m H2O)', key: 'resP', width: 24 },
    { header: 'Residual Pressure (psi)', key: 'resPsi', width: 22 },
    { header: 'Min System Residual (m)', key: 'sysMin', width: 22 },
    { header: 'Standard Compliance', key: 'compliance', width: 28 },
  ];

  const ffHeaderRow = ffSheet.getRow(1);
  ffHeaderRow.height = 24;
  ffHeaderRow.eachCell((cell) => {
    cell.fill = headerFill;
    cell.font = headerFont;
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
  });

  (summary.fireFlowResults || []).forEach((ff, idx) => {
    const rowIdx = idx + 2;
    const row = ffSheet.addRow({
      id: ff.junctionId,
      label: ff.label,
      elevation: ff.elevation,
      baseDemand: ff.baseDemand,
      fireFlowLs: Math.round(ff.availableFireFlowLs * 10) / 10,
      fireFlowGpm: { formula: `ROUND(E${rowIdx}*15.8503,0)`, result: Math.round(ff.availableFireFlowLs * 15.8503) },
      resP: Math.round(ff.residualPressureM * 100) / 100,
      resPsi: { formula: `ROUND(G${rowIdx}*1.42233,1)`, result: Math.round(ff.residualPressureM * 1.42233 * 10) / 10 },
      sysMin: Math.round(ff.systemMinResidualM * 100) / 100,
      compliance: ff.isAdequate ? 'PASS: Municipal Adequate' : 'DEFICIENT: Residual Below 15m',
    });
    row.eachCell((cell) => {
      cell.font = regularFont;
      cell.border = thinBorder;
    });
  });

  // ==========================================
  // SHEET 9: WATER QUALITY & RESIDENCE TIME
  // ==========================================
  const wqSheet = workbook.addWorksheet('Water_Quality_and_Age', {
    views: [{ showGridLines: true }],
  });

  wqSheet.columns = [
    { header: 'Node ID', key: 'id', width: 14 },
    { header: 'Water Age (Hours)', key: 'age', width: 20 },
    { header: 'Free Chlorine Residual (mg/L)', key: 'chlorine', width: 28 },
    { header: 'Water Quality Safety Status', key: 'status', width: 28 },
    { header: 'Recommended Corrective Action', key: 'action', width: 34 },
  ];

  const wqHeaderRow = wqSheet.getRow(1);
  wqHeaderRow.height = 24;
  wqHeaderRow.eachCell((cell) => {
    cell.fill = headerFill;
    cell.font = headerFont;
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
  });

  (summary.waterQualityResults || []).forEach((wq) => {
    let action = 'Optimal disinfection residual maintained';
    if (wq.qualityStatus === 'Low-Chlorine') action = 'Dosing booster chlorination required';
    else if (wq.qualityStatus === 'Stagnant') action = 'Periodic main flushing recommended';
    const row = wqSheet.addRow({
      id: wq.nodeId,
      age: Math.round(wq.waterAgeHours * 10) / 10,
      chlorine: Math.round(wq.chlorineResidualMgL * 100) / 100,
      status: wq.qualityStatus,
      action,
    });
    row.eachCell((cell) => {
      cell.font = regularFont;
      cell.border = thinBorder;
    });
  });

  // ==========================================
  // SHEET 10: PIPE SIZING & OPTIMIZATION
  // ==========================================
  const optSheet = workbook.addWorksheet('Pipe_Sizing_Optimization', {
    views: [{ showGridLines: true }],
  });

  optSheet.columns = [
    { header: 'Pipe ID', key: 'id', width: 14 },
    { header: 'Current Diameter (mm)', key: 'curDia', width: 22 },
    { header: 'Recommended Size (DN)', key: 'recDia', width: 22 },
    { header: 'Velocity (m/s)', key: 'vel', width: 16 },
    { header: 'Unit Headloss (m/km)', key: 'hl', width: 20 },
    { header: 'Design Evaluation', key: 'reason', width: 28 },
    { header: 'Engineering Benefit & Impact', key: 'benefit', width: 42 },
  ];

  const optHeaderRow = optSheet.getRow(1);
  optHeaderRow.height = 24;
  optHeaderRow.eachCell((cell) => {
    cell.fill = headerFill;
    cell.font = headerFont;
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
  });

  (summary.pipeOptimizations || []).forEach((opt) => {
    const row = optSheet.addRow({
      id: opt.pipeId,
      curDia: opt.currentDiameterMm,
      recDia: `DN${opt.recommendedDiameterMm}`,
      vel: Math.round(opt.velocityMs * 100) / 100,
      hl: Math.round(opt.unitHeadlossMkm * 100) / 100,
      reason: opt.reason,
      benefit: opt.estimatedCostSavingOrUpgrade,
    });
    row.eachCell((cell) => {
      cell.font = regularFont;
      cell.border = thinBorder;
    });
  });

  // ==========================================
  // SHEET 11: HYDRAULIC TRANSIENT & WATER HAMMER SURGE ANALYSIS
  // ==========================================
  const surgeSheet = workbook.addWorksheet('Transient_Surge_Analysis', {
    views: [{ showGridLines: true }],
  });

  surgeSheet.columns = [
    { header: 'Pipe ID', key: 'id', width: 14 },
    { header: 'Material', key: 'mat', width: 14 },
    { header: 'Wave Speed a (m/s)', key: 'a', width: 18 },
    { header: 'Period 2L/a (s)', key: 'tc', width: 16 },
    { header: 'Velocity (m/s)', key: 'v0', width: 16 },
    { header: 'Joukowsky Surge (m)', key: 'surge', width: 20 },
    { header: 'Steady Pressure (m)', key: 'steady', width: 18 },
    { header: 'MOC Max Head (m MSL)', key: 'hMax', width: 22 },
    { header: 'Max Pressure (bar)', key: 'pMax', width: 18 },
    { header: 'MOC Min Head (m MSL)', key: 'hMin', width: 22 },
    { header: 'Min Pressure (bar)', key: 'pMin', width: 18 },
    { header: 'DVCM Max Cavity (L)', key: 'cavVol', width: 20 },
    { header: 'Rating PN (bar)', key: 'pn', width: 16 },
    { header: 'Overpressure Risk', key: 'overP', width: 24 },
    { header: 'Cavitation Risk', key: 'cav', width: 28 },
    { header: 'Recommended Surge Protection Sizing', key: 'prot', width: 44 },
  ];

  const surgeHRow = surgeSheet.getRow(1);
  surgeHRow.height = 24;
  surgeHRow.eachCell((cell) => {
    cell.fill = headerFill;
    cell.font = headerFont;
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
  });

  const tResults = summary.transientSurgeSummary?.pipeResults || [];
  const moc = summary.transientSurgeSummary?.mocResult;

  tResults.forEach((t) => {
    let mocHMax = t.maxTransientHeadM;
    let mocHMin = t.minTransientHeadM;
    let maxCavityL = 0.0;

    if (moc) {
      const pipe = network.pipes.find((p) => p.id === t.pipeId);
      if (pipe && moc.envelopeMaxHeadM && typeof moc.envelopeMaxHeadM.get === 'function') {
        const hs = moc.envelopeMaxHeadM.get(pipe.startNodeId);
        const he = moc.envelopeMaxHeadM.get(pipe.endNodeId);
        if (hs !== undefined || he !== undefined) {
          mocHMax = Math.max(hs ?? -Infinity, he ?? -Infinity);
        }
      }
      if (pipe && moc.envelopeMinHeadM && typeof moc.envelopeMinHeadM.get === 'function') {
        const hs = moc.envelopeMinHeadM.get(pipe.startNodeId);
        const he = moc.envelopeMinHeadM.get(pipe.endNodeId);
        if (hs !== undefined || he !== undefined) {
          mocHMin = Math.min(hs ?? Infinity, he ?? Infinity);
        }
      }
      if (moc.maxCavityVolM3 && typeof moc.maxCavityVolM3.get === 'function') {
        const vol = moc.maxCavityVolM3.get(t.pipeId);
        if (vol !== undefined) maxCavityL = vol * 1000.0;
      }
    }

    const row = surgeSheet.addRow({
      id: t.pipeId,
      mat: t.pipeMaterial,
      a: t.waveSpeedMs,
      tc: Math.round(t.acousticPeriodSec * 100) / 100,
      v0: Math.round(t.initialVelocityMs * 100) / 100,
      surge: Math.round(t.joukowskySurgeM * 10) / 10,
      steady: Math.round(t.steadyPressureM * 10) / 10,
      hMax: Math.round(mocHMax * 100) / 100,
      pMax: Math.round(t.maxTransientPressureBar * 100) / 100,
      hMin: Math.round(mocHMin * 100) / 100,
      pMin: Math.round(t.minTransientPressureBar * 100) / 100,
      cavVol: Math.round(maxCavityL * 1000) / 1000,
      pn: t.pressureRatingPnBar,
      overP: t.overpressureRisk,
      cav: t.cavitationRisk,
      prot: t.recommendedProtection,
    });
    row.eachCell((cell) => {
      cell.font = regularFont;
      cell.border = thinBorder;
    });

    if (t.overpressureRisk.includes('Severe')) {
      row.getCell('overP').font = { ...boldFont, color: { argb: 'FFDC2626' } };
    }
    if (t.cavitationRisk.includes('Severe')) {
      row.getCell('cav').font = { ...boldFont, color: { argb: 'FFDC2626' } };
    }
  });

  // MOC Time-Domain Unsteady Waveforms Section
  if (moc?.timeSeries && moc.timeSeries.length > 0) {
    surgeSheet.addRow([]); // Blank spacer
    const waveformTitleRow = surgeSheet.addRow([
      '1D METHOD OF CHARACTERISTICS (MOC) UNSTEADY TIME-DOMAIN WAVEFORMS',
    ]);
    waveformTitleRow.getCell(1).font = { ...boldFont, color: { argb: 'FF1E40AF' } };

    const waveHeaderRow = surgeSheet.addRow([
      'Time (s)',
      'Sample Index',
      'Peak Pipe Flow (L/s)',
      'Peak Pipe Flow (m³/s)',
      'Max Transient Head (m MSL)',
      'Min Transient Head (m MSL)',
      'Max Cavity Vol (m³)',
    ]);
    waveHeaderRow.height = 20;
    waveHeaderRow.eachCell((cell) => {
      cell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FFE0E7FF' },
      };
      cell.font = { ...boldFont, color: { argb: 'FF1E3A8A' } };
      cell.border = thinBorder;
    });

    // Sample up to 100 points for compact Excel footprint
    const stepSample = Math.max(1, Math.floor(moc.timeSeries.length / 100));
    for (let i = 0; i < moc.timeSeries.length; i += stepSample) {
      const pt = moc.timeSeries[i];
      let maxH = -Infinity;
      let minH = Infinity;
      let peakFlowLps = 0;

      if (pt.nodeHeads && typeof pt.nodeHeads.forEach === 'function') {
        pt.nodeHeads.forEach((h: number) => {
          if (h > maxH) maxH = h;
          if (h < minH) minH = h;
        });
      }
      if (pt.nodeDischarges && typeof pt.nodeDischarges.values === 'function') {
        for (const qLps of pt.nodeDischarges.values()) {
          if (Math.abs(qLps) > Math.abs(peakFlowLps)) peakFlowLps = qLps;
        }
      }
      const cavVol = pt.maxCavityVolumeM3 ?? 0;

      const waveRow = surgeSheet.addRow([
        Math.round(pt.timeSec * 1000) / 1000,
        i,
        Math.round(peakFlowLps * 10) / 10,
        Math.round((peakFlowLps / 1000) * 10000) / 10000,
        isFinite(maxH) ? Math.round(maxH * 100) / 100 : '—',
        isFinite(minH) ? Math.round(minH * 100) / 100 : '—',
        Math.round(cavVol * 100000) / 100000,
      ]);
      waveRow.eachCell((cell) => {
        cell.font = regularFont;
        cell.border = thinBorder;
      });
    }
  }

  return workbook;
}

export async function generateWaterHydraulicExcel(
  network: WaterDistributionNetwork,
  summary: SimulationSummary
): Promise<Blob> {
  const workbook = await buildWaterExcelWorkbook(network, summary);
  const buffer = await workbook.xlsx.writeBuffer();
  return new Blob([buffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
}

/**
 * Initiates browser download of the generated calculation report workbook.
 */
export async function downloadWaterHydraulicExcel(
  network: WaterDistributionNetwork,
  summary: SimulationSummary
): Promise<void> {
  const blob = await generateWaterHydraulicExcel(network, summary);
  const cleanName = network.name.replace(/[^a-zA-Z0-9_-]/g, '_');
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const filename = `Hydraulic_Calculation_Report_${cleanName}_${timestamp}.xlsx`;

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
