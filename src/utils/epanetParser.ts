/**
 * EPANET .INP File Parser & Exporter
 *
 * Implements full two-way compatibility with standard EPANET 2.2 INP format.
 */

import {
  WaterDistributionNetwork,
  WaterJunction,
  WaterPipe,
  WaterReservoir,
  WaterTank,
  WaterPump,
  WaterValve,
} from '../types/waterDistribution';

/**
 * Serializes a WaterDistributionNetwork into standard EPANET .INP text.
 */
export function exportToEpanetInp(network: WaterDistributionNetwork): string {
  const lines: string[] = [];

  lines.push('[TITLE]');
  lines.push(`Tensora GIS Water Distribution Model - ${network.name}`);
  lines.push(`Terrain-Referenced Hydraulic Distribution System`);
  lines.push('');

  lines.push('[JUNCTIONS]');
  lines.push(';ID              Elev(m)    Demand(L/s)  Pattern');
  for (const j of network.junctions) {
    const id = j.id.padEnd(16);
    const elev = j.elevation.toFixed(2).padStart(10);
    const demand = j.baseDemand.toFixed(2).padStart(12);
    const pat = (j.patternId || '').padEnd(12);
    lines.push(`${id} ${elev} ${demand}   ${pat}; ${j.label}`);
  }
  lines.push('');

  lines.push('[RESERVOIRS]');
  lines.push(';ID              Head(m)    Pattern');
  for (const r of network.reservoirs) {
    const id = r.id.padEnd(16);
    const head = r.totalHead.toFixed(2).padStart(10);
    lines.push(`${id} ${head}               ; ${r.label}`);
  }
  lines.push('');

  lines.push('[TANKS]');
  lines.push(';ID              Elev(m)    InitLvl    MinLvl     MaxLvl     Diam(m)    MinVol   VolCurve');
  for (const t of network.tanks) {
    const id = t.id.padEnd(16);
    const elev = t.elevation.toFixed(2).padStart(10);
    const init = t.initialLevel.toFixed(2).padStart(10);
    const min = t.minLevel.toFixed(2).padStart(10);
    const max = t.maxLevel.toFixed(2).padStart(10);
    const diam = t.diameter.toFixed(2).padStart(10);
    lines.push(`${id} ${elev} ${init} ${min} ${max} ${diam}          0`);
  }
  lines.push('');

  lines.push('[PIPES]');
  lines.push(';ID              Node1            Node2            Length(m)  Diam(mm)   Roughness  MinorLoss  Status');
  for (const p of network.pipes) {
    const id = p.id.padEnd(16);
    const n1 = p.startNodeId.padEnd(16);
    const n2 = p.endNodeId.padEnd(16);
    const len = p.length.toFixed(1).padStart(10);
    const diam = p.diameter.toFixed(0).padStart(10);
    const rough = p.roughness.toFixed(0).padStart(10);
    const minor = (p.minorLossCoeff || 0).toFixed(2).padStart(10);
    const status = p.status.padEnd(8);
    lines.push(`${id} ${n1} ${n2} ${len} ${diam} ${rough} ${minor} ${status}`);
  }
  lines.push('');

  lines.push('[PUMPS]');
  lines.push(';ID              Node1            Node2            Parameters');
  const exportCurves: { id: string; points: { flow: number; head: number }[] }[] = [
    ...(network.curves || []),
  ];
  for (const p of network.pumps) {
    const id = p.id.padEnd(16);
    const n1 = p.startNodeId.padEnd(16);
    const n2 = p.endNodeId.padEnd(16);
    if (p.curveType === 'POWER') {
      lines.push(`${id} ${n1} ${n2} POWER ${p.powerKw}`);
    } else {
      const curveId = p.curveId || `CRV_${p.id}`;
      if (!exportCurves.some((c) => c.id === curveId)) {
        const qDes = p.designFlow;
        const hDes = p.designHead;
        const h0 = p.shutoffHead > hDes ? p.shutoffHead : Math.round(hDes * 1.33 * 100) / 100;
        const qMax = p.maxFlow > qDes ? p.maxFlow : Math.round(qDes * 2 * 100) / 100;
        const pts =
          p.curvePoints && p.curvePoints.length > 0
            ? p.curvePoints
            : p.curveType === '3-POINT'
              ? [
                  { flow: 0, head: h0 },
                  { flow: qDes, head: hDes },
                  { flow: qMax, head: 0 },
                ]
              : [{ flow: qDes, head: hDes }];
        exportCurves.push({ id: curveId, points: pts });
      }
      const spdToken = p.speed && Math.abs(p.speed - 1.0) > 1e-4 ? ` SPEED ${p.speed}` : '';
      const pwrComment = isFinite(p.powerKw) ? ` ; POWER ${p.powerKw}kW` : '';
      lines.push(`${id} ${n1} ${n2} HEAD ${curveId}${spdToken}${pwrComment}`);
    }
  }
  lines.push('');

  if (exportCurves.length > 0) {
    lines.push('[CURVES]');
    lines.push(';ID              X-Value    Y-Value');
    for (const c of exportCurves) {
      for (const pt of c.points) {
        lines.push(`${c.id.padEnd(16)} ${pt.flow.toFixed(2).padStart(10)} ${pt.head.toFixed(2).padStart(10)}`);
      }
    }
    lines.push('');
  }

  if (network.valves && network.valves.length > 0) {
    lines.push('[VALVES]');
    lines.push(';ID              Node1            Node2            Diam(mm)   Type     Setting    MinorLoss');
    for (const v of network.valves) {
      const id = v.id.padEnd(16);
      const n1 = v.startNodeId.padEnd(16);
      const n2 = v.endNodeId.padEnd(16);
      const diam = (v.diameter ?? 150).toFixed(0).padStart(10);
      const vtype = (v.valveType || 'PRV').padEnd(8);
      const setting = (v.setting ?? 0).toFixed(2).padStart(10);
      const minor = (v.minorLossCoeff ?? 0).toFixed(2).padStart(10);
      lines.push(`${id} ${n1} ${n2} ${diam} ${vtype} ${setting} ${minor}`);
    }
    lines.push('');
  }

  const closedOrOpenOverrides = [
    ...network.pumps.filter((p) => p.status === 'CLOSED').map((p) => ({ id: p.id, status: p.status })),
    ...(network.valves || [])
      .filter((v) => v.status === 'OPEN' || v.status === 'CLOSED')
      .map((v) => ({ id: v.id, status: v.status })),
  ];
  if (closedOrOpenOverrides.length > 0) {
    lines.push('[STATUS]');
    lines.push(';ID              Status/Setting');
    for (const s of closedOrOpenOverrides) {
      lines.push(`${s.id.padEnd(16)} ${s.status}`);
    }
    lines.push('');
  }

  if (network.patterns && network.patterns.length > 0) {
    lines.push('[PATTERNS]');
    lines.push(';ID              Multipliers');
    for (const pat of network.patterns) {
      const mults = pat.multipliers;
      for (let i = 0; i < mults.length; i += 6) {
        const chunk = mults.slice(i, i + 6).map((m) => m.toFixed(2).padStart(8)).join(' ');
        lines.push(`${pat.id.padEnd(16)} ${chunk}`);
      }
    }
    lines.push('');
  }

  lines.push('[COORDINATES]');
  lines.push(';Node            X-Coord (Lng)    Y-Coord (Lat)');
  for (const j of network.junctions) {
    lines.push(`${j.id.padEnd(16)} ${j.lng.toFixed(7).padStart(16)} ${j.lat.toFixed(7).padStart(16)}`);
  }
  for (const r of network.reservoirs) {
    lines.push(`${r.id.padEnd(16)} ${r.lng.toFixed(7).padStart(16)} ${r.lat.toFixed(7).padStart(16)}`);
  }
  for (const t of network.tanks) {
    lines.push(`${t.id.padEnd(16)} ${t.lng.toFixed(7).padStart(16)} ${t.lat.toFixed(7).padStart(16)}`);
  }
  lines.push('');

  lines.push('[OPTIONS]');
  lines.push(' Units              LPS');
  lines.push(' Headloss           H-W');
  lines.push(' Specific Gravity   1.0');
  lines.push(' Relative Viscosity 1.0');
  lines.push(' Maximum Trials     40');
  lines.push(' Accuracy           0.001');
  lines.push('');

  lines.push('[END]');
  return lines.join('\n');
}

