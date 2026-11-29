/**
 * River Project Persistence Modal
 * Manages saving/loading projects to IndexedDB and JSON file archive import/export
 */

import React, { useState, useEffect } from 'react';
import {
  RiverReachDefinition,
  RiverGridMesh,
  RiverBoundaryConditions,
  RiverMonitoringGauge,
  SwotRiverObservation,
} from '../types/riverReach';
import { RiverHydraulicStructure } from '../structures/structureTypes';
import { TurbulenceParameters } from '../types/turbulence';
import { SedimentParameters } from '../types/sediment';
import {
  serializeRiverProject,
  deserializeRiverProject,
  TensoraRiverProjectArchive,
} from '../reachSerializer';
import { RiverDataService } from '../data/riverDataService';
import {
  saveReachToCache,
  loadReachFromCache,
  listAllCachedReaches,
  deleteReachFromCache,
} from '../data/indexedDbCache';
import { triggerFileDownload } from '../export/riverExport';

const PROJECT_CACHE_PREFIX = 'project-';

interface ReachPersistenceProps {
  isOpen: boolean;
  onClose: () => void;
  reach: RiverReachDefinition;
  mesh: RiverGridMesh;
  boundaries: RiverBoundaryConditions;
  structures: RiverHydraulicStructure[];
  gauges: RiverMonitoringGauge[];
  swotObservation?: SwotRiverObservation;
  turbParams: TurbulenceParameters;
  sedParams: SedimentParameters;
  onLoadArchive: (archive: TensoraRiverProjectArchive) => void;
}

