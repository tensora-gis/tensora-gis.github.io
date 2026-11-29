import React, { useMemo, useState, useEffect } from 'react';
import {
  WastewaterNetwork,
  WastewaterManhole,
  WastewaterOutfall,
  WastewaterWetWell,
  WastewaterSimulationSummary,
} from '../../types/wastewater';
import { calculateWastewaterDistanceM } from '../../utils/wastewaterTerrainService';
import { X, TrendingUp, Play, Pause, RotateCcw, ShieldAlert, Waves } from 'lucide-react';

interface WastewaterProfileViewerProps {
  network: WastewaterNetwork;
  summary?: WastewaterSimulationSummary | null;
  selectedRouteNodeIds: string[];
  onClose: () => void;
}

interface ProfileStationPoint {
  id: string;
  label: string;
  nodeType: 'manhole' | 'wet-well' | 'outfall';
  distanceM: number;
  rimElevation: number | null;
  invertElevation: number;
  shaftBottomElevation: number;
  crownElevation: number | null;
  waterElevation: number;
  dynamicHglElevation: number;
  flowDepthRatio?: number;
  hasDrop?: boolean;
  dropHeightM?: number;
}

interface ProfilePipeSegment {
  key: string;
  kind: 'conduit' | 'force-main' | 'pump';
  x1Dist: number;
  x2Dist: number;
  upInvert: number;
  dnInvert: number;
  upCrown: number;
  dnCrown: number;
  diameterMm: number;
}