function numOr(tok: string | undefined, fallback: number): number {
  if (tok === undefined) return fallback;
  const v = parseFloat(tok);
  return Number.isFinite(v) ? v : fallback;
}

function tokenizeEpanetLine(line: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && /\s/.test(line[i])) i++;
    if (i >= line.length) break;
    if (line[i] === '"') {
      i++;
      const start = i;
      while (i < line.length && line[i] !== '"') i++;
      tokens.push(line.slice(start, i));
      if (i < line.length && line[i] === '"') i++;
    } else {
      const start = i;
      while (i < line.length && !/\s/.test(line[i])) i++;
      tokens.push(line.slice(start, i));
    }
  }
  return tokens;
}

function getUnitConversionToSi(unitCode: string): {
  flowToLs: number;
  lengthToM: number;
  diamToMm: number;
  headToM: number;
  pressureToM: number;
} {
  switch (unitCode.toUpperCase()) {
    case 'CFS':
      return { flowToLs: 28.3168466, lengthToM: 0.3048, diamToMm: 25.4, headToM: 0.3048, pressureToM: 0.70307 };
    case 'GPM':
      return { flowToLs: 0.0630902, lengthToM: 0.3048, diamToMm: 25.4, headToM: 0.3048, pressureToM: 0.70307 };
    case 'MGD':
      return { flowToLs: 43.8126364, lengthToM: 0.3048, diamToMm: 25.4, headToM: 0.3048, pressureToM: 0.70307 };
    case 'IMGD':
      return { flowToLs: 52.616804, lengthToM: 0.3048, diamToMm: 25.4, headToM: 0.3048, pressureToM: 0.70307 };
    case 'AFD':
      return { flowToLs: 14.27641, lengthToM: 0.3048, diamToMm: 25.4, headToM: 0.3048, pressureToM: 0.70307 };
    case 'LPM':
      return { flowToLs: 1 / 60, lengthToM: 1, diamToMm: 1, headToM: 1, pressureToM: 1 };
    case 'MLD':
      return { flowToLs: 1000 / 86.4, lengthToM: 1, diamToMm: 1, headToM: 1, pressureToM: 1 };
    case 'CMH':
      return { flowToLs: 1000 / 3600, lengthToM: 1, diamToMm: 1, headToM: 1, pressureToM: 1 };
    case 'CMD':
      return { flowToLs: 1000 / 86400, lengthToM: 1, diamToMm: 1, headToM: 1, pressureToM: 1 };
    case 'LPS':
    default:
      return { flowToLs: 1, lengthToM: 1, diamToMm: 1, headToM: 1, pressureToM: 1 };
  }
}