export const ReachPersistence: React.FC<ReachPersistenceProps> = ({
  isOpen,
  onClose,
  reach,
  mesh,
  boundaries,
  structures,
  gauges,
  swotObservation,
  turbParams,
  sedParams,
  onLoadArchive,
}) => {
  const [saveStatus, setSaveStatus] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [savedProjects, setSavedProjects] = useState<{ id: string; name: string; timestamp: number }[]>([]);

  const refreshSavedProjects = async () => {
    const all = await listAllCachedReaches(0);
    setSavedProjects(
      all
        .filter((entry) => entry.id.startsWith(PROJECT_CACHE_PREFIX))
        .sort((a, b) => b.timestamp - a.timestamp)
    );
  };

  useEffect(() => {
    if (!isOpen) return;
    refreshSavedProjects().catch(() => {});
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isSaving) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, isSaving, onClose]);

  if (!isOpen) return null;

  const handleSaveToIndexedDb = async () => {
    setIsSaving(true);
    setErrorMessage(null);
    try {
      const jsonStr = serializeRiverProject({
        reach,
        mesh,
        boundaries,
        structures,
        gauges,
        swotObservation,
        turbParams,
        sedParams,
      });
      await RiverDataService.saveReach(reach);
      await saveReachToCache(
        `${PROJECT_CACHE_PREFIX}${reach.id}`,
        reach.name,
        jsonStr
      );
      await refreshSavedProjects();
      setSaveStatus('Full project archive saved to IndexedDB!');
      setTimeout(() => setSaveStatus(null), 3000);
    } catch (err: any) {
      setSaveStatus(null);
      setErrorMessage(`Failed to save: ${err?.message || String(err)}`);
    } finally {
      setIsSaving(false);
    }
  };

  const handleLoadFromIndexedDb = async (cacheId: string) => {
    setErrorMessage(null);
    try {
      const cached = await loadReachFromCache(cacheId, 0);
      if (!cached) {
        setErrorMessage('Saved project archive was not found or has expired.');
        await refreshSavedProjects();
        return;
      }
      const archive =
        typeof cached === 'string'
          ? deserializeRiverProject(cached)
          : (cached as TensoraRiverProjectArchive);
      onLoadArchive(archive);
      onClose();
    } catch (err: any) {
      setErrorMessage(`Failed to load project archive: ${err?.message || String(err)}`);
    }
  };

  const handleDeleteFromIndexedDb = async (cacheId: string) => {
    setErrorMessage(null);
    try {
      await deleteReachFromCache(cacheId);
      await refreshSavedProjects();
    } catch (err: any) {
      setErrorMessage(`Failed to delete project: ${err?.message || String(err)}`);
    }
  };

  const handleExportJson = () => {
    setErrorMessage(null);
    try {
      const jsonStr = serializeRiverProject({
        reach,
        mesh,
        boundaries,
        structures,
        gauges,
        swotObservation,
        turbParams,
        sedParams,
      });
      const blob = new Blob([jsonStr], { type: 'application/json' });
      triggerFileDownload(blob, `${reach.id}.tensora-reach.json`);
    } catch (err: any) {
      setErrorMessage(`Failed to export project: ${err?.message || String(err)}`);
    }
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';

    setErrorMessage(null);
    const reader = new FileReader();
    reader.onload = (event) => {
      try {
        const text = event.target?.result as string;
        const archive = deserializeRiverProject(text);
        onLoadArchive(archive);
        onClose();
      } catch (err: any) {
        setErrorMessage(`Invalid project file: ${err?.message || String(err)}`);
      }
    };
    reader.onerror = () => {
      setErrorMessage('Failed to read selected project file from disk.');
    };
    reader.readAsText(file);
  };

  return (
    <div className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Project Storage & JSON File Archive"
        className="bg-slate-900 border border-slate-800 rounded-xl max-w-md w-full p-5 shadow-2xl text-slate-100 flex flex-col gap-4"
      >
        <div className="flex items-center justify-between border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <span className="p-1.5 bg-cyan-500/20 text-cyan-400 rounded-lg">
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M8 7H5a2 2 0 00-2 2v9a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-3m-1 4l-3 3m0 0l-3-3m3 3V4" />
              </svg>
            </span>
            <h3 className="text-base font-semibold">Project Storage & JSON File Archive</h3>
          </div>
          <button
            onClick={onClose}
            aria-label="Close project storage modal"
            className="text-slate-400 hover:text-white transition"
          >
            ✕
          </button>
        </div>

        {errorMessage && (
          <div
            role="alert"
            aria-live="assertive"
            className="bg-red-950/60 border border-red-500/40 rounded-lg p-2.5 text-xs text-red-300 flex items-center justify-between"
          >
            <span>{errorMessage}</span>
            <button
              onClick={() => setErrorMessage(null)}
              className="text-red-400 hover:text-red-200 ml-2 font-bold"
              aria-label="Dismiss error notice"
            >
              ✕
            </button>
          </div>
        )}

        <div className="space-y-3 text-xs">
          {/* IndexedDB Section */}
          <div className="p-3 bg-slate-950/60 rounded-lg border border-slate-800 space-y-2">
            <div className="font-semibold text-slate-200">Local Browser Storage (IndexedDB)</div>
            <p className="text-slate-400 text-[11px]">
              Persists your customized river reaches, meshes, and structures directly in your browser.
            </p>
            <button
              onClick={handleSaveToIndexedDb}
              disabled={isSaving}
              className="w-full py-1.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200 border border-slate-700 rounded font-medium transition cursor-pointer"
            >
              {isSaving ? 'Saving Project to Storage...' : 'Save Project to Browser Storage'}
            </button>
            {saveStatus && (
              <div role="status" aria-live="polite" className="text-cyan-400 text-[11px]">
                {saveStatus}
              </div>
            )}
            {savedProjects.length > 0 && (
              <div className="pt-2 border-t border-slate-800/80 space-y-1.5 max-h-36 overflow-y-auto">
                <div className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">
                  Saved Projects ({savedProjects.length})
                </div>
                {savedProjects.map((item) => (
                  <div
                    key={item.id}
                    className="flex items-center justify-between gap-2 px-2 py-1.5 rounded bg-slate-900 border border-slate-800"
                  >
                    <div className="min-w-0">
                      <div className="text-[11px] font-medium text-slate-200 truncate">{item.name}</div>
                      <div className="text-[10px] text-slate-500">
                        {new Date(item.timestamp).toLocaleString()}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleLoadFromIndexedDb(item.id)}
                        className="px-2 py-0.5 bg-cyan-700 hover:bg-cyan-600 text-white rounded text-[10px] font-medium transition"
                      >
                        Load
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteFromIndexedDb(item.id)}
                        aria-label={`Delete saved project ${item.name}`}
                        className="px-1.5 py-0.5 bg-slate-800 hover:bg-red-900/70 text-slate-300 hover:text-red-200 rounded text-[10px] transition"
                      >
                        ✕
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* JSON Archive Section */}
          <div className="p-3 bg-slate-950/60 rounded-lg border border-slate-800 space-y-2">
            <div className="font-semibold text-slate-200">Project JSON Archive (.tensora-reach.json)</div>
            <p className="text-slate-400 text-[11px]">
              Export or import your entire river simulation setup (geometry, CAD structures, boundary conditions, turbulence, and sediment settings) as a portable file.
            </p>

            <div className="grid grid-cols-2 gap-2 pt-1">
              <button
                onClick={handleExportJson}
                className="py-1.5 bg-cyan-600 hover:bg-cyan-500 text-white rounded font-medium transition"
              >
                Export JSON Archive
              </button>

              <label className="py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded font-medium transition text-center cursor-pointer">
                Import JSON Archive
                <input
                  type="file"
                  accept=".json"
                  aria-label="Import JSON project archive"
                  onChange={handleFileUpload}
                  className="hidden"
                />
              </label>
            </div>
          </div>
        </div>

        <div className="flex justify-end pt-2 border-t border-slate-800">
          <button
            onClick={onClose}
            className="px-4 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-xs transition"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