export const WastewaterProfileViewer: React.FC<WastewaterProfileViewerProps> = ({
  network,
  summary,
  selectedRouteNodeIds,
  onClose,
}) => {
  const dwTimeSeries = useMemo(() => {
    if (
      summary?.routingMethod === 'DYNAMICWAVE' &&
      summary.dynamicWaveSimulationResult?.timeSeries &&
      summary.dynamicWaveSimulationResult.timeSeries.length > 0
    ) {
      return summary.dynamicWaveSimulationResult.timeSeries;
    }
    return null;
  }, [summary]);

  const hasDynamicSeries = Boolean(dwTimeSeries && dwTimeSeries.length > 0);
  const [seriesIndex, setSeriesIndex] = useState<number>(0);
  const [isAnimatingWave, setIsAnimatingWave] = useState<boolean>(false);

  // Stop animation or clamp slider index if network/summary changes
  useEffect(() => {
    if (!dwTimeSeries || dwTimeSeries.length === 0) {
      setIsAnimatingWave(false);
      setSeriesIndex(0);
    } else if (seriesIndex >= dwTimeSeries.length) {
      setSeriesIndex(dwTimeSeries.length - 1);
    }
  }, [dwTimeSeries, seriesIndex]);

  useEffect(() => {
    if (!isAnimatingWave || !dwTimeSeries || dwTimeSeries.length <= 1) return;
    const interval = setInterval(() => {
      setSeriesIndex((prev) => (prev + 1 >= dwTimeSeries.length ? 0 : prev + 1));
    }, 180);
    return () => clearInterval(interval);
  }, [isAnimatingWave, dwTimeSeries]);

  const clampedIdx = dwTimeSeries
    ? Math.min(Math.max(0, seriesIndex), dwTimeSeries.length - 1)
    : 0;
  const activeTimePoint = dwTimeSeries ? dwTimeSeries[clampedIdx] : null;

  const { points, segments } = useMemo(() => {
    const getNode = (id: string) => {
      return (
        network.manholes.find((m) => m.id === id) ||
        network.wetWells.find((w) => w.id === id) ||
        network.outfalls.find((o) => o.id === id)
      );
    };

    const validNodes = selectedRouteNodeIds
      .map((id) => getNode(id))
      .filter((n): n is NonNullable<typeof n> => Boolean(n));

    if (validNodes.length < 2) {
      return { points: null as ProfileStationPoint[] | null, segments: [] as ProfilePipeSegment[] };
    }

    const builtPoints: ProfileStationPoint[] = [];
    const builtSegments: ProfilePipeSegment[] = [];
    let cumulativeDist = 0;

    for (let i = 0; i < validNodes.length; i++) {
      const node = validNodes[i];

      if (i > 0) {
        const prevNode = validNodes[i - 1];
        const conduit = network.conduits.find(
          (c) =>
            (c.startNodeId === prevNode.id && c.endNodeId === node.id) ||
            (c.startNodeId === node.id && c.endNodeId === prevNode.id)
        );
        const forceMain =
          !conduit && network.forceMains
            ? network.forceMains.find(
                (fm) =>
                  (fm.startNodeId === prevNode.id && fm.endNodeId === node.id) ||
                  (fm.startNodeId === node.id && fm.endNodeId === prevNode.id)
              )
            : undefined;
        const dist = conduit
          ? conduit.lengthM
          : forceMain
          ? forceMain.lengthM
          : calculateWastewaterDistanceM(prevNode.lat, prevNode.lng, node.lat, node.lng);

        cumulativeDist += Math.max(5, Math.round(dist * 10) / 10);
      }

      const distRounded = Math.round(cumulativeDist * 10) / 10;
      const isWetWell = node.type === 'wet-well';
      const isOutfall = node.type === 'outfall';

      const rim: number | null =
        'rimElevation' in node ? node.rimElevation : null;
      const inv =
        'invertElevation' in node
          ? node.invertElevation
          : isWetWell
          ? (node as WastewaterWetWell).floorElevation
          : 0;
      const hgl =
        node.type === 'manhole'
          ? (node as WastewaterManhole).waterElevationM ?? inv
          : isOutfall
          ? Math.max(
              (node as WastewaterOutfall).invertElevation,
              (node as WastewaterOutfall).receivingWaterElevation
            )
          : (node as WastewaterWetWell).maxWaterLevelM;

      // Dynamic Wave HGL(t) directly from real solver timeSeries (no synthetic wave!)
      const seriesHgl =
        activeTimePoint && activeTimePoint.manholeHglMap[node.id] !== undefined
          ? activeTimePoint.manholeHglMap[node.id]
          : hgl;

      const hasDrop =
        node.type === 'manhole' ? Boolean((node as WastewaterManhole).hasDropConnection) : false;
      const dropHeight =
        node.type === 'manhole' ? (node as WastewaterManhole).dropHeightM || 0 : 0;

      builtPoints.push({
        id: node.id,
        label: node.label,
        nodeType: node.type,
        distanceM: distRounded,
        rimElevation: rim,
        invertElevation: inv,
        shaftBottomElevation: inv,
        crownElevation: null,
        waterElevation: Math.max(inv, hgl),
        dynamicHglElevation: Math.max(inv, seriesHgl),
        hasDrop,
        dropHeightM: dropHeight,
      });
    }

    // Build discrete pipe segments between consecutive stations so drop steps & diameter transitions render accurately
    for (let i = 0; i < builtPoints.length - 1; i++) {
      const p1 = builtPoints[i];
      const p2 = builtPoints[i + 1];

      const conduit = network.conduits.find(
        (c) =>
          (c.startNodeId === p1.id && c.endNodeId === p2.id) ||
          (c.startNodeId === p2.id && c.endNodeId === p1.id)
      );
      if (conduit) {
        const sameDir = conduit.startNodeId === p1.id;
        const upInvert = sameDir ? conduit.upstreamInvertM : conduit.downstreamInvertM;
        const dnInvert = sameDir ? conduit.downstreamInvertM : conduit.upstreamInvertM;
        const diaM = conduit.diameterMm / 1000;
        const upCrown = upInvert + diaM;
        const dnCrown = dnInvert + diaM;

        builtSegments.push({
          key: `seg-${conduit.id}`,
          kind: 'conduit',
          x1Dist: p1.distanceM,
          x2Dist: p2.distanceM,
          upInvert,
          dnInvert,
          upCrown,
          dnCrown,
          diameterMm: conduit.diameterMm,
        });

        p1.shaftBottomElevation = Math.min(p1.shaftBottomElevation, upInvert);
        p2.shaftBottomElevation = Math.min(p2.shaftBottomElevation, dnInvert);
        p1.crownElevation = p1.crownElevation === null ? upCrown : Math.max(p1.crownElevation, upCrown);
        p2.crownElevation = p2.crownElevation === null ? dnCrown : Math.max(p2.crownElevation, dnCrown);
        p1.flowDepthRatio = p1.flowDepthRatio ?? conduit.flowDepthRatio;
        continue;
      }

      const fm = (network.forceMains || []).find(
        (f) =>
          (f.startNodeId === p1.id && f.endNodeId === p2.id) ||
          (f.startNodeId === p2.id && f.endNodeId === p1.id)
      );
      if (fm) {
        const diaM = fm.diameterMm / 1000;
        const upInvert = p1.invertElevation;
        const dnInvert = p2.invertElevation;
        const upCrown = upInvert + diaM;
        const dnCrown = dnInvert + diaM;
        builtSegments.push({
          key: `seg-${fm.id}`,
          kind: 'force-main',
          x1Dist: p1.distanceM,
          x2Dist: p2.distanceM,
          upInvert,
          dnInvert,
          upCrown,
          dnCrown,
          diameterMm: fm.diameterMm,
        });
        p1.crownElevation = p1.crownElevation === null ? upCrown : Math.max(p1.crownElevation, upCrown);
        p2.crownElevation = p2.crownElevation === null ? dnCrown : Math.max(p2.crownElevation, dnCrown);
        continue;
      }

      const pump = (network.pumps || []).find(
        (p) =>
          (p.startNodeId === p1.id && p.endNodeId === p2.id) ||
          (p.startNodeId === p2.id && p.endNodeId === p1.id)
      );
      if (pump) {
        builtSegments.push({
          key: `seg-${pump.id}`,
          kind: 'pump',
          x1Dist: p1.distanceM,
          x2Dist: p2.distanceM,
          upInvert: p1.invertElevation,
          dnInvert: p2.invertElevation,
          upCrown: p1.invertElevation + 0.25,
          dnCrown: p2.invertElevation + 0.25,
          diameterMm: 250,
        });
      }
    }

    return {
      points: builtPoints.length >= 2 ? builtPoints : null,
      segments: builtSegments,
    };
  }, [network, selectedRouteNodeIds, activeTimePoint]);

  if (!points) {
    return (
      <div className="h-64 bg-[#111] border-t border-[#222] p-4 flex flex-col justify-between select-none">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-white font-tech text-xs uppercase font-bold">
            <TrendingUp className="w-4 h-4 text-amber-500" />
            <span>Longitudinal Sewer Hydraulic Profile</span>
          </div>
          <button onClick={onClose} className="p-1 text-[#737373] hover:text-white cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="flex-1 flex flex-col items-center justify-center text-center">
          <p className="text-xs text-[#888] mb-1 font-mono">
            Select 2 connected nodes using the Profile Route tool on the toolbar to trace and plot the sewer longitudinal profile.
          </p>
        </div>
      </div>
    );
  }

  // SVG coordinate layout (rendered with preserved aspect ratio so labels are undistorted)
  const padding = { left: 65, right: 40, top: 24, bottom: 42 };
  const width = 920;
  const height = 220;

  const totalDist = points[points.length - 1].distanceM;
  const allElevations: number[] = [];
  points.forEach((p) => {
    if (p.rimElevation !== null) allElevations.push(p.rimElevation);
    allElevations.push(p.invertElevation, p.shaftBottomElevation, p.waterElevation, p.dynamicHglElevation);
    if (p.crownElevation !== null) allElevations.push(p.crownElevation);
  });
  segments.forEach((s) => {
    allElevations.push(s.upInvert, s.dnInvert, s.upCrown, s.dnCrown);
  });

  const minElev = Math.floor(Math.min(...allElevations) - 1.5);
  const maxElev = Math.ceil(Math.max(...allElevations) + 1.5);

  const getX = (dist: number) =>
    padding.left + (dist / Math.max(1, totalDist)) * (width - padding.left - padding.right);

  const getY = (elev: number) =>
    height -
    padding.bottom -
    ((elev - minElev) / Math.max(1, maxElev - minElev)) * (height - padding.top - padding.bottom);

  // Build ground terrain segments ONLY across stations with real rimElevations
  const groundSegments: { x1: number; y1: number; x2: number; y2: number; key: string }[] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    if (a.rimElevation !== null && b.rimElevation !== null) {
      groundSegments.push({
        key: `gnd-${a.id}-${b.id}`,
        x1: getX(a.distanceM),
        y1: getY(a.rimElevation),
        x2: getX(b.distanceM),
        y2: getY(b.rimElevation),
      });
    }
  }

  const hglPath = points.reduce(
    (acc, p, idx) => `${acc} ${idx === 0 ? 'M' : 'L'} ${getX(p.distanceM)} ${getY(p.waterElevation)}`,
    ''
  );

  const dynamicHglPath = points.reduce(
    (acc, p, idx) => `${acc} ${idx === 0 ? 'M' : 'L'} ${getX(p.distanceM)} ${getY(p.dynamicHglElevation)}`,
    ''
  );

  const hasFlooding = points.some(
    (p) => p.rimElevation !== null && p.dynamicHglElevation >= p.rimElevation - 1e-4
  );
  const hasSurcharge = points.some(
    (p) =>
      (p.crownElevation !== null && p.dynamicHglElevation > p.crownElevation + 1e-3) ||
      (p.flowDepthRatio ?? 0) > 1.0
  );

  const yTicks: number[] = [];
  const elevStep = Math.max(1, Math.round((maxElev - minElev) / 5));
  for (let e = minElev; e <= maxElev; e += elevStep) {
    yTicks.push(e);
  }

  return (
    <div className="h-72 bg-[#0d0d0d] border-t border-[#222] flex flex-col z-30 select-none shadow-2xl shrink-0">
      {/* Profile Header */}
      <div className="px-4 py-2 border-b border-[#222] bg-[#141414] flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-1.5 text-white font-tech text-xs uppercase font-bold">
            <TrendingUp className="w-4 h-4 text-amber-500" />
            <span>Longitudinal Sewer Hydraulic Profile</span>
          </div>

          <div className="hidden lg:flex items-center gap-4 text-xs font-mono">
            <div className="flex items-center gap-1.5">
              <span className="w-3 h-0.5 bg-[#10b981]" />
              <span className="text-[#a3a3a3] text-[11px]">Ground Rim</span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="w-3 h-0.5 bg-[#f59e0b]" />
              <span className="text-[#a3a3a3] text-[11px]">Pipe Invert</span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="w-3 h-0.5 bg-[#a16207] border-t border-dashed" />
              <span className="text-[#a3a3a3] text-[11px]">Pipe Crown</span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="w-3 h-0.5 bg-[#38bdf8]" />
              <span className="text-[#a3a3a3] text-[11px]">Design HGL</span>
            </div>
            {hasDynamicSeries && (
              <div className="flex items-center gap-1.5">
                <span className="w-3 h-0.5 bg-[#f97316]" />
                <span className="text-amber-300 text-[11px] font-bold">Dynamic HGL(t)</span>
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2">
          {/* Dynamic Wave Solver Time-Series Scrubber (only active when real Dynamic Wave series exists) */}
          <div className="flex items-center gap-1.5 bg-[#181818] px-2 py-0.5 rounded border border-[#333]">
            <button
              onClick={() => setIsAnimatingWave((p) => !p)}
              disabled={!hasDynamicSeries || (dwTimeSeries?.length ?? 0) <= 1}
              className="p-1 text-amber-400 hover:text-amber-300 transition disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
              title={
                hasDynamicSeries
                  ? isAnimatingWave
                    ? 'Pause dynamic wave playback'
                    : 'Play real 1D Saint-Venant transient playback'
                  : 'Switch solver to Dynamic Wave and run Compute Hydraulics to inspect transient time-series'
              }
            >
              {isAnimatingWave ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
            </button>
            <button
              onClick={() => {
                setIsAnimatingWave(false);
                setSeriesIndex(0);
              }}
              disabled={!hasDynamicSeries}
              className="p-1 text-[#888] hover:text-white transition disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
              title="Reset to t = 0 s"
            >
              <RotateCcw className="w-3 h-3" />
            </button>
            <span className="text-[10px] font-mono text-amber-300 min-w-[82px] tabular-nums">
              {hasDynamicSeries && activeTimePoint
                ? `t = ${activeTimePoint.timeSec.toFixed(0)} s`
                : 'Static HGL'}
            </span>
            <input
              type="range"
              min={0}
              max={Math.max(0, (dwTimeSeries?.length ?? 1) - 1)}
              step={1}
              value={clampedIdx}
              disabled={!hasDynamicSeries}
              onChange={(e) => setSeriesIndex(Number(e.target.value))}
              className="w-20 h-1 bg-[#333] accent-amber-400 rounded cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
            />
          </div>

          {hasFlooding ? (
            <div className="flex items-center gap-1 px-2 py-0.5 rounded bg-red-500/20 border border-red-500/40 text-red-400 text-[10px] font-tech font-bold">
              <ShieldAlert className="w-3 h-3" />
              <span>SURFACE FLOODING</span>
            </div>
          ) : hasSurcharge ? (
            <div className="flex items-center gap-1 px-2 py-0.5 rounded bg-amber-500/20 border border-amber-500/40 text-amber-300 text-[10px] font-tech font-bold">
              <Waves className="w-3 h-3" />
              <span>SURCHARGED</span>
            </div>
          ) : null}

          <button
            onClick={onClose}
            className="p-1 rounded hover:bg-[#222] text-[#737373] hover:text-white transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* SVG Canvas */}
      <div className="flex-1 overflow-x-auto overflow-y-hidden p-2 flex items-center justify-center">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="w-full h-full max-h-56"
          preserveAspectRatio="xMidYMid meet"
        >
          {/* Grid lines */}
          {yTicks.map((tick) => {
            const y = getY(tick);
            return (
              <g key={`ytick-${tick}`}>
                <line
                  x1={padding.left}
                  y1={y}
                  x2={width - padding.right}
                  y2={y}
                  stroke="#222"
                  strokeDasharray="2,2"
                />
                <text
                  x={padding.left - 8}
                  y={y + 3}
                  fill="#737373"
                  fontSize="10"
                  fontFamily="monospace"
                  textAnchor="end"
                >
                  {tick.toFixed(1)}m
                </text>
              </g>
            );
          })}

          {/* Discrete Pipe Barrels (No node-to-node tapering across diameter steps or drop manholes) */}
          {segments.map((seg) => {
            const x1 = getX(seg.x1Dist);
            const x2 = getX(seg.x2Dist);
            const yUpInv = getY(seg.upInvert);
            const yDnInv = getY(seg.dnInvert);
            const yUpCrown = getY(seg.upCrown);
            const yDnCrown = getY(seg.dnCrown);

            if (seg.kind === 'pump') {
              return (
                <line
                  key={seg.key}
                  x1={x1}
                  y1={yUpInv}
                  x2={x2}
                  y2={yDnInv}
                  stroke="#ec4899"
                  strokeWidth="2"
                  strokeDasharray="4,3"
                />
              );
            }

            return (
              <g key={seg.key}>
                <polygon
                  points={`${x1},${yUpCrown} ${x2},${yDnCrown} ${x2},${yDnInv} ${x1},${yUpInv}`}
                  fill={seg.kind === 'force-main' ? 'rgba(168, 85, 247, 0.14)' : 'rgba(245, 158, 11, 0.12)'}
                />
                <line
                  x1={x1}
                  y1={yUpInv}
                  x2={x2}
                  y2={yDnInv}
                  stroke={seg.kind === 'force-main' ? '#a855f7' : '#f59e0b'}
                  strokeWidth="2.4"
                />
                <line
                  x1={x1}
                  y1={yUpCrown}
                  x2={x2}
                  y2={yDnCrown}
                  stroke={seg.kind === 'force-main' ? '#9333ea' : '#a16207'}
                  strokeWidth="1.4"
                  strokeDasharray="3,3"
                />
                <text
                  x={(x1 + x2) / 2}
                  y={Math.min(yUpCrown, yDnCrown) - 4}
                  fill="#737373"
                  fontSize="8"
                  fontFamily="monospace"
                  textAnchor="middle"
                >
                  DN{seg.diameterMm}
                </text>
              </g>
            );
          })}

          {/* Structure Shafts */}
          {points.map((p) => {
            const x = getX(p.distanceM);
            const yTop = p.rimElevation !== null ? getY(p.rimElevation) : getY(p.invertElevation + 1.5);
            const yBot = getY(Math.min(p.invertElevation, p.shaftBottomElevation));
            return (
              <g key={`shaft-${p.id}`}>
                <line
                  x1={x}
                  y1={yTop}
                  x2={x}
                  y2={yBot}
                  stroke={p.nodeType === 'outfall' ? '#10b981' : '#555'}
                  strokeWidth="3"
                  strokeLinecap="round"
                  strokeDasharray={p.nodeType === 'outfall' ? '3,2' : undefined}
                />
                {p.rimElevation !== null && (
                  <line
                    x1={x - 5}
                    y1={yTop}
                    x2={x + 5}
                    y2={yTop}
                    stroke="#10b981"
                    strokeWidth="2"
                  />
                )}
                <text
                  x={x}
                  y={height - padding.bottom + 14}
                  fill="#a3a3a3"
                  fontSize="9"
                  fontFamily="monospace"
                  textAnchor="middle"
                >
                  {p.id}
                </text>
                <text
                  x={x}
                  y={height - padding.bottom + 26}
                  fill="#666"
                  fontSize="8"
                  fontFamily="monospace"
                  textAnchor="middle"
                >
                  {p.distanceM.toFixed(0)}m
                </text>
              </g>
            );
          })}

          {/* Ground Terrain Surface Line (across structures with real rim elevations) */}
          {groundSegments.map((g) => (
            <line
              key={g.key}
              x1={g.x1}
              y1={g.y1}
              x2={g.x2}
              y2={g.y2}
              stroke="#10b981"
              strokeWidth="2.2"
            />
          ))}

          {/* Design / Steady Hydraulic Grade Line */}
          <path
            d={hglPath}
            fill="none"
            stroke="#38bdf8"
            strokeWidth={hasDynamicSeries ? '1.6' : '2.6'}
            strokeDasharray={hasDynamicSeries ? '4,2' : undefined}
            opacity={hasDynamicSeries ? 0.65 : 1}
            strokeLinejoin="round"
          />

          {/* Real 1D Saint-Venant Dynamic HGL(t) when Dynamic Wave solver timeSeries exists */}
          {hasDynamicSeries && (
            <path
              d={dynamicHglPath}
              fill="none"
              stroke={hasSurcharge ? '#f97316' : '#38bdf8'}
              strokeWidth="2.8"
              strokeLinejoin="round"
            />
          )}

          {/* Station Points & Drop Badges */}
          {points.map((p) => (
            <g key={`point-${p.id}`}>
              <circle
                cx={getX(p.distanceM)}
                cy={getY(p.invertElevation)}
                r="3"
                fill="#f59e0b"
                stroke="#0a0a0a"
                strokeWidth="1.5"
              />
              <circle
                cx={getX(p.distanceM)}
                cy={getY(hasDynamicSeries ? p.dynamicHglElevation : p.waterElevation)}
                r="3"
                fill={hasDynamicSeries && hasSurcharge ? '#f97316' : '#38bdf8'}
                stroke="#0a0a0a"
                strokeWidth="1.5"
              />
              {p.hasDrop && (
                <g key={`drop-badge-${p.id}`}>
                  <rect
                    x={getX(p.distanceM) - 24}
                    y={getY(p.invertElevation) - 18}
                    width="48"
                    height="13"
                    rx="2"
                    fill="#451a03"
                    stroke="#f59e0b"
                    strokeWidth="1"
                  />
                  <text
                    x={getX(p.distanceM)}
                    y={getY(p.invertElevation) - 8}
                    fill="#fef08a"
                    fontSize="8"
                    fontFamily="monospace"
                    textAnchor="middle"
                  >
                    Drop {p.dropHeightM?.toFixed(1)}m
                  </text>
                </g>
              )}
            </g>
          ))}
        </svg>
      </div>
    </div>
  );
};