/**
 * Parses EPANET .INP file text into a WaterDistributionNetwork with [OPTIONS] unit conversion & [CURVES].
 */
export function parseEpanetInp(text: string, filename = 'Imported Network'): WaterDistributionNetwork {
  const lines = text.split(/\r?\n/);

  // Pass 0: Read [OPTIONS] units & headloss formula anywhere in file before converting elements
  let unitCode = 'LPS';
  let headlossFormula: 'H-W' | 'D-W' | 'C-M' = 'H-W';
  let optSection = '';
  for (const rawLine of lines) {
    const line = rawLine.split(';')[0].trim();
    if (!line) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      optSection = line.slice(1, -1).toUpperCase();
      continue;
    }
    if (optSection === 'OPTIONS') {
      const toks = tokenizeEpanetLine(line);
      if (toks.length >= 2) {
        const key = toks[0].toUpperCase();
        if (key === 'UNITS') unitCode = toks[1].toUpperCase();
        if (key === 'HEADLOSS') {
          const hl = toks[1].toUpperCase();
          if (hl === 'D-W' || hl === 'C-M' || hl === 'H-W') headlossFormula = hl;
        }
      }
    }
  }
  const conv = getUnitConversionToSi(unitCode);

  const junctions: WaterJunction[] = [];
  const reservoirs: WaterReservoir[] = [];
  const tanks: WaterTank[] = [];
  const pipes: WaterPipe[] = [];
  const pumps: WaterPump[] = [];
  const valves: WaterValve[] = [];
  const coords = new Map<string, { lat: number; lng: number }>();
  const patternMap = new Map<string, number[]>();
  const curveMap = new Map<string, { flow: number; head: number }[]>();
  const statusMap = new Map<string, string>();

  let currentSection = '';

  for (const rawLine of lines) {
    let comment = '';
    const commentIdx = rawLine.indexOf(';');
    let lineWithoutComment = rawLine;
    if (commentIdx >= 0) {
      comment = rawLine.slice(commentIdx + 1).replace(/^;+/, '').trim();
      lineWithoutComment = rawLine.slice(0, commentIdx);
    }
    const line = lineWithoutComment.trim();
    if (!line) continue;

    if (line.startsWith('[') && line.endsWith(']')) {
      currentSection = line.slice(1, -1).toUpperCase();
      continue;
    }

    const tokens = tokenizeEpanetLine(line);
    if (tokens.length < 2) continue;

    switch (currentSection) {
      case 'COORDINATES': {
        const id = tokens[0];
        const x = parseFloat(tokens[1]);
        const y = parseFloat(tokens[2]);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          coords.set(id, { lng: x, lat: y });
        }
        break;
      }

      case 'CURVES': {
        const id = tokens[0];
        const x = parseFloat(tokens[1]);
        const y = parseFloat(tokens[2]);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          const list = curveMap.get(id) || [];
          list.push({ flow: x * conv.flowToLs, head: y * conv.headToM });
          curveMap.set(id, list);
        }
        break;
      }

      case 'STATUS': {
        const id = tokens[0];
        const st = tokens[1].toUpperCase();
        statusMap.set(id, st);
        break;
      }

      case 'PATTERNS': {
        const id = tokens[0];
        const mults = tokens.slice(1).map(Number).filter((n) => Number.isFinite(n));
        if (mults.length > 0) {
          const existing = patternMap.get(id);
          if (existing) existing.push(...mults);
          else patternMap.set(id, [...mults]);
        }
        break;
      }

      case 'JUNCTIONS': {
        const id = tokens[0];
        const elev = numOr(tokens[1], 0) * conv.lengthToM;
        const demand = numOr(tokens[2], 0) * conv.flowToLs;
        const patId = tokens[3] || undefined;
        junctions.push({
          id,
          label: comment || id,
          type: 'junction',
          elevation: elev,
          baseDemand: demand,
          patternId: patId,
          lat: 0,
          lng: 0,
        });
        break;
      }

      case 'RESERVOIRS': {
        const id = tokens[0];
        const head = numOr(tokens[1], 0) * conv.headToM;
        reservoirs.push({
          id,
          label: comment || id,
          type: 'reservoir',
          elevation: head,
          totalHead: head,
          lat: 0,
          lng: 0,
        });
        break;
      }

      case 'TANKS': {
        const id = tokens[0];
        const elev = numOr(tokens[1], 0) * conv.lengthToM;
        const init = numOr(tokens[2], 0) * conv.headToM;
        const min = numOr(tokens[3], 0) * conv.headToM;
        const max = numOr(tokens[4], 10) * conv.headToM;
        const diam = numOr(tokens[5], 12) * conv.lengthToM;
        tanks.push({
          id,
          label: comment || id,
          type: 'tank',
          elevation: elev,
          initialLevel: init,
          minLevel: min,
          maxLevel: max,
          diameter: diam,
          lat: 0,
          lng: 0,
        });
        break;
      }

      case 'PIPES': {
        const id = tokens[0];
        const n1 = tokens[1];
        const n2 = tokens[2];
        const len = numOr(tokens[3], 100) * conv.lengthToM;
        const diam = numOr(tokens[4], 150) * conv.diamToMm;
        const rough = numOr(tokens[5], 130);
        const minor = numOr(tokens[6], 0);
        const statusToken = (tokens[7] || 'OPEN').toUpperCase();
        const status = statusToken === 'CLOSED' ? 'CLOSED' : statusToken === 'CV' ? 'CV' : 'OPEN';

        pipes.push({
          id,
          label: comment || id,
          type: 'pipe',
          startNodeId: n1,
          endNodeId: n2,
          length: len,
          diameter: diam,
          roughness: rough,
          minorLossCoeff: minor,
          status,
        });
        break;
      }

      case 'PUMPS': {
        const id = tokens[0];
        const n1 = tokens[1];
        const n2 = tokens[2];
        let curveType: WaterPump['curveType'] = '1-POINT';
        let powerKw = 22;
        let designFlow = 30;
        let designHead = 40;
        let shutoffHead = 53.2;
        let maxFlow = 60;
        let speed = 1.0;
        let curveId: string | undefined;

        for (let k = 3; k < tokens.length - 1; k += 2) {
          const key = tokens[k].toUpperCase();
          const val = tokens[k + 1];
          if (key === 'POWER') {
            curveType = 'POWER';
            powerKw = numOr(val, 22);
            designFlow = Math.round(powerKw * 1.5);
            shutoffHead = Math.round(designHead * 1.33 * 10) / 10;
            maxFlow = Math.round(designFlow * 2);
          } else if (key === 'HEAD') {
            curveId = val;
          } else if (key === 'SPEED') {
            speed = numOr(val, 1.0);
          }
        }

        const powerMatch = comment.match(/POWER\s+([0-9.]+)\s*kW/i);
        if (powerMatch) {
          powerKw = parseFloat(powerMatch[1]);
        }

        pumps.push({
          id,
          label: comment.replace(/\s*POWER\s+[0-9.]+\s*kW/i, '').trim() || id,
          type: 'pump',
          startNodeId: n1,
          endNodeId: n2,
          status: 'OPEN',
          curveType,
          curveId,
          designFlow,
          designHead,
          shutoffHead,
          maxFlow,
          powerKw,
          speed,
        });
        break;
      }

      case 'VALVES': {
        const id = tokens[0];
        const n1 = tokens[1];
        const n2 = tokens[2];
        const diam = numOr(tokens[3], 150) * conv.diamToMm;
        const vType = (tokens[4] || 'PRV').toUpperCase() as WaterValve['valveType'];
        const rawSetting = numOr(tokens[5], 0);
        const setting =
          vType === 'PRV' || vType === 'PSV' || vType === 'PBV'
            ? rawSetting * conv.pressureToM
            : vType === 'FCV'
              ? rawSetting * conv.flowToLs
              : rawSetting;
        const minor = numOr(tokens[6], 0);
        valves.push({
          id,
          label: comment || id,
          type: 'valve',
          startNodeId: n1,
          endNodeId: n2,
          diameter: diam,
          valveType: ['PRV', 'PSV', 'PBV', 'FCV', 'TCV', 'GPV'].includes(vType) ? vType : 'PRV',
          setting,
          minorLossCoeff: minor,
          status: 'ACTIVE',
        });
        break;
      }
    }
  }

  // Resolve pump curves against parsed [CURVES]
  for (const p of pumps) {
    if (p.curveId && curveMap.has(p.curveId)) {
      const pts = [...curveMap.get(p.curveId)!].sort((a, b) => a.flow - b.flow);
      p.curvePoints = pts;
      if (pts.length === 1) {
        p.curveType = '1-POINT';
        p.designFlow = Math.max(0.1, pts[0].flow);
        p.designHead = Math.max(1.0, pts[0].head);
        p.shutoffHead = Math.round(p.designHead * 1.33 * 100) / 100;
        p.maxFlow = Math.round(p.designFlow * 2.0 * 100) / 100;
      } else if (pts.length >= 2) {
        p.curveType = '3-POINT';
        const midPt = pts[Math.floor(pts.length / 2)];
        p.designFlow = Math.max(0.1, midPt.flow > 0 ? midPt.flow : pts[pts.length - 1].flow * 0.5);
        p.designHead = Math.max(1.0, midPt.head > 0 ? midPt.head : pts[0].head * 0.75);
        p.shutoffHead = pts[0].flow === 0 ? pts[0].head : Math.round(p.designHead * 1.33 * 100) / 100;
        const lastPt = pts[pts.length - 1];
        p.maxFlow = lastPt.flow > p.designFlow ? lastPt.flow : Math.round(p.designFlow * 2.0 * 100) / 100;
      }
      if (!p.powerKw || p.powerKw === 22) {
        p.powerKw = Math.round(((9.81 * (p.designFlow / 1000) * p.designHead) / 0.75) * 10) / 10;
      }
    }
    const st = statusMap.get(p.id);
    if (st === 'CLOSED') p.status = 'CLOSED';
  }

  for (const p of pipes) {
    const st = statusMap.get(p.id);
    if (st === 'CLOSED' || st === 'OPEN' || st === 'CV') p.status = st;
  }
  for (const v of valves) {
    const st = statusMap.get(v.id);
    if (st === 'CLOSED' || st === 'OPEN' || st === 'ACTIVE') v.status = st;
  }

  // Assign Coordinates (only normalize non-WGS84 projected coordinates cleanly)
  const rawPts = Array.from(coords.values());
  const allWgs84 =
    rawPts.length > 0 &&
    rawPts.every((c) => c.lat >= -90 && c.lat <= 90 && c.lng >= -180 && c.lng <= 180);

  const normalizeCoord = (c: { lat: number; lng: number } | undefined) => {
    if (!c) return { lat: 0, lng: 0 };
    if (allWgs84) return c;
    // Center arbitrary local/planar CAD coords onto origin [0,0] scale in meters
    const xs = rawPts.map((p) => p.lng);
    const ys = rawPts.map((p) => p.lat);
    const cx = 0.5 * (Math.min(...xs) + Math.max(...xs));
    const cy = 0.5 * (Math.min(...ys) + Math.max(...ys));
    return {
      lat: (c.lat - cy) / 111320,
      lng: (c.lng - cx) / 111320,
    };
  };

  for (const j of junctions) {
    const nc = normalizeCoord(coords.get(j.id));
    j.lat = nc.lat;
    j.lng = nc.lng;
  }
  for (const r of reservoirs) {
    const nc = normalizeCoord(coords.get(r.id));
    r.lat = nc.lat;
    r.lng = nc.lng;
  }
  for (const t of tanks) {
    const nc = normalizeCoord(coords.get(t.id));
    t.lat = nc.lat;
    t.lng = nc.lng;
  }

  const patterns = Array.from(patternMap.entries()).map(([id, multipliers]) => ({ id, multipliers }));
  const curves = Array.from(curveMap.entries()).map(([id, points]) => ({ id, points }));

  return {
    name: filename.replace(/\.[^/.]+$/, ''),
    units: 'SI',
    headlossFormula,
    junctions,
    reservoirs,
    tanks,
    pipes,
    pumps,
    valves,
    patterns: patterns.length > 0 ? patterns : undefined,
    curves: curves.length > 0 ? curves : undefined,
  };
}
