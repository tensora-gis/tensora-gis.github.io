import React, { useState, useEffect } from 'react';
import {
  WastewaterNetworkElement,
  WastewaterManhole,
  WastewaterConduit,
  WastewaterWetWell,
  WastewaterPump,
  WastewaterForceMain,
  WastewaterOutfall,
  WastewaterSimulationSummary,
} from '../../types/wastewater';
import { sampleWastewaterGroundElevation } from '../../utils/wastewaterTerrainService';
import {
  X,
  Mountain,
  CircleDot,
  GitCommit,
  Waves,
  Database,
  ArrowRightCircle,
} from 'lucide-react';
import { PumpToolIcon } from '../common/PumpIcon';

interface WastewaterPropertyInspectorProps {
  element: WastewaterNetworkElement | null;
  summary?: WastewaterSimulationSummary | null;
  onClose: () => void;
  onUpdateElement: (updated: WastewaterNetworkElement) => void;
  onDeleteElement: (id: string, type: WastewaterNetworkElement['type']) => void;
}

function NumInput({
  value,
  step = 'any',
  min,
  max,
  integer = false,
  onCommit,
}: {
  value: number;
  step?: string | number;
  min?: number;
  max?: number;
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
    let val = parsed;
    if (min !== undefined) val = Math.max(min, val);
    if (max !== undefined) val = Math.min(max, val);
    onCommit(val);
    setText(String(val));
  };

  return (
    <input
      type="number"
      step={step}
      min={min}
      max={max}
      value={text}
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
      className="w-full bg-[#0a0a0a] border border-[#222] rounded px-2.5 py-1.5 text-white font-mono text-xs focus:outline-none focus:border-amber-500"
    />
  );
}

