/**
 * Global River Reach Selector Dropdown, Global Search & Hydrological Flow Toolbar
 *
 * Provides single-source global river selection via continent-grouped dropdown
 * (all 30 full Origin-to-Disposure rivers), live OpenStreetMap + Copernicus DEM
 * river search, validation benchmarks, live Copernicus GloFAS discharge query,
 * and confidence badge.
 */

import React, { useState } from 'react';
import { RiverReachDefinition } from '../types/riverReach';
import { GLOBAL_BUNDLED_REACHES } from '../data/hydroRiversLoader';
import {
  GLOBAL_RIVER_DATABASE,
  convertEntryToReachDefinition,
  fetchLiveCopernicusDischarge,
} from '../data/globalRiverDatabase';
import {
  searchGlobalRivers,
  detectFullRiverFromOriginToDisposure,
  GlobalRiverSearchResult,
} from '../data/globalRiverSearchService';
import { ConfidenceBadge } from './ConfidenceBadge';

export interface ReachSelectorProps {
  currentReach: RiverReachDefinition;
  onSelectReach: (reach: RiverReachDefinition) => void;
  onUpdateDischarge?: (qM3s: number) => void;
  liveDischargeM3s?: number;
}

export const ReachSelector: React.FC<ReachSelectorProps> = ({
  currentReach,
  onSelectReach,
  onUpdateDischarge,
  liveDischargeM3s,
}) => {
  const [isFetchingLiveQ, setIsFetchingLiveQ] = useState(false);
  const [liveQNotice, setLiveQNotice] = useState<string | null>(null);
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [isSearching, setIsSearching] = useState(false);
  const [isBuildingReach, setIsBuildingReach] = useState(false);
  const [searchResults, setSearchResults] = useState<GlobalRiverSearchResult[]>([]);
  const [searchError, setSearchError] = useState<string | null>(null);

  // Group database entries by continent
  const continents = ['North America', 'South America', 'Europe', 'Asia', 'Africa', 'Oceania'] as const;

  const isInKnownCatalog =
    GLOBAL_RIVER_DATABASE.some((r) => r.id === currentReach.id) ||
    GLOBAL_BUNDLED_REACHES.some((r) => r.id === currentReach.id);

  const handleFetchLiveDischarge = async () => {
    const midLat = 0.5 * (currentReach.bounds[0] + currentReach.bounds[2]);
    const midLng = 0.5 * (currentReach.bounds[1] + currentReach.bounds[3]);

    setIsFetchingLiveQ(true);
    setLiveQNotice(null);

    try {
      const liveData = await fetchLiveCopernicusDischarge(midLat, midLng);
      if (liveData) {
        setLiveQNotice(`Live GloFAS (${liveData.timestamp}): ${liveData.dischargeM3s} m³/s`);
        if (onUpdateDischarge) {
          onUpdateDischarge(liveData.dischargeM3s);
        }
      } else {
        setLiveQNotice('Live flood API returned baseline modeled flow.');
      }
    } catch {
      setLiveQNotice('Could not reach Copernicus flood service.');
    } finally {
      setIsFetchingLiveQ(false);
      setTimeout(() => setLiveQNotice(null), 5000);
    }
  };

  const handleRunSearch = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setIsSearching(true);
    setSearchError(null);
    try {
      const results = await searchGlobalRivers(searchQuery);
      setSearchResults(results);
      if (results.length === 0) {
        setSearchError('No matching river found. Click directly on any waterway on the map to trace it.');
      }
    } catch (err: any) {
      setSearchError(err?.message || 'River search failed.');
    } finally {
      setIsSearching(false);
    }
  };

  const handlePickSearchResult = async (result: GlobalRiverSearchResult) => {
    setSearchError(null);
    const dbEntry = GLOBAL_RIVER_DATABASE.find((r) => r.id === result.id);
    if (dbEntry) {
      onSelectReach(convertEntryToReachDefinition(dbEntry));
      setIsSearchOpen(false);
      return;
    }

    setIsBuildingReach(true);
    try {
      const detected = await detectFullRiverFromOriginToDisposure(result.lat, result.lng, {
        id: result.id,
        nameHint: result.name,
        preferLiveOsm: true,
        osmType: result.osmType,
        osmId: result.osmId,
        geojson: result.geojson,
        meanWidthM: result.estimatedWidthM,
        dischargeM3s: result.estimatedDischargeM3s,
      });
      onSelectReach(detected.reach);
      setIsSearchOpen(false);
    } catch (err: any) {
      setSearchError(err?.message || 'Failed to detect full river course.');
    } finally {
      setIsBuildingReach(false);
    }
  };

  const lengthLabel =
    currentReach.reachLengthM >= 1000
      ? `${(currentReach.reachLengthM / 1000).toFixed(currentReach.reachLengthM >= 100000 ? 0 : 1)}km`
      : `${currentReach.reachLengthM.toFixed(0)}m`;

  return (
    <div className="relative flex items-center gap-2 flex-wrap text-slate-200">
      {/* River Dropdown (All 30 Origin-to-Disposure Rivers + Detected/Benchmark Reaches) */}
      <div className="flex items-center gap-1.5">
        <span className="text-xs font-semibold text-cyan-400 uppercase tracking-wider hidden sm:inline">
          River:
        </span>
        <select
          value={currentReach.id}
          aria-label="Select active river reach"
          onChange={(e) => {
            const val = e.target.value;
            const dbEntry = GLOBAL_RIVER_DATABASE.find((r) => r.id === val);
            if (dbEntry) {
              onSelectReach(convertEntryToReachDefinition(dbEntry));
              return;
            }
            const bundled = GLOBAL_BUNDLED_REACHES.find((r) => r.id === val);
            if (bundled) {
              onSelectReach(bundled);
            }
          }}
          className="bg-slate-800 hover:bg-slate-750 border border-slate-700 focus:border-cyan-500 rounded-lg px-2.5 py-1 text-xs text-slate-100 font-semibold focus:outline-none max-w-[210px] sm:max-w-xs shadow-inner transition cursor-pointer"
          title="Select active river reach (100% Origin-to-Disposure meshed by default) or laboratory benchmark"
        >
          {!isInKnownCatalog && (
            <optgroup label="🌊 Detected River (Origin → Disposure)">
              <option value={currentReach.id}>{currentReach.name}</option>
            </optgroup>
          )}
          {continents.map((continent) => {
            const riversInContinent = GLOBAL_RIVER_DATABASE.filter((r) => r.continent === continent);
            if (riversInContinent.length === 0) return null;
            return (
              <optgroup key={continent} label={`📍 ${continent} (Full Course)`}>
                {riversInContinent.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name} — {r.originName || 'Origin'} → {r.disposureName || 'Disposure'}
                  </option>
                ))}
              </optgroup>
            );
          })}
          <optgroup label="🧪 Validation Benchmarks">
            <option value="conical-flume">Conical Flume Benchmark (CFD Flume)</option>
            <option value="reach-benchmark-500m">500m Canonical Flume Benchmark</option>
          </optgroup>
        </select>

        {/* Global River Search Trigger */}
        <button
          type="button"
          onClick={() => {
            const next = !isSearchOpen;
            setIsSearchOpen(next);
            if (next && searchResults.length === 0) {
              void handleRunSearch();
            }
          }}
          aria-label="Search any global river from origin to disposure"
          className={`flex items-center gap-1 px-2 py-1 border rounded-lg text-xs font-medium transition shadow-sm ${
            isSearchOpen
              ? 'bg-cyan-700 border-cyan-400 text-white'
              : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-200'
          }`}
          title="Search & trace any river globally from Origin to Disposure via OSM Overpass + Copernicus DEM"
        >
          <span>🔍</span>
          <span className="hidden md:inline">Global Search</span>
        </button>

        {/* Accuracy Tier & Confidence Badge */}
        <ConfidenceBadge
          tier={currentReach.accuracyTier}
          licenseMetadata={currentReach.licenseMetadata}
        />
      </div>

      {/* Live Copernicus GloFAS Discharge Ingestion Button */}
      <button
        type="button"
        onClick={handleFetchLiveDischarge}
        disabled={isFetchingLiveQ}
        aria-label="Query real-time river flow from Copernicus GloFAS"
        className="flex items-center gap-1 px-2 py-1 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-cyan-300 hover:text-cyan-200 rounded-lg text-xs font-medium transition shadow-sm"
        title="Query Copernicus GloFAS via Open-Meteo Flood API for real-time daily flow"
      >
        {isFetchingLiveQ ? (
          <span className="w-3 h-3 border-2 border-cyan-400 border-t-transparent rounded-full animate-spin" />
        ) : (
          <span>🌊</span>
        )}
        <span>Live Flow</span>
      </button>

      {liveQNotice && (
        <span
          role="status"
          aria-live="polite"
          className="text-[11px] px-2 py-0.5 rounded bg-cyan-950 border border-cyan-800 text-cyan-200 animate-fade-in"
        >
          {liveQNotice}
        </span>
      )}

      {/* Compact River Hydrological Metadata Chips */}
      <div className="hidden lg:flex items-center gap-2.5 text-[11px] text-slate-400 pl-2 border-l border-slate-800">
        <span>
          L: <strong className="text-slate-200">{lengthLabel}</strong>
        </span>
        <span>
          W: <strong className="text-slate-200">{currentReach.meanWidthM.toFixed(0)}m</strong>
        </span>
        <span>
          Q: <strong className="text-cyan-400">≈{(liveDischargeM3s ?? currentReach.upstreamDischargeEstimateM3s ?? 0).toFixed(0)}m³/s</strong>
        </span>
        <span>
          n: <strong className="text-slate-200">{currentReach.defaultManningN.toFixed(3)}</strong>
        </span>
      </div>

      {/* Global River Search Popover */}
      {isSearchOpen && (
        <div
          role="dialog"
          aria-label="Global Origin-to-Disposure River Search"
          className="absolute top-full left-0 mt-2 w-[360px] sm:w-[440px] z-[900] bg-slate-900/98 backdrop-blur-md border border-cyan-500/70 rounded-2xl shadow-2xl p-3 space-y-2.5"
        >
          <div className="flex items-center justify-between border-b border-slate-800 pb-1.5">
            <span className="text-xs font-bold text-cyan-300">
              🌍 Global River Search (Origin → Disposure)
            </span>
            <button
              type="button"
              onClick={() => setIsSearchOpen(false)}
              className="text-slate-400 hover:text-white text-xs"
              aria-label="Close global river search"
            >
              ✕
            </button>
          </div>
          <form onSubmit={handleRunSearch} className="flex gap-1.5">
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="e.g. Nile, Mississippi, Sabarmati, Loire..."
              className="flex-1 bg-slate-950 border border-slate-700 focus:border-cyan-500 rounded-lg px-2.5 py-1.5 text-xs text-slate-100 outline-none"
            />
            <button
              type="submit"
              disabled={isSearching || isBuildingReach}
              className="px-3 py-1.5 bg-cyan-600 hover:bg-cyan-500 text-white rounded-lg text-xs font-semibold transition disabled:opacity-50"
            >
              {isSearching ? 'Searching...' : 'Search'}
            </button>
          </form>

          {searchError && (
            <div className="text-[11px] text-rose-300 bg-rose-950/60 border border-rose-800/70 px-2.5 py-1.5 rounded-lg">
              {searchError}
            </div>
          )}

          {isBuildingReach && (
            <div className="flex items-center gap-2 text-xs text-cyan-300 bg-cyan-950/50 border border-cyan-800/60 px-2.5 py-2 rounded-lg">
              <span className="w-3.5 h-3.5 border-2 border-cyan-400 border-t-transparent rounded-full animate-spin" />
              <span>Stitching full waterway &amp; sampling Copernicus GLO-30 DEM...</span>
            </div>
          )}

          <div className="max-h-60 overflow-y-auto space-y-1.5 pr-1">
            {searchResults.map((res) => (
              <button
                key={res.id}
                type="button"
                disabled={isBuildingReach}
                onClick={() => void handlePickSearchResult(res)}
                className="w-full text-left p-2 rounded-xl bg-slate-950/70 hover:bg-slate-800 border border-slate-800 hover:border-cyan-500/70 transition flex flex-col gap-0.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-100 truncate">{res.name}</span>
                  <span className="text-[10px] font-mono text-cyan-400 shrink-0">
                    Q≈{res.estimatedDischargeM3s.toLocaleString()} m³/s
                  </span>
                </div>
                <div className="text-[10px] text-slate-400 truncate">{res.displayName}</div>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
