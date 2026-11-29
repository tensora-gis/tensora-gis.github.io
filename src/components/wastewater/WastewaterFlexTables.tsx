import React, { useState, useEffect } from 'react';
import {
  WastewaterNetworkElement,
  WastewaterNetwork,
  WastewaterSimulationSummary,
} from '../../types/wastewater';
import { X, Table, Search, Download, Trash2, FileSpreadsheet } from 'lucide-react';

interface WastewaterFlexTablesProps {
  network: WastewaterNetwork;
  summary?: WastewaterSimulationSummary | null;
  onUpdateElement: (elem: WastewaterNetworkElement) => void;
  onSelectElement: (elem: WastewaterNetworkElement) => void;
  onDeleteElement: (id: string, type: WastewaterNetworkElement['type']) => void;
  onClose: () => void;
  onExportExcel?: () => void;
}

type ActiveTableTab =
  | 'manholes'
  | 'conduits'
  | 'pumps'
  | 'forcemains'
  | 'outfalls'
  | 'sizing'
  | 'h2s'
  | 'eps';

function csvCell(val: unknown): string {
  const str = String(val ?? '');
  return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

function FlexNumInput({
  value,
  step = 'any',
  min,
  integer = false,
  onCommit,
}: {
  value: number;
  step?: string | number;
  min?: number;
  integer?: boolean;
  onCommit: (v: number) => void;
}) {
  const [text, setText] = useState(String(value));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) setText(String(value));
  }, [value, focused]);

  const commit = (raw: string) => {
    const parsed = integer ? parseInt(raw, 10) : parseFloat(raw);
    if (!Number.isFinite(parsed)) {
      setText(String(value));
      return;
    }
    const clamped = min !== undefined ? Math.max(min, parsed) : parsed;
    onCommit(clamped);
    setText(String(clamped));
  };

  return (
    <input
      type="number"
      step={step}
      min={min}
      value={text}
      onClick={(e) => e.stopPropagation()}
      onFocus={() => setFocused(true)}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => {
        setFocused(false);
        commit(text);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          (e.target as HTMLInputElement).blur();
        }
      }}
      className="w-full bg-[#0a0a0a] border border-[#222] rounded px-1.5 py-0.5 text-white focus:outline-none focus:border-amber-500"
    />
  );
}