export const WastewaterPropertyInspector: React.FC<WastewaterPropertyInspectorProps> = ({
  element,
  summary,
  onClose,
  onUpdateElement,
  onDeleteElement,
}) => {
  if (!element) return null;

  const handleSampleDem = async () => {
    if ('lat' in element && 'lng' in element) {
      const elev = await sampleWastewaterGroundElevation(element.lat, element.lng);
      if (elev !== null) {
        const roundedRim = Math.round(elev * 10) / 10;
        if (element.type === 'manhole') {
          const m = element as WastewaterManhole;
          onUpdateElement({
            ...m,
            rimElevation: roundedRim,
            invertElevation: Math.round((roundedRim - m.depth) * 10) / 10,
          });
        } else if (element.type === 'wet-well') {
          const w = element as WastewaterWetWell;
          const depth = Math.max(2.0, w.rimElevation - w.floorElevation);
          const minOff = w.minWaterLevelM - w.floorElevation;
          const maxOff = w.maxWaterLevelM - w.floorElevation;
          const alarmOff = w.alarmLevelM - w.floorElevation;
          const newFloor = Math.round((roundedRim - depth) * 10) / 10;
          onUpdateElement({
            ...w,
            rimElevation: roundedRim,
            floorElevation: newFloor,
            minWaterLevelM: Math.round((newFloor + minOff) * 10) / 10,
            maxWaterLevelM: Math.round((newFloor + maxOff) * 10) / 10,
            alarmLevelM: Math.round((newFloor + alarmOff) * 10) / 10,
          });
        } else if (element.type === 'outfall') {
          const o = element as WastewaterOutfall;
          const twlOff = o.receivingWaterElevation - o.invertElevation;
          const inv = Math.round((roundedRim - 1.0) * 10) / 10;
          onUpdateElement({
            ...o,
            invertElevation: inv,
            receivingWaterElevation: Math.round((inv + twlOff) * 10) / 10,
          });
        }
      }
    }
  };

  return (
    <div className="w-80 bg-[#111] border-l border-[#222] flex flex-col h-full z-20 select-none shadow-2xl shrink-0 overflow-y-auto">
      {/* Header */}
      <div className="p-3 border-b border-[#222] flex items-center justify-between bg-[#141414]">
        <div className="flex items-center gap-2">
          <div className="w-6 h-6 rounded bg-[#1c1c1c] border border-[#262626] flex items-center justify-center text-amber-500">
            {element.type === 'manhole' && <CircleDot className="w-3.5 h-3.5" />}
            {element.type === 'conduit' && <GitCommit className="w-3.5 h-3.5" />}
            {element.type === 'wet-well' && <Database className="w-3.5 h-3.5" />}
            {element.type === 'pump' && <PumpToolIcon className="w-3.5 h-3.5" />}
            {element.type === 'force-main' && <ArrowRightCircle className="w-3.5 h-3.5" />}
            {element.type === 'outfall' && <Waves className="w-3.5 h-3.5" />}
          </div>
          <div className="flex flex-col">
            <span className="text-xs font-bold text-white font-tech uppercase tracking-wider">
              {element.type} Properties
            </span>
            <span className="text-[10px] text-[#737373] font-mono">{element.id}</span>
          </div>
        </div>
        <button
          onClick={onClose}
          className="p-1 rounded hover:bg-[#222] text-[#737373] hover:text-white transition-colors cursor-pointer"
          title="Close Inspector"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Property Fields */}
      <div className="p-4 space-y-3.5 text-xs">
        <div>
          <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
            Element Label / Tag
          </label>
          <input
            type="text"
            value={element.label || ''}
            onChange={(e) => onUpdateElement({ ...element, label: e.target.value })}
            className="w-full bg-[#0a0a0a] border border-[#222] rounded px-2.5 py-1.5 text-white font-mono text-xs focus:outline-none focus:border-amber-500"
          />
        </div>

        {/* --- MANHOLE --- */}
        {element.type === 'manhole' && (
          <>
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-[10px] uppercase font-tech text-[#737373]">
                  Rim Elevation (m MSL)
                </label>
                <button
                  type="button"
                  onClick={handleSampleDem}
                  className="text-[10px] text-amber-400 hover:text-amber-300 flex items-center gap-1 font-tech cursor-pointer"
                >
                  <Mountain className="w-3 h-3" />
                  <span>Sample DEM</span>
                </button>
              </div>
              <NumInput
                value={(element as WastewaterManhole).rimElevation}
                step="0.1"
                onCommit={(rim) => {
                  const m = element as WastewaterManhole;
                  onUpdateElement({
                    ...m,
                    rimElevation: rim,
                    invertElevation: Math.round((rim - m.depth) * 100) / 100,
                  });
                }}
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Depth (m)
                </label>
                <NumInput
                  value={(element as WastewaterManhole).depth}
                  step="0.1"
                  min={0.5}
                  onCommit={(depth) => {
                    const m = element as WastewaterManhole;
                    onUpdateElement({
                      ...m,
                      depth,
                      invertElevation: Math.round((m.rimElevation - depth) * 100) / 100,
                    });
                  }}
                />
              </div>
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Invert (m MSL)
                </label>
                <NumInput
                  value={(element as WastewaterManhole).invertElevation}
                  step="0.1"
                  onCommit={(inv) => {
                    const m = element as WastewaterManhole;
                    onUpdateElement({
                      ...m,
                      invertElevation: inv,
                      depth: Math.max(0.5, Math.round((m.rimElevation - inv) * 100) / 100),
                    });
                  }}
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Diameter (mm)
                </label>
                <NumInput
                  value={(element as WastewaterManhole).diameterMm}
                  step="100"
                  min={300}
                  integer
                  onCommit={(diameterMm) =>
                    onUpdateElement({ ...(element as WastewaterManhole), diameterMm })
                  }
                />
              </div>
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Population (Cap)
                </label>
                <NumInput
                  value={(element as WastewaterManhole).population}
                  step="50"
                  min={0}
                  integer
                  onCommit={(population) =>
                    onUpdateElement({ ...(element as WastewaterManhole), population })
                  }
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Per Capita (LPCD)
                </label>
                <NumInput
                  value={(element as WastewaterManhole).unitLoadingLpcd}
                  step="5"
                  min={0}
                  onCommit={(unitLoadingLpcd) =>
                    onUpdateElement({ ...(element as WastewaterManhole), unitLoadingLpcd })
                  }
                />
              </div>
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  I&amp;I Flow (L/s)
                </label>
                <NumInput
                  value={(element as WastewaterManhole).inflowInfiltrationLs}
                  step="0.1"
                  min={0}
                  onCommit={(inflowInfiltrationLs) =>
                    onUpdateElement({ ...(element as WastewaterManhole), inflowInfiltrationLs })
                  }
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Base ADWF Override (L/s)
                </label>
                <NumInput
                  value={(element as WastewaterManhole).baseDryWeatherFlowLs}
                  step="0.1"
                  min={0}
                  onCommit={(baseDryWeatherFlowLs) =>
                    onUpdateElement({ ...(element as WastewaterManhole), baseDryWeatherFlowLs })
                  }
                />
              </div>
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Peaking Formula
                </label>
                <select
                  value={(element as WastewaterManhole).peakingFormula}
                  onChange={(e) =>
                    onUpdateElement({
                      ...(element as WastewaterManhole),
                      peakingFormula: e.target.value as WastewaterManhole['peakingFormula'],
                    })
                  }
                  className="w-full bg-[#0a0a0a] border border-[#222] rounded px-2 py-1.5 text-white font-mono text-xs focus:outline-none focus:border-amber-500"
                >
                  <option value="harmon">Harmon</option>
                  <option value="babbitt">Babbitt</option>
                  <option value="ten-states">Ten-States</option>
                  <option value="constant">Constant</option>
                </select>
              </div>
            </div>

            {(element as WastewaterManhole).peakingFormula === 'constant' && (
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Custom Peaking Factor
                </label>
                <NumInput
                  value={(element as WastewaterManhole).customPeakingFactor ?? 2.5}
                  step="0.1"
                  min={1.0}
                  max={6.0}
                  onCommit={(customPeakingFactor) =>
                    onUpdateElement({ ...(element as WastewaterManhole), customPeakingFactor })
                  }
                />
              </div>
            )}

            {(element as WastewaterManhole).peakSanitaryFlowLs !== undefined && (
              <div className="mt-4 p-3 rounded-lg bg-[#0a0a0a] border border-[#222] space-y-1.5">
                <span className="text-[10px] font-tech font-bold uppercase tracking-wider text-amber-400">
                  Computed Hydraulic Results
                </span>
                <div className="flex justify-between text-xs text-[#a3a3a3]">
                  <span>Peak Sanitary Flow:</span>
                  <span className="text-white font-bold">
                    {(element as WastewaterManhole).peakSanitaryFlowLs?.toFixed(2)} L/s
                  </span>
                </div>
                <div className="flex justify-between text-xs text-[#a3a3a3]">
                  <span>HGL Water Elev:</span>
                  <span className="text-white font-bold">
                    {(element as WastewaterManhole).waterElevationM?.toFixed(2) ?? '-'} m MSL
                  </span>
                </div>
                <div className="flex justify-between text-xs text-[#a3a3a3]">
                  <span>Status:</span>
                  <span
                    className={
                      (element as WastewaterManhole).isFlooding
                        ? 'text-red-400 font-bold'
                        : (element as WastewaterManhole).isSurcharged
                        ? 'text-amber-400 font-bold'
                        : 'text-emerald-400 font-bold'
                    }
                  >
                    {(element as WastewaterManhole).isFlooding
                      ? 'SURFACE FLOOD'
                      : (element as WastewaterManhole).isSurcharged
                      ? 'SURCHARGED'
                      : 'FREE-FLOW'}
                  </span>
                </div>
                {(element as WastewaterManhole).hasDropConnection && (
                  <div className="flex justify-between text-xs text-[#a3a3a3]">
                    <span>Drop Structure:</span>
                    <span className="text-amber-400 font-bold font-mono">
                      {(element as WastewaterManhole).dropHeightM?.toFixed(2)}m Drop
                    </span>
                  </div>
                )}

                {(() => {
                  const ii = (summary?.inflowInfiltrationResults || []).find((i) => i.manholeId === element.id);
                  if (!ii) return null;
                  return (
                    <div className="pt-2 border-t border-[#1e1e1e] space-y-1">
                      <div className="flex justify-between text-xs text-[#a3a3a3]">
                        <span>GWI Infiltration:</span>
                        <span className="text-white font-bold">{ii.gwiFlowLs.toFixed(2)} L/s</span>
                      </div>
                      <div className="flex justify-between text-xs text-[#a3a3a3]">
                        <span>Wet/Dry Dilution:</span>
                        <span className="text-sky-400 font-bold">{ii.dilutionRatio.toFixed(1)}x</span>
                      </div>
                    </div>
                  );
                })()}
              </div>
            )}
          </>
        )}

        {/* --- CONDUIT --- */}
        {element.type === 'conduit' && (
          <>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Diameter (mm)
                </label>
                <NumInput
                  value={(element as WastewaterConduit).diameterMm}
                  step="25"
                  min={100}
                  integer
                  onCommit={(diameterMm) =>
                    onUpdateElement({ ...(element as WastewaterConduit), diameterMm })
                  }
                />
              </div>
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Material
                </label>
                <select
                  value={(element as WastewaterConduit).material}
                  onChange={(e) => {
                    const mat = e.target.value as WastewaterConduit['material'];
                    const n = mat === 'PVC' || mat === 'HDPE' ? 0.010 : 0.013;
                    onUpdateElement({
                      ...(element as WastewaterConduit),
                      material: mat,
                      manningN: n,
                    });
                  }}
                  className="w-full bg-[#0a0a0a] border border-[#222] rounded px-2.5 py-1.5 text-white font-mono text-xs focus:outline-none focus:border-amber-500"
                >
                  <option value="PVC">PVC</option>
                  <option value="HDPE">HDPE</option>
                  <option value="RCC">RCC</option>
                  <option value="DI">DI</option>
                  <option value="Clay">Clay</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Length (m)
                </label>
                <NumInput
                  value={(element as WastewaterConduit).lengthM}
                  step="1"
                  min={1}
                  onCommit={(len) => {
                    const c = element as WastewaterConduit;
                    const slope = (c.upstreamInvertM - c.downstreamInvertM) / Math.max(1, len);
                    onUpdateElement({ ...c, lengthM: len, slopeMPerM: slope });
                  }}
                />
              </div>
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Manning&apos;s n
                </label>
                <NumInput
                  value={(element as WastewaterConduit).manningN}
                  step="0.001"
                  min={0.005}
                  max={0.05}
                  onCommit={(manningN) =>
                    onUpdateElement({ ...(element as WastewaterConduit), manningN })
                  }
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Up Invert (m)
                </label>
                <NumInput
                  value={(element as WastewaterConduit).upstreamInvertM}
                  step="0.1"
                  onCommit={(up) => {
                    const c = element as WastewaterConduit;
                    const slope = (up - c.downstreamInvertM) / Math.max(1, c.lengthM);
                    onUpdateElement({ ...c, upstreamInvertM: up, slopeMPerM: slope });
                  }}
                />
              </div>
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Dn Invert (m)
                </label>
                <NumInput
                  value={(element as WastewaterConduit).downstreamInvertM}
                  step="0.1"
                  onCommit={(dn) => {
                    const c = element as WastewaterConduit;
                    const slope = (c.upstreamInvertM - dn) / Math.max(1, c.lengthM);
                    onUpdateElement({ ...c, downstreamInvertM: dn, slopeMPerM: slope });
                  }}
                />
              </div>
            </div>

            {(element as WastewaterConduit).designFlowLs !== undefined && (
              <div className="mt-4 p-3 rounded-lg bg-[#0a0a0a] border border-[#222] space-y-1.5">
                <span className="text-[10px] font-tech font-bold uppercase tracking-wider text-amber-400">
                  Computed Hydraulic Results
                </span>
                <div className="flex justify-between text-xs text-[#a3a3a3]">
                  <span>Bed Slope:</span>
                  <span className="text-white font-bold">
                    {(((element as WastewaterConduit).slopeMPerM || 0) * 100).toFixed(3)} %
                  </span>
                </div>
                <div className="flex justify-between text-xs text-[#a3a3a3]">
                  <span>Flow Q:</span>
                  <span className="text-amber-400 font-bold">
                    {(element as WastewaterConduit).designFlowLs?.toFixed(2)} L/s
                  </span>
                </div>
                <div className="flex justify-between text-xs text-[#a3a3a3]">
                  <span>Velocity:</span>
                  <span className="text-white font-bold">
                    {(element as WastewaterConduit).actualVelocityMs?.toFixed(2)} m/s
                  </span>
                </div>
                <div className="flex justify-between text-xs text-[#a3a3a3]">
                  <span>Fullness (d/D):</span>
                  <span
                    className={
                      ((element as WastewaterConduit).flowDepthRatio ?? 0) > 1.0
                        ? 'text-red-400 font-bold'
                        : 'text-emerald-400 font-bold'
                    }
                  >
                    {(element as WastewaterConduit).flowDepthRatio?.toFixed(2)}
                  </span>
                </div>
                <div className="flex justify-between text-xs text-[#a3a3a3]">
                  <span>Tractive Shear:</span>
                  <span
                    className={
                      ((element as WastewaterConduit).tractiveForcePa ?? 0) < 1.5
                        ? 'text-amber-400 font-bold'
                        : 'text-emerald-400 font-bold'
                    }
                  >
                    {((element as WastewaterConduit).tractiveForcePa ?? 0).toFixed(2)} Pa
                  </span>
                </div>
                {(element as WastewaterConduit).isDropInlet && (
                  <div className="flex justify-between text-xs text-[#a3a3a3]">
                    <span>Drop Outlet:</span>
                    <span className="text-amber-400 font-bold font-mono">
                      {((element as WastewaterConduit).dropHeightM ?? 0).toFixed(2)}m Drop
                    </span>
                  </div>
                )}

                {(() => {
                  const h2s = (summary?.h2sCorrosionResults || []).find((h) => h.conduitId === element.id);
                  const opt = (summary?.constraintDesignResults || []).find((o) => o.conduitId === element.id);
                  return (
                    <>
                      {h2s && (
                        <div className="pt-2 border-t border-[#1e1e1e] space-y-1">
                          <div className="flex justify-between text-xs text-[#a3a3a3]">
                            <span>H2S Risk:</span>
                            <span
                              className={
                                h2s.corrosionPotential === 'Severe'
                                  ? 'text-red-400 font-bold'
                                  : h2s.corrosionPotential === 'Moderate'
                                  ? 'text-amber-400 font-bold'
                                  : 'text-emerald-400 font-bold'
                              }
                            >
                              {h2s.corrosionPotential} (Z={h2s.zFactor})
                            </span>
                          </div>
                          <div className="flex justify-between text-xs text-[#a3a3a3]">
                            <span>Crown Loss:</span>
                            <span className="text-white font-mono">{h2s.crownLossMmPerYear.toFixed(2)} mm/yr</span>
                          </div>
                        </div>
                      )}
                      {opt && opt.designStatus !== 'Optimal' && (
                        <div className="pt-2 border-t border-[#1e1e1e] space-y-1">
                          <span className="text-[10px] uppercase font-tech text-amber-400 font-bold">Optimization Alert:</span>
                          <p className="text-[10px] text-[#bbb] font-mono leading-tight">{opt.designNote}</p>
                        </div>
                      )}
                    </>
                  );
                })()}
              </div>
            )}
          </>
        )}

        {/* --- WET WELL --- */}
        {element.type === 'wet-well' && (
          <>
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-[10px] uppercase font-tech text-[#737373]">
                  Rim Elevation (m MSL)
                </label>
                <button
                  type="button"
                  onClick={handleSampleDem}
                  className="text-[10px] text-amber-400 hover:text-amber-300 flex items-center gap-1 font-tech cursor-pointer"
                >
                  <Mountain className="w-3 h-3" />
                  <span>Sample DEM</span>
                </button>
              </div>
              <NumInput
                value={(element as WastewaterWetWell).rimElevation}
                step="0.1"
                onCommit={(rimElevation) =>
                  onUpdateElement({ ...(element as WastewaterWetWell), rimElevation })
                }
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Floor Elev (m)
                </label>
                <NumInput
                  value={(element as WastewaterWetWell).floorElevation}
                  step="0.1"
                  onCommit={(floorElevation) =>
                    onUpdateElement({ ...(element as WastewaterWetWell), floorElevation })
                  }
                />
              </div>
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Diameter (m)
                </label>
                <NumInput
                  value={(element as WastewaterWetWell).diameterM}
                  step="0.5"
                  min={1.0}
                  onCommit={(diameterM) =>
                    onUpdateElement({ ...(element as WastewaterWetWell), diameterM })
                  }
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Min Level (m)
                </label>
                <NumInput
                  value={(element as WastewaterWetWell).minWaterLevelM}
                  step="0.1"
                  onCommit={(minWaterLevelM) =>
                    onUpdateElement({ ...(element as WastewaterWetWell), minWaterLevelM })
                  }
                />
              </div>
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Duty Start Level (m)
                </label>
                <NumInput
                  value={(element as WastewaterWetWell).maxWaterLevelM}
                  step="0.1"
                  onCommit={(maxWaterLevelM) =>
                    onUpdateElement({ ...(element as WastewaterWetWell), maxWaterLevelM })
                  }
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Alarm Level (m)
                </label>
                <NumInput
                  value={(element as WastewaterWetWell).alarmLevelM}
                  step="0.1"
                  onCommit={(alarmLevelM) =>
                    onUpdateElement({ ...(element as WastewaterWetWell), alarmLevelM })
                  }
                />
              </div>
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Volume (m³)
                </label>
                <NumInput
                  value={(element as WastewaterWetWell).storageVolumeM3}
                  step="5"
                  min={1}
                  onCommit={(storageVolumeM3) =>
                    onUpdateElement({ ...(element as WastewaterWetWell), storageVolumeM3 })
                  }
                />
              </div>
            </div>
          </>
        )}

        {/* --- PUMP --- */}
        {element.type === 'pump' && (
          <>
            <div>
              <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1.5">
                Pump Operational Switch
              </label>
              <button
                type="button"
                onClick={() =>
                  onUpdateElement({
                    ...element,
                    status: (element as WastewaterPump).status === 'ON' ? 'OFF' : 'ON',
                  })
                }
                className={`w-full flex items-center justify-between px-3 py-2 rounded-lg border text-xs font-bold transition-all cursor-pointer ${
                  (element as WastewaterPump).status === 'ON'
                    ? 'bg-emerald-500/15 border-emerald-500/50 text-emerald-400 shadow-[0_0_12px_rgba(16,185,129,0.15)]'
                    : 'bg-red-500/10 border-red-500/40 text-red-400'
                }`}
              >
                <div className="flex items-center gap-2">
                  <span
                    className={`w-2.5 h-2.5 rounded-full ${
                      (element as WastewaterPump).status === 'ON'
                        ? 'bg-emerald-400 shadow-[0_0_8px_#34d399] animate-pulse'
                        : 'bg-red-500'
                    }`}
                  />
                  <span>
                    {(element as WastewaterPump).status === 'ON' ? 'RUNNING (ONLINE)' : 'STOPPED (OFFLINE)'}
                  </span>
                </div>
                <span className="text-[10px] uppercase font-mono px-1.5 py-0.5 rounded bg-[#111] border border-[#222]">
                  {(element as WastewaterPump).status === 'ON' ? 'Switch OFF' : 'Switch ON'}
                </span>
              </button>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Rated Q (L/s)
                </label>
                <NumInput
                  value={(element as WastewaterPump).ratedDischargeLs}
                  step="5"
                  min={0}
                  onCommit={(ratedDischargeLs) =>
                    onUpdateElement({ ...(element as WastewaterPump), ratedDischargeLs })
                  }
                />
              </div>
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Head TDH (m)
                </label>
                <NumInput
                  value={(element as WastewaterPump).dynamicHeadM}
                  step="1"
                  min={0}
                  onCommit={(dynamicHeadM) =>
                    onUpdateElement({ ...(element as WastewaterPump), dynamicHeadM })
                  }
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Efficiency (%)
                </label>
                <NumInput
                  value={(element as WastewaterPump).efficiencyPercent}
                  step="1"
                  min={10}
                  max={98}
                  onCommit={(efficiencyPercent) =>
                    onUpdateElement({ ...(element as WastewaterPump), efficiencyPercent })
                  }
                />
              </div>
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  VFD Speed Ratio
                </label>
                <NumInput
                  value={(element as WastewaterPump).vfdSpeedRatio ?? 1.0}
                  step="0.05"
                  min={0.5}
                  max={1.2}
                  onCommit={(vfdSpeedRatio) =>
                    onUpdateElement({ ...(element as WastewaterPump), vfdSpeedRatio })
                  }
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Shutoff Head (m)
                </label>
                <NumInput
                  value={
                    (element as WastewaterPump).shutoffHeadM ??
                    Math.round((element as WastewaterPump).dynamicHeadM * 1.33 * 10) / 10
                  }
                  step="1"
                  min={0}
                  onCommit={(shutoffHeadM) =>
                    onUpdateElement({ ...(element as WastewaterPump), shutoffHeadM })
                  }
                />
              </div>
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Runout Qmax (L/s)
                </label>
                <NumInput
                  value={
                    (element as WastewaterPump).maxFlowLs ??
                    Math.round((element as WastewaterPump).ratedDischargeLs * 1.8 * 10) / 10
                  }
                  step="5"
                  min={0}
                  onCommit={(maxFlowLs) =>
                    onUpdateElement({ ...(element as WastewaterPump), maxFlowLs })
                  }
                />
              </div>
            </div>

            {(() => {
              const p = element as WastewaterPump;
              const isOn = p.status === 'ON';
              const opQ = isOn ? (p.operatingFlowLs ?? p.ratedDischargeLs) : 0;
              const opH = isOn ? (p.operatingHeadM ?? p.dynamicHeadM) : 0;
              const kw = isOn ? (p.powerKw ?? 0) : 0;
              return (
                <div className="p-3 rounded-lg bg-[#0a0a0a] border border-[#222] space-y-1.5 text-xs text-[#a3a3a3]">
                  <div className="flex justify-between">
                    <span>Motor Power:</span>
                    <span className="text-amber-400 font-bold">{kw.toFixed(2)} kW</span>
                  </div>
                  <div className="flex justify-between">
                    <span>Operating Duty Flow:</span>
                    <span className={`font-bold font-mono ${isOn ? 'text-emerald-400' : 'text-[#666]'}`}>
                      {opQ.toFixed(1)} L/s
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span>Operating Duty Head:</span>
                    <span className={`font-bold font-mono ${isOn ? 'text-emerald-400' : 'text-[#666]'}`}>
                      {opH.toFixed(1)} m
                    </span>
                  </div>
                </div>
              );
            })()}
          </>
        )}

        {/* --- FORCE MAIN --- */}
        {element.type === 'force-main' && (
          <>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Diameter (mm)
                </label>
                <NumInput
                  value={(element as WastewaterForceMain).diameterMm}
                  step="25"
                  min={50}
                  integer
                  onCommit={(diameterMm) =>
                    onUpdateElement({ ...(element as WastewaterForceMain), diameterMm })
                  }
                />
              </div>
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Material
                </label>
                <select
                  value={(element as WastewaterForceMain).material}
                  onChange={(e) =>
                    onUpdateElement({
                      ...(element as WastewaterForceMain),
                      material: e.target.value as WastewaterForceMain['material'],
                    })
                  }
                  className="w-full bg-[#0a0a0a] border border-[#222] rounded px-2.5 py-1.5 text-white font-mono text-xs focus:outline-none focus:border-amber-500"
                >
                  <option value="DI">DI</option>
                  <option value="HDPE">HDPE</option>
                  <option value="PVC">PVC</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Length (m)
                </label>
                <NumInput
                  value={(element as WastewaterForceMain).lengthM}
                  step="5"
                  min={1}
                  onCommit={(lengthM) =>
                    onUpdateElement({ ...(element as WastewaterForceMain), lengthM })
                  }
                />
              </div>
              <div>
                <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                  Hazen-Williams C
                </label>
                <NumInput
                  value={(element as WastewaterForceMain).cFactor}
                  step="5"
                  min={50}
                  integer
                  onCommit={(cFactor) =>
                    onUpdateElement({ ...(element as WastewaterForceMain), cFactor })
                  }
                />
              </div>
            </div>

            {(element as WastewaterForceMain).velocityMs !== undefined && (
              <div className="p-3 rounded-lg bg-[#0a0a0a] border border-[#222] space-y-1.5 text-xs text-[#a3a3a3]">
                <span className="text-[10px] font-tech font-bold uppercase tracking-wider text-purple-400">
                  Pressurized Hydraulics
                </span>
                <div className="flex justify-between">
                  <span>Velocity:</span>
                  <span className="text-white font-bold">
                    {(element as WastewaterForceMain).velocityMs?.toFixed(2)} m/s
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>Friction Headloss:</span>
                  <span className="text-amber-400 font-bold">
                    {(element as WastewaterForceMain).frictionHeadlossM?.toFixed(2)} m
                  </span>
                </div>
              </div>
            )}
          </>
        )}

        {/* --- OUTFALL --- */}
        {element.type === 'outfall' && (
          <>
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-[10px] uppercase font-tech text-[#737373]">
                  Invert Elev (m MSL)
                </label>
                <button
                  type="button"
                  onClick={handleSampleDem}
                  className="text-[10px] text-amber-400 hover:text-amber-300 flex items-center gap-1 font-tech cursor-pointer"
                >
                  <Mountain className="w-3 h-3" />
                  <span>Sample DEM</span>
                </button>
              </div>
              <NumInput
                value={(element as WastewaterOutfall).invertElevation}
                step="0.1"
                onCommit={(invertElevation) =>
                  onUpdateElement({ ...(element as WastewaterOutfall), invertElevation })
                }
              />
            </div>
            <div>
              <label className="block text-[10px] uppercase font-tech text-[#737373] mb-1">
                Receiving Water (m MSL)
              </label>
              <NumInput
                value={(element as WastewaterOutfall).receivingWaterElevation}
                step="0.1"
                onCommit={(receivingWaterElevation) =>
                  onUpdateElement({ ...(element as WastewaterOutfall), receivingWaterElevation })
                }
              />
            </div>
          </>
        )}

        <div className="pt-4 border-t border-[#222]">
          <button
            type="button"
            onClick={() => onDeleteElement(element.id, element.type)}
            className="w-full py-1.5 rounded bg-red-500/10 hover:bg-red-500/20 border border-red-500/30 text-red-400 text-xs font-bold transition-colors cursor-pointer"
          >
            Delete Element
          </button>
        </div>
      </div>
    </div>
  );
};