export const WastewaterFlexTables: React.FC<WastewaterFlexTablesProps> = ({
  network,
  summary,
  onUpdateElement,
  onSelectElement,
  onDeleteElement,
  onClose,
  onExportExcel,
}) => {
  const [activeTab, setActiveTab] = useState<ActiveTableTab>('manholes');
  const [filterText, setFilterText] = useState('');

  const filter = filterText.trim().toLowerCase();
  const matchesFilter = (...fields: (string | number | undefined)[]) =>
    !filter || fields.some((f) => String(f ?? '').toLowerCase().includes(filter));

  const filteredManholes = network.manholes.filter((m) => matchesFilter(m.id, m.label));
  const filteredConduits = network.conduits.filter((c) =>
    matchesFilter(c.id, c.label, c.startNodeId, c.endNodeId, c.material)
  );
  const filteredWetWells = network.wetWells.filter((w) => matchesFilter(w.id, w.label));
  const filteredPumps = network.pumps.filter((p) =>
    matchesFilter(p.id, p.label, p.startNodeId, p.endNodeId, p.status)
  );
  const filteredForceMains = network.forceMains.filter((fm) =>
    matchesFilter(fm.id, fm.label, fm.startNodeId, fm.endNodeId, fm.material)
  );
  const filteredOutfalls = network.outfalls.filter((o) => matchesFilter(o.id, o.label));
  const filteredSizing = (summary?.constraintDesignResults || []).filter((s) =>
    matchesFilter(s.conduitId, s.designStatus, s.designNote)
  );
  const filteredH2s = (summary?.h2sCorrosionResults || []).filter((h) =>
    matchesFilter(h.conduitId, h.odorRisk, h.corrosionPotential)
  );
  const filteredEps = (summary?.hourlySimulationPoints || []).filter((e) =>
    matchesFilter(e.hour, e.timeLabel, e.criticalConduitId, e.pumpOperatingState)
  );

  // CSV Exporter for current table (strictly quoted fields, honors active filter)
  const handleExportCsv = () => {
    const rows: string[][] = [];
    if (activeTab === 'manholes') {
      rows.push([
        'ID', 'Label', 'Latitude', 'Longitude', 'RimElev(m)', 'InvertElev(m)',
        'Depth(m)', 'Diameter(mm)', 'Population', 'PeakFlow(L/s)', 'HGL(m)', 'Surcharged',
      ]);
      filteredManholes.forEach((m) => {
        rows.push([
          m.id, m.label, String(m.lat), String(m.lng), String(m.rimElevation),
          String(m.invertElevation), String(m.depth), String(m.diameterMm),
          String(m.population), String(m.peakSanitaryFlowLs ?? ''),
          String(m.waterElevationM ?? ''), String(m.isSurcharged ?? false),
        ]);
      });
    } else if (activeTab === 'conduits') {
      rows.push([
        'ID', 'Label', 'FromNode', 'ToNode', 'Length(m)', 'Diameter(mm)',
        'Material', 'Slope(%)', 'Qfull(L/s)', 'DesignQ(L/s)', 'Velocity(m/s)', 'Fullness(d/D)',
      ]);
      filteredConduits.forEach((c) => {
        rows.push([
          c.id, c.label, c.startNodeId, c.endNodeId, String(c.lengthM),
          String(c.diameterMm), c.material, (c.slopeMPerM * 100).toFixed(3),
          String(c.fullCapacityLs ?? ''), String(c.designFlowLs ?? ''),
          String(c.actualVelocityMs ?? ''), String(c.flowDepthRatio ?? ''),
        ]);
      });
    } else if (activeTab === 'pumps') {
      rows.push([
        'ID', 'Type', 'Label', 'Status', 'RimElev(m)', 'FloorElev(m)',
        'RatedFlow(L/s)', 'OperatingFlow(L/s)', 'Head(m)', 'Power(kW)', 'StorageVol(m3)',
      ]);
      filteredWetWells.forEach((w) => {
        rows.push([
          w.id, 'WetWell', w.label, 'SUMP', String(w.rimElevation), String(w.floorElevation),
          '', '', '', '', String(w.storageVolumeM3),
        ]);
      });
      filteredPumps.forEach((p) => {
        const opQ = p.status === 'ON' ? (p.operatingFlowLs ?? p.ratedDischargeLs) : 0;
        rows.push([
          p.id, 'Pump', p.label, p.status, '', '',
          String(p.ratedDischargeLs), String(opQ), String(p.dynamicHeadM),
          String(p.powerKw ?? 0), '',
        ]);
      });
    } else if (activeTab === 'forcemains') {
      rows.push([
        'ID', 'Label', 'FromNode', 'ToNode', 'Length(m)', 'Diameter(mm)',
        'Material', 'CFactor', 'Velocity(m/s)', 'FrictionLoss(m)',
      ]);
      filteredForceMains.forEach((fm) => {
        rows.push([
          fm.id, fm.label, fm.startNodeId, fm.endNodeId, String(fm.lengthM),
          String(fm.diameterMm), fm.material, String(fm.cFactor),
          String(fm.velocityMs ?? ''), String(fm.frictionHeadlossM ?? ''),
        ]);
      });
    } else if (activeTab === 'outfalls') {
      rows.push(['ID', 'Label', 'Latitude', 'Longitude', 'InvertElev(m)', 'WaterLevel(m)', 'Discharge(L/s)']);
      filteredOutfalls.forEach((o) => {
        rows.push([
          o.id, o.label, String(o.lat), String(o.lng), String(o.invertElevation),
          String(o.receivingWaterElevation), String(o.totalDischargeLs ?? ''),
        ]);
      });
    } else if (activeTab === 'sizing') {
      rows.push([
        'ConduitID', 'CurrentDia(mm)', 'RecommendedDia(mm)', 'CurrentSlope(%)',
        'RecommendedSlope(%)', 'CoverDepth(m)', 'DesignStatus', 'Note',
      ]);
      filteredSizing.forEach((s) => {
        rows.push([
          s.conduitId, String(s.currentDiameterMm), String(s.recommendedDiameterMm),
          String(s.currentSlopePercent), String(s.recommendedSlopePercent),
          String(s.coverDepthM), s.designStatus, s.designNote,
        ]);
      });
    } else if (activeTab === 'h2s') {
      rows.push([
        'ConduitID', 'BOD5(mg/L)', 'Temp(C)', 'ZFactor', 'SulfideRate(mg/L.hr)',
        'OdorRisk', 'CrownLoss(mm/yr)', 'CorrosionPotential',
      ]);
      filteredH2s.forEach((h) => {
        rows.push([
          h.conduitId, String(h.bod5MgL), String(h.temperatureC), String(h.zFactor),
          String(h.sulfideBuildupRateMgLHr), h.odorRisk, String(h.crownLossMmPerYear),
          h.corrosionPotential,
        ]);
      });
    } else if (activeTab === 'eps') {
      rows.push([
        'Hour', 'Time', 'Multiplier', 'TotalFlow(L/s)', 'CriticalConduit',
        'MaxCapacity(d/D)', 'WetWellLevel(m)', 'PumpState',
      ]);
      filteredEps.forEach((e) => {
        rows.push([
          String(e.hour), e.timeLabel, String(e.diurnalMultiplier), String(e.totalFlowLs),
          e.criticalConduitId, String(e.maxCapacityUtilization), String(e.wetWellWaterLevelM),
          e.pumpOperatingState,
        ]);
      });
    }

    const csv = rows.map((r) => r.map(csvCell).join(',')).join('\n') + '\n';
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Wastewater_${activeTab}_FlexTable.csv`;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      try {
        if (a.parentNode) a.parentNode.removeChild(a);
      } catch {}
      URL.revokeObjectURL(url);
    }, 10000);
  };

  return (
    <div className="h-72 bg-[#0d0d0d] border-t border-[#222] flex flex-col z-30 select-none shadow-2xl shrink-0">
      {/* FlexTable Header Bar */}
      <div className="px-4 py-2 border-b border-[#222] bg-[#141414] flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-1.5 text-white font-tech text-xs uppercase font-bold">
            <Table className="w-4 h-4 text-amber-500" />
            <span>Wastewater FlexTables</span>
          </div>

          {/* Table Tab Switcher */}
          <div className="flex items-center gap-1 bg-[#0a0a0a] p-0.5 rounded-lg border border-[#222] overflow-x-auto max-w-2xl">
            {(
              [
                ['manholes', `Manholes (${network.manholes.length})`],
                ['conduits', `Conduits (${network.conduits.length})`],
                ['pumps', `Pumps & Lift (${network.wetWells.length + network.pumps.length})`],
                ['forcemains', `Force Mains (${network.forceMains.length})`],
                ['outfalls', `Outfalls (${network.outfalls.length})`],
                ['sizing', `Pipe Sizing (${summary?.constraintDesignResults?.length || 0})`],
                ['h2s', `H2S Risk (${summary?.h2sCorrosionResults?.length || 0})`],
                ['eps', `24-Hr EPS (${summary?.hourlySimulationPoints?.length || 0}h)`],
              ] as const
            ).map(([tabId, label]) => (
              <button
                key={tabId}
                onClick={() => setActiveTab(tabId)}
                className={`px-2.5 py-1 rounded text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                  activeTab === tabId
                    ? 'bg-amber-500 text-[#0a0a0a] font-bold'
                    : 'text-[#888] hover:text-white'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {/* Search & Actions */}
        <div className="flex items-center gap-2">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-[#666] absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              placeholder="Filter elements..."
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              className="bg-[#0a0a0a] border border-[#222] rounded pl-8 pr-2 py-1 text-xs text-white placeholder:text-[#555] font-mono focus:outline-none focus:border-amber-500 w-36"
            />
          </div>

          {onExportExcel && (
            <button
              onClick={onExportExcel}
              className="flex items-center gap-1 px-2.5 py-1 rounded bg-[#1a1a1a] hover:bg-[#222] border border-[#333] text-emerald-400 text-xs font-semibold transition-colors cursor-pointer"
              title="Export complete calculation workbook (.xlsx)"
            >
              <FileSpreadsheet className="w-3.5 h-3.5" />
              <span className="hidden sm:inline font-tech text-[11px]">Export .XLSX</span>
            </button>
          )}

          <button
            onClick={handleExportCsv}
            className="flex items-center gap-1 px-2.5 py-1 rounded bg-[#1a1a1a] hover:bg-[#222] border border-[#333] text-amber-400 text-xs font-semibold transition-colors cursor-pointer"
            title="Export CSV"
          >
            <Download className="w-3.5 h-3.5" />
            <span className="hidden sm:inline font-tech text-[11px]">CSV</span>
          </button>

          <button
            onClick={onClose}
            className="p-1 rounded hover:bg-[#222] text-[#737373] hover:text-white transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Grid Content */}
      <div className="flex-1 overflow-auto font-mono text-xs">
        {/* 1. Manholes Table */}
        {activeTab === 'manholes' && (
          <table className="w-full text-left border-collapse min-w-[980px]">
            <thead className="bg-[#141414] sticky top-0 text-[#888] text-[11px] font-tech uppercase border-b border-[#222]">
              <tr>
                <th className="p-2 border-r border-[#222] w-20">ID</th>
                <th className="p-2 border-r border-[#222] w-36">Label</th>
                <th className="p-2 border-r border-[#222] w-24">Rim (m)</th>
                <th className="p-2 border-r border-[#222] w-24">Invert (m)</th>
                <th className="p-2 border-r border-[#222] w-20">Depth (m)</th>
                <th className="p-2 border-r border-[#222] w-20">Dia (mm)</th>
                <th className="p-2 border-r border-[#222] w-24">Pop (Cap)</th>
                <th className="p-2 border-r border-[#222] w-20">I&amp;I (L/s)</th>
                <th className="p-2 border-r border-[#222] w-24">Peak Q (L/s)</th>
                <th className="p-2 border-r border-[#222] w-24">HGL (m)</th>
                <th className="p-2 border-r border-[#222]">Status</th>
                <th className="p-2 text-center w-12">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1e1e1e] text-[11px]">
              {filteredManholes.map((m) => (
                <tr
                  key={m.id}
                  onClick={() => onSelectElement(m)}
                  className="hover:bg-[#1a1a1a] cursor-pointer transition-colors"
                >
                  <td className="p-2 font-bold text-amber-500 border-r border-[#1e1e1e]">{m.id}</td>
                  <td className="p-1 border-r border-[#1e1e1e]">
                    <input
                      type="text"
                      value={m.label}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => onUpdateElement({ ...m, label: e.target.value })}
                      className="w-full bg-[#0a0a0a] border border-[#222] rounded px-1.5 py-0.5 text-white"
                    />
                  </td>
                  <td className="p-1 border-r border-[#1e1e1e]">
                    <FlexNumInput
                      value={m.rimElevation}
                      step="0.1"
                      onCommit={(rim) =>
                        onUpdateElement({
                          ...m,
                          rimElevation: rim,
                          invertElevation: Math.round((rim - m.depth) * 100) / 100,
                        })
                      }
                    />
                  </td>
                  <td className="p-1 border-r border-[#1e1e1e]">
                    <FlexNumInput
                      value={m.invertElevation}
                      step="0.1"
                      onCommit={(inv) =>
                        onUpdateElement({
                          ...m,
                          invertElevation: inv,
                          depth: Math.max(0.5, Math.round((m.rimElevation - inv) * 100) / 100),
                        })
                      }
                    />
                  </td>
                  <td className="p-1 border-r border-[#1e1e1e]">
                    <FlexNumInput
                      value={m.depth}
                      step="0.1"
                      min={0.5}
                      onCommit={(d) =>
                        onUpdateElement({
                          ...m,
                          depth: d,
                          invertElevation: Math.round((m.rimElevation - d) * 100) / 100,
                        })
                      }
                    />
                  </td>
                  <td className="p-1 border-r border-[#1e1e1e]">
                    <FlexNumInput
                      value={m.diameterMm}
                      step="100"
                      min={300}
                      integer
                      onCommit={(dia) => onUpdateElement({ ...m, diameterMm: dia })}
                    />
                  </td>
                  <td className="p-1 border-r border-[#1e1e1e]">
                    <FlexNumInput
                      value={m.population}
                      step="50"
                      min={0}
                      integer
                      onCommit={(pop) => onUpdateElement({ ...m, population: pop })}
                    />
                  </td>
                  <td className="p-1 border-r border-[#1e1e1e]">
                    <FlexNumInput
                      value={m.inflowInfiltrationLs}
                      step="0.1"
                      min={0}
                      onCommit={(ii) => onUpdateElement({ ...m, inflowInfiltrationLs: ii })}
                    />
                  </td>
                  <td className="p-2 text-white font-bold border-r border-[#1e1e1e]">
                    {m.peakSanitaryFlowLs?.toFixed(2) ?? '-'}
                  </td>
                  <td className="p-2 text-white font-bold border-r border-[#1e1e1e]">
                    {m.waterElevationM?.toFixed(2) ?? '-'}
                  </td>
                  <td className="p-2 border-r border-[#1e1e1e]">
                    {m.isFlooding ? (
                      <span className="text-red-400 font-bold">SURFACE FLOOD</span>
                    ) : m.isSurcharged ? (
                      <span className="text-amber-400 font-bold">
                        Surcharged (+{m.surchargeDepthM?.toFixed(2)}m)
                      </span>
                    ) : (
                      <span className="text-emerald-400">Gravity Free-Flow</span>
                    )}
                  </td>
                  <td className="p-2 text-center">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteElement(m.id, 'manhole');
                      }}
                      className="text-[#666] hover:text-red-400 p-0.5 cursor-pointer"
                      title="Delete manhole"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {/* 2. Conduits Table */}
        {activeTab === 'conduits' && (
          <table className="w-full text-left border-collapse min-w-[1100px]">
            <thead className="bg-[#141414] sticky top-0 text-[#888] text-[11px] font-tech uppercase border-b border-[#222]">
              <tr>
                <th className="p-2 border-r border-[#222] w-20">ID</th>
                <th className="p-2 border-r border-[#222] w-28">From → To</th>
                <th className="p-2 border-r border-[#222] w-24">Length (m)</th>
                <th className="p-2 border-r border-[#222] w-24">Dia (mm)</th>
                <th className="p-2 border-r border-[#222] w-24">Material</th>
                <th className="p-2 border-r border-[#222] w-24">Up Inv (m)</th>
                <th className="p-2 border-r border-[#222] w-24">Dn Inv (m)</th>
                <th className="p-2 border-r border-[#222] w-20">Slope (%)</th>
                <th className="p-2 border-r border-[#222] w-24">Design Q (L/s)</th>
                <th className="p-2 border-r border-[#222] w-20">d/D</th>
                <th className="p-2 border-r border-[#222] w-20">Vel (m/s)</th>
                <th className="p-2 border-r border-[#222]">Compliance</th>
                <th className="p-2 text-center w-12">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1e1e1e] text-[11px]">
              {filteredConduits.map((c) => (
                <tr
                  key={c.id}
                  onClick={() => onSelectElement(c)}
                  className="hover:bg-[#1a1a1a] cursor-pointer transition-colors"
                >
                  <td className="p-2 font-bold text-amber-500 border-r border-[#1e1e1e]">{c.id}</td>
                  <td className="p-2 text-[#aaa] border-r border-[#1e1e1e]">
                    {c.startNodeId} → {c.endNodeId}
                  </td>
                  <td className="p-1 border-r border-[#1e1e1e]">
                    <FlexNumInput
                      value={c.lengthM}
                      step="1"
                      min={1}
                      onCommit={(len) => {
                        const slope = (c.upstreamInvertM - c.downstreamInvertM) / Math.max(1, len);
                        onUpdateElement({ ...c, lengthM: len, slopeMPerM: slope });
                      }}
                    />
                  </td>
                  <td className="p-1 border-r border-[#1e1e1e]">
                    <FlexNumInput
                      value={c.diameterMm}
                      step="25"
                      min={100}
                      integer
                      onCommit={(dia) => onUpdateElement({ ...c, diameterMm: dia })}
                    />
                  </td>
                  <td className="p-1 border-r border-[#1e1e1e]">
                    <select
                      value={c.material}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => {
                        const mat = e.target.value as typeof c.material;
                        const n = mat === 'PVC' || mat === 'HDPE' ? 0.010 : 0.013;
                        onUpdateElement({ ...c, material: mat, manningN: n });
                      }}
                      className="w-full bg-[#0a0a0a] border border-[#222] rounded px-1 py-0.5 text-white"
                    >
                      <option value="PVC">PVC</option>
                      <option value="HDPE">HDPE</option>
                      <option value="RCC">RCC</option>
                      <option value="DI">DI</option>
                      <option value="Clay">Clay</option>
                    </select>
                  </td>
                  <td className="p-1 border-r border-[#1e1e1e]">
                    <FlexNumInput
                      value={c.upstreamInvertM}
                      step="0.1"
                      onCommit={(up) => {
                        const slope = (up - c.downstreamInvertM) / Math.max(1, c.lengthM);
                        onUpdateElement({ ...c, upstreamInvertM: up, slopeMPerM: slope });
                      }}
                    />
                  </td>
                  <td className="p-1 border-r border-[#1e1e1e]">
                    <FlexNumInput
                      value={c.downstreamInvertM}
                      step="0.1"
                      onCommit={(dn) => {
                        const slope = (c.upstreamInvertM - dn) / Math.max(1, c.lengthM);
                        onUpdateElement({ ...c, downstreamInvertM: dn, slopeMPerM: slope });
                      }}
                    />
                  </td>
                  <td className="p-2 text-[#e5e7eb] border-r border-[#1e1e1e]">
                    {(c.slopeMPerM * 100).toFixed(3)}%
                  </td>
                  <td className="p-2 text-amber-400 font-bold border-r border-[#1e1e1e]">
                    {c.designFlowLs?.toFixed(2) ?? '-'}
                  </td>
                  <td className="p-2 font-bold border-r border-[#1e1e1e]">
                    <span
                      className={
                        (c.flowDepthRatio ?? 0) > 1.0
                          ? 'text-red-400'
                          : (c.flowDepthRatio ?? 0) > 0.75
                          ? 'text-amber-400'
                          : 'text-emerald-400'
                      }
                    >
                      {c.flowDepthRatio?.toFixed(2) ?? '-'}
                    </span>
                  </td>
                  <td className="p-2 text-white font-bold border-r border-[#1e1e1e]">
                    {c.actualVelocityMs?.toFixed(2) ?? '-'}
                  </td>
                  <td className="p-2 border-r border-[#1e1e1e]">
                    {c.isReverseSlope ? (
                      <span className="text-red-400 font-bold">REVERSE SLOPE</span>
                    ) : !c.selfCleansingOk ? (
                      <span className="text-amber-400">Sub-Cleansing</span>
                    ) : !c.scourVelocityOk ? (
                      <span className="text-red-400 font-bold">Scour (&gt; 3 m/s)</span>
                    ) : (
                      <span className="text-emerald-400">Compliant</span>
                    )}
                  </td>
                  <td className="p-2 text-center">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteElement(c.id, 'conduit');
                      }}
                      className="text-[#666] hover:text-red-400 p-0.5 cursor-pointer"
                      title="Delete conduit"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {/* 3. Pumps & Wet Wells Table */}
        {activeTab === 'pumps' && (
          <table className="w-full text-left border-collapse min-w-[920px]">
            <thead className="bg-[#141414] sticky top-0 text-[#888] text-[11px] font-tech uppercase border-b border-[#222]">
              <tr>
                <th className="p-2 border-r border-[#222]">ID</th>
                <th className="p-2 border-r border-[#222]">Type</th>
                <th className="p-2 border-r border-[#222]">Label</th>
                <th className="p-2 border-r border-[#222]">Pump Switch</th>
                <th className="p-2 border-r border-[#222]">Rim (m MSL)</th>
                <th className="p-2 border-r border-[#222]">Floor (m)</th>
                <th className="p-2 border-r border-[#222]">Rated Q / Vol</th>
                <th className="p-2 border-r border-[#222]">TDH (m)</th>
                <th className="p-2 border-r border-[#222]">Power (kW)</th>
                <th className="p-2 text-center w-12">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1e1e1e] text-[11px]">
              {filteredWetWells.map((w) => (
                <tr
                  key={w.id}
                  onClick={() => onSelectElement(w)}
                  className="hover:bg-[#1a1a1a] cursor-pointer"
                >
                  <td className="p-2 font-bold text-sky-400 border-r border-[#1e1e1e]">{w.id}</td>
                  <td className="p-2 text-[#aaa] border-r border-[#1e1e1e]">Wet Well</td>
                  <td className="p-1 border-r border-[#1e1e1e]">
                    <input
                      type="text"
                      value={w.label}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => onUpdateElement({ ...w, label: e.target.value })}
                      className="w-full bg-[#0a0a0a] border border-[#222] rounded px-1.5 py-0.5 text-white"
                    />
                  </td>
                  <td className="p-2 text-[#666] border-r border-[#1e1e1e] font-mono text-[10px]">—</td>
                  <td className="p-1 border-r border-[#1e1e1e]">
                    <FlexNumInput
                      value={w.rimElevation}
                      step="0.1"
                      onCommit={(rim) => onUpdateElement({ ...w, rimElevation: rim })}
                    />
                  </td>
                  <td className="p-1 border-r border-[#1e1e1e]">
                    <FlexNumInput
                      value={w.floorElevation}
                      step="0.1"
                      onCommit={(flr) => onUpdateElement({ ...w, floorElevation: flr })}
                    />
                  </td>
                  <td className="p-2 text-[#e5e7eb] border-r border-[#1e1e1e]">
                    {w.storageVolumeM3} m³ ({w.diameterM}m Dia)
                  </td>
                  <td className="p-2 text-[#888] border-r border-[#1e1e1e]">—</td>
                  <td className="p-2 text-[#888] border-r border-[#1e1e1e]">—</td>
                  <td className="p-2 text-center">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteElement(w.id, 'wet-well');
                      }}
                      className="text-[#666] hover:text-red-400 p-0.5 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </td>
                </tr>
              ))}
              {filteredPumps.map((p) => (
                <tr
                  key={p.id}
                  onClick={() => onSelectElement(p)}
                  className="hover:bg-[#1a1a1a] cursor-pointer"
                >
                  <td className="p-2 font-bold text-amber-500 border-r border-[#1e1e1e]">{p.id}</td>
                  <td className="p-2 text-[#aaa] border-r border-[#1e1e1e]">Lift Pump</td>
                  <td className="p-1 border-r border-[#1e1e1e]">
                    <input
                      type="text"
                      value={p.label}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => onUpdateElement({ ...p, label: e.target.value })}
                      className="w-full bg-[#0a0a0a] border border-[#222] rounded px-1.5 py-0.5 text-white"
                    />
                  </td>
                  <td className="p-2 border-r border-[#1e1e1e]" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      onClick={() =>
                        onUpdateElement({
                          ...p,
                          status: p.status === 'ON' ? 'OFF' : 'ON',
                        })
                      }
                      className={`px-2 py-0.5 rounded text-[10px] font-bold border transition-colors cursor-pointer ${
                        p.status === 'ON'
                          ? 'bg-emerald-500/20 text-emerald-400 border-emerald-500/40 hover:bg-emerald-500/30'
                          : 'bg-red-500/20 text-red-400 border-red-500/40 hover:bg-red-500/30'
                      }`}
                    >
                      {p.status === 'ON' ? 'RUNNING' : 'OFFLINE'}
                    </button>
                  </td>
                  <td className="p-2 text-[#888] border-r border-[#1e1e1e]">—</td>
                  <td className="p-2 text-[#888] border-r border-[#1e1e1e]">—</td>
                  <td className="p-1 border-r border-[#1e1e1e]">
                    <FlexNumInput
                      value={p.ratedDischargeLs}
                      step="5"
                      min={0}
                      onCommit={(q) => onUpdateElement({ ...p, ratedDischargeLs: q })}
                    />
                  </td>
                  <td className="p-1 border-r border-[#1e1e1e]">
                    <FlexNumInput
                      value={p.dynamicHeadM}
                      step="1"
                      min={0}
                      onCommit={(h) => onUpdateElement({ ...p, dynamicHeadM: h })}
                    />
                  </td>
                  <td className="p-2 text-amber-400 font-bold border-r border-[#1e1e1e]">
                    {(p.status === 'ON' ? p.powerKw ?? 0 : 0).toFixed(2)} kW
                  </td>
                  <td className="p-2 text-center">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteElement(p.id, 'pump');
                      }}
                      className="text-[#666] hover:text-red-400 p-0.5 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {/* 4. Outfalls Table */}
        {activeTab === 'outfalls' && (
          <table className="w-full text-left border-collapse min-w-[750px]">
            <thead className="bg-[#141414] sticky top-0 text-[#888] text-[11px] font-tech uppercase border-b border-[#222]">
              <tr>
                <th className="p-2 border-r border-[#222]">ID</th>
                <th className="p-2 border-r border-[#222]">Label</th>
                <th className="p-2 border-r border-[#222]">Latitude</th>
                <th className="p-2 border-r border-[#222]">Longitude</th>
                <th className="p-2 border-r border-[#222]">Invert (m)</th>
                <th className="p-2 border-r border-[#222]">Water Level (m)</th>
                <th className="p-2 border-r border-[#222]">Total Discharge (L/s)</th>
                <th className="p-2 text-center w-12">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1e1e1e] text-[11px]">
              {filteredOutfalls.map((o) => (
                <tr
                  key={o.id}
                  onClick={() => onSelectElement(o)}
                  className="hover:bg-[#1a1a1a] cursor-pointer"
                >
                  <td className="p-2 font-bold text-emerald-400 border-r border-[#1e1e1e]">{o.id}</td>
                  <td className="p-1 border-r border-[#1e1e1e]">
                    <input
                      type="text"
                      value={o.label}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => onUpdateElement({ ...o, label: e.target.value })}
                      className="w-full bg-[#0a0a0a] border border-[#222] rounded px-1.5 py-0.5 text-white"
                    />
                  </td>
                  <td className="p-2 text-[#aaa] border-r border-[#1e1e1e]">{o.lat.toFixed(6)}</td>
                  <td className="p-2 text-[#aaa] border-r border-[#1e1e1e]">{o.lng.toFixed(6)}</td>
                  <td className="p-1 border-r border-[#1e1e1e]">
                    <FlexNumInput
                      value={o.invertElevation}
                      step="0.1"
                      onCommit={(inv) => onUpdateElement({ ...o, invertElevation: inv })}
                    />
                  </td>
                  <td className="p-1 border-r border-[#1e1e1e]">
                    <FlexNumInput
                      value={o.receivingWaterElevation}
                      step="0.1"
                      onCommit={(twl) => onUpdateElement({ ...o, receivingWaterElevation: twl })}
                    />
                  </td>
                  <td className="p-2 text-emerald-400 font-bold border-r border-[#1e1e1e]">
                    {o.totalDischargeLs?.toFixed(2) ?? '-'}
                  </td>
                  <td className="p-2 text-center">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteElement(o.id, 'outfall');
                      }}
                      className="text-[#666] hover:text-red-400 p-0.5 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {/* 5. Force Mains Table */}
        {activeTab === 'forcemains' && (
          <table className="w-full text-left border-collapse min-w-[850px]">
            <thead className="bg-[#141414] sticky top-0 text-[#888] text-[11px] font-tech uppercase border-b border-[#222]">
              <tr>
                <th className="p-2 border-r border-[#222]">ID</th>
                <th className="p-2 border-r border-[#222]">Label</th>
                <th className="p-2 border-r border-[#222]">From Station</th>
                <th className="p-2 border-r border-[#222]">To Node</th>
                <th className="p-2 border-r border-[#222]">Diameter (mm)</th>
                <th className="p-2 border-r border-[#222]">Material</th>
                <th className="p-2 border-r border-[#222]">Length (m)</th>
                <th className="p-2 border-r border-[#222]">C-Factor</th>
                <th className="p-2 border-r border-[#222]">Velocity (m/s)</th>
                <th className="p-2 border-r border-[#222]">Headloss (m)</th>
                <th className="p-2 text-center w-12">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1e1e1e] text-[11px]">
              {filteredForceMains.map((fm) => (
                <tr
                  key={fm.id}
                  onClick={() => onSelectElement(fm)}
                  className="hover:bg-[#1a1a1a] cursor-pointer"
                >
                  <td className="p-2 font-bold text-sky-400 border-r border-[#1e1e1e]">{fm.id}</td>
                  <td className="p-1 border-r border-[#1e1e1e]">
                    <input
                      type="text"
                      value={fm.label}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => onUpdateElement({ ...fm, label: e.target.value })}
                      className="w-full bg-[#0a0a0a] border border-[#222] rounded px-1.5 py-0.5 text-white"
                    />
                  </td>
                  <td className="p-2 text-[#aaa] border-r border-[#1e1e1e]">{fm.startNodeId}</td>
                  <td className="p-2 text-[#aaa] border-r border-[#1e1e1e]">{fm.endNodeId}</td>
                  <td className="p-1 border-r border-[#1e1e1e]">
                    <FlexNumInput
                      value={fm.diameterMm}
                      step="25"
                      min={50}
                      integer
                      onCommit={(dia) => onUpdateElement({ ...fm, diameterMm: dia })}
                    />
                  </td>
                  <td className="p-1 border-r border-[#1e1e1e]">
                    <select
                      value={fm.material}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) =>
                        onUpdateElement({
                          ...fm,
                          material: e.target.value as typeof fm.material,
                        })
                      }
                      className="w-full bg-[#0a0a0a] border border-[#222] rounded px-1 py-0.5 text-white"
                    >
                      <option value="DI">DI</option>
                      <option value="HDPE">HDPE</option>
                      <option value="PVC">PVC</option>
                    </select>
                  </td>
                  <td className="p-1 border-r border-[#1e1e1e]">
                    <FlexNumInput
                      value={fm.lengthM}
                      step="5"
                      min={1}
                      onCommit={(len) => onUpdateElement({ ...fm, lengthM: len })}
                    />
                  </td>
                  <td className="p-1 border-r border-[#1e1e1e]">
                    <FlexNumInput
                      value={fm.cFactor}
                      step="5"
                      min={50}
                      integer
                      onCommit={(c) => onUpdateElement({ ...fm, cFactor: c })}
                    />
                  </td>
                  <td className="p-2 text-white font-mono border-r border-[#1e1e1e]">
                    {fm.velocityMs?.toFixed(2) ?? '-'}
                  </td>
                  <td className="p-2 text-amber-400 font-mono border-r border-[#1e1e1e]">
                    {fm.frictionHeadlossM?.toFixed(2) ?? '-'}
                  </td>
                  <td className="p-2 text-center">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteElement(fm.id, 'force-main');
                      }}
                      className="text-[#666] hover:text-red-400 p-0.5 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {/* 6. Pipe Sizing & Optimization Table */}
        {activeTab === 'sizing' && (
          <table className="w-full text-left border-collapse min-w-[750px]">
            <thead className="bg-[#141414] sticky top-0 text-[#888] text-[11px] font-tech uppercase border-b border-[#222]">
              <tr>
                <th className="p-2 border-r border-[#222]">Conduit ID</th>
                <th className="p-2 border-r border-[#222]">Current Diam (mm)</th>
                <th className="p-2 border-r border-[#222]">Optimized Diam (mm)</th>
                <th className="p-2 border-r border-[#222]">Slope (%)</th>
                <th className="p-2 border-r border-[#222]">Soil Cover (m)</th>
                <th className="p-2 border-r border-[#222]">Design Status</th>
                <th className="p-2">Engineering Recommendation</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1e1e1e] text-[11px]">
              {filteredSizing.map((s) => (
                <tr key={s.conduitId} className="hover:bg-[#1a1a1a]">
                  <td className="p-2 font-bold text-sky-400 border-r border-[#1e1e1e]">{s.conduitId}</td>
                  <td className="p-2 text-white border-r border-[#1e1e1e]">{s.currentDiameterMm} mm</td>
                  <td className="p-2 font-bold text-amber-400 border-r border-[#1e1e1e]">{s.recommendedDiameterMm} mm</td>
                  <td className="p-2 text-[#aaa] border-r border-[#1e1e1e]">{s.currentSlopePercent.toFixed(3)}%</td>
                  <td className="p-2 text-[#aaa] border-r border-[#1e1e1e]">{s.coverDepthM.toFixed(2)} m</td>
                  <td className="p-2 border-r border-[#1e1e1e]">
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                        s.designStatus === 'Optimal'
                          ? 'bg-emerald-500/20 text-emerald-400'
                          : s.designStatus.includes('Upsize')
                          ? 'bg-red-500/20 text-red-400'
                          : 'bg-amber-500/20 text-amber-400'
                      }`}
                    >
                      {s.designStatus}
                    </span>
                  </td>
                  <td className="p-2 text-[#bbb] font-mono text-[10px]">{s.designNote}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {/* 7. H2S Corrosion & Odor Table */}
        {activeTab === 'h2s' && (
          <table className="w-full text-left border-collapse min-w-[750px]">
            <thead className="bg-[#141414] sticky top-0 text-[#888] text-[11px] font-tech uppercase border-b border-[#222]">
              <tr>
                <th className="p-2 border-r border-[#222]">Conduit ID</th>
                <th className="p-2 border-r border-[#222]">BOD5 (mg/L)</th>
                <th className="p-2 border-r border-[#222]">Temp (°C)</th>
                <th className="p-2 border-r border-[#222]">Pomeroy Z-Factor</th>
                <th className="p-2 border-r border-[#222]">Sulfide Buildup (mg/L·hr)</th>
                <th className="p-2 border-r border-[#222]">Odor Potential</th>
                <th className="p-2 border-r border-[#222]">Crown Loss (mm/yr)</th>
                <th className="p-2">Corrosion Potential</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1e1e1e] text-[11px]">
              {filteredH2s.map((h) => (
                <tr key={h.conduitId} className="hover:bg-[#1a1a1a]">
                  <td className="p-2 font-bold text-sky-400 border-r border-[#1e1e1e]">{h.conduitId}</td>
                  <td className="p-2 text-[#aaa] border-r border-[#1e1e1e]">{h.bod5MgL} mg/L</td>
                  <td className="p-2 text-[#aaa] border-r border-[#1e1e1e]">{h.temperatureC}°C</td>
                  <td className="p-2 font-mono font-bold text-white border-r border-[#1e1e1e]">{h.zFactor}</td>
                  <td className="p-2 text-[#aaa] border-r border-[#1e1e1e]">{h.sulfideBuildupRateMgLHr.toFixed(3)}</td>
                  <td className="p-2 border-r border-[#1e1e1e]">{h.odorRisk}</td>
                  <td className="p-2 font-mono text-amber-400 border-r border-[#1e1e1e]">{h.crownLossMmPerYear.toFixed(2)} mm/yr</td>
                  <td className="p-2">
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                        h.corrosionPotential === 'Severe'
                          ? 'bg-red-500/20 text-red-400'
                          : h.corrosionPotential === 'Moderate'
                          ? 'bg-amber-500/20 text-amber-400'
                          : 'bg-emerald-500/20 text-emerald-400'
                      }`}
                    >
                      {h.corrosionPotential}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {/* 8. 24-Hour Diurnal EPS Table */}
        {activeTab === 'eps' && (
          <table className="w-full text-left border-collapse min-w-[750px]">
            <thead className="bg-[#141414] sticky top-0 text-[#888] text-[11px] font-tech uppercase border-b border-[#222]">
              <tr>
                <th className="p-2 border-r border-[#222]">Hour</th>
                <th className="p-2 border-r border-[#222]">Time</th>
                <th className="p-2 border-r border-[#222]">Multiplier</th>
                <th className="p-2 border-r border-[#222]">System Flow (L/s)</th>
                <th className="p-2 border-r border-[#222]">Critical Conduit</th>
                <th className="p-2 border-r border-[#222]">Peak d/D</th>
                <th className="p-2 border-r border-[#222]">Wet Well Water Level</th>
                <th className="p-2">Lift Pump Duty</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1e1e1e] text-[11px]">
              {filteredEps.map((e) => (
                <tr key={e.hour} className="hover:bg-[#1a1a1a]">
                  <td className="p-2 font-mono text-[#aaa] border-r border-[#1e1e1e]">{e.hour}</td>
                  <td className="p-2 font-bold text-white border-r border-[#1e1e1e]">{e.timeLabel}</td>
                  <td className="p-2 font-mono text-sky-400 border-r border-[#1e1e1e]">{e.diurnalMultiplier.toFixed(2)}x</td>
                  <td className="p-2 text-white font-mono border-r border-[#1e1e1e]">{e.totalFlowLs.toFixed(2)} L/s</td>
                  <td className="p-2 text-[#aaa] border-r border-[#1e1e1e]">{e.criticalConduitId}</td>
                  <td className="p-2 font-mono font-bold text-amber-400 border-r border-[#1e1e1e]">{e.maxCapacityUtilization.toFixed(2)}</td>
                  <td className="p-2 text-[#aaa] border-r border-[#1e1e1e]">{e.wetWellWaterLevelM.toFixed(2)} m MSL</td>
                  <td className="p-2">
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                        e.pumpOperatingState === 'ON'
                          ? 'bg-emerald-500/20 text-emerald-400'
                          : 'bg-zinc-800 text-[#888]'
                      }`}
                    >
                      {e.pumpOperatingState === 'ON' ? 'RUNNING' : 'OFFLINE'}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};
