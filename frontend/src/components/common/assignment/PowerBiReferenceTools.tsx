import { useState, type FC } from 'react';
import apiClient from '@/services/api';
import toast from 'react-hot-toast';
import { CheckCircle2, AlertTriangle, Play, Sparkles } from 'lucide-react';

interface PowerBiReferenceToolsProps {
  referenceUrl: string;
  rubricJson: string;
  testCasesJson: string;
  onManifestUpdate: (nextJson: string) => void;
}

function safeParseJson(raw: string): any {
  try {
    return raw && raw.trim() ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export const PowerBiReferenceTools: FC<PowerBiReferenceToolsProps> = ({
  referenceUrl,
  rubricJson,
  testCasesJson,
  onManifestUpdate,
}) => {
  const [extracting, setExtracting] = useState(false);
  const [stageBStatus, setStageBStatus] = useState<{ status: 'APPROVED' | 'FIX_THE_PACK'; message: string } | null>(null);
  const [dryRunOpen, setDryRunOpen] = useState(false);
  const [sampleUrl, setSampleUrl] = useState('');
  const [runningDry, setRunningDry] = useState(false);
  const [dryResult, setDryResult] = useState<any>(null);

  const parsedManifest = safeParseJson(testCasesJson);
  const hasLicenses = !(
    parsedManifest &&
    typeof parsedManifest === 'object' &&
    !Array.isArray(parsedManifest) &&
    Array.isArray(parsedManifest.batchNotApplicableIds) &&
    parsedManifest.batchNotApplicableIds.length > 0
  );

  const handleExtractRefPack = async () => {
    const cleanUrl = referenceUrl.trim();
    if (!cleanUrl) {
      toast.error('Enter a Power BI Reference .pbix / Google Drive link first.');
      return;
    }
    setExtracting(true);
    setStageBStatus(null);
    try {
      const res = await apiClient.post('/evaluations/powerbi/extract-reference-pack', {
        referenceUrl: cleanUrl,
      }, { timeout: 120000 });
      const pack = res.data?.referencePack;
      if (pack?.approved) {
        const tablesCount = pack.schema?.tables?.length || 0;
        const measuresCount = pack.schema?.measures?.length || 0;
        setStageBStatus({
          status: 'APPROVED',
          message: `Stage A/B Approved: ${tablesCount} table(s), ${measuresCount} measure(s) extracted.`,
        });
        const baseObj = parsedManifest && typeof parsedManifest === 'object' && !Array.isArray(parsedManifest)
          ? parsedManifest
          : { version: 'v1', testCases: Array.isArray(parsedManifest) ? parsedManifest : [] };
        onManifestUpdate(JSON.stringify({ ...baseObj, referencePack: pack }, null, 2));
        toast.success('Reference pack verified & extracted!');
      }
    } catch (err: any) {
      const msg = err?.response?.data?.error || err?.response?.data?.message || 'Could not extract reference .pbix';
      setStageBStatus({ status: 'FIX_THE_PACK', message: msg });
      toast.error(msg);
    } finally {
      setExtracting(false);
    }
  };

  const handleToggleLicenses = (checked: boolean) => {
    const baseObj = parsedManifest && typeof parsedManifest === 'object' && !Array.isArray(parsedManifest)
      ? { ...parsedManifest }
      : { version: 'v1', testCases: Array.isArray(parsedManifest) ? parsedManifest : [] };
    if (checked) {
      delete baseObj.batchNotApplicableIds;
      baseObj.hasPowerBiServiceLicenses = true;
    } else {
      const tcArr = Array.isArray(baseObj.testCases) ? baseObj.testCases : [];
      const serviceIds = tcArr
        .filter((t: any) => String(t?.test_type || '').toUpperCase() === 'SERVICE_EVIDENCE')
        .map((t: any) => t.criterion_id || t.test_id)
        .filter(Boolean);
      baseObj.hasPowerBiServiceLicenses = false;
      baseObj.batchNotApplicableIds = serviceIds.length > 0 ? serviceIds : ['SERVICE_EVIDENCE'];
    }
    onManifestUpdate(JSON.stringify(baseObj, null, 2));
  };

  const handleRunDry = async () => {
    if (!sampleUrl.trim()) {
      toast.error('Paste a sample .pbix / Google Drive URL to dry-run.');
      return;
    }
    const parsedRubric = safeParseJson(rubricJson);
    const rubricObj = Array.isArray(parsedRubric)
      ? { criteria: parsedRubric }
      : (parsedRubric || { criteria: [] });
    const manifestObj = parsedManifest && typeof parsedManifest === 'object' && !Array.isArray(parsedManifest)
      ? parsedManifest
      : { testCases: Array.isArray(parsedManifest) ? parsedManifest : [] };

    setRunningDry(true);
    setDryResult(null);
    try {
      const res = await apiClient.post('/evaluations/powerbi/dry-run', {
        samples: [{ label: 'Test Sample', fileUrl: sampleUrl.trim() }],
        rubric: rubricObj,
        manifest: manifestObj,
        batchNotApplicableIds: manifestObj.batchNotApplicableIds,
      });
      setDryResult(res.data?.results?.[0] || null);
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Dry run failed');
    } finally {
      setRunningDry(false);
    }
  };

  return (
    <div className='pt-2 space-y-2 border-t border-indigo-200/70'>
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <div className='flex items-center gap-2 flex-wrap'>
          <button
            type='button'
            disabled={extracting || !referenceUrl.trim()}
            onClick={handleExtractRefPack}
            className='inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50 cursor-pointer'
          >
            <Sparkles className='w-3 h-3' />
            {extracting ? 'Extracting .pbix...' : 'Verify & Extract .pbix (Stage A/B)'}
          </button>
          <button
            type='button'
            onClick={() => setDryRunOpen((v) => !v)}
            className='inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-white border border-indigo-300 text-indigo-800 hover:bg-indigo-50 cursor-pointer'
          >
            <Play className='w-3 h-3' /> Dry Run Test .pbix
          </button>
        </div>

        <label className='inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-700 cursor-pointer'>
          <input
            type='checkbox'
            checked={hasLicenses}
            onChange={(e) => handleToggleLicenses(e.target.checked)}
            className='rounded border-slate-300 text-indigo-600'
          />
          Batch has Power BI Service licenses
        </label>
      </div>

      {stageBStatus && (
        <div
          className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11px] font-medium ${
            stageBStatus.status === 'APPROVED'
              ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
              : 'bg-rose-50 text-rose-800 border border-rose-200'
          }`}
        >
          {stageBStatus.status === 'APPROVED' ? (
            <CheckCircle2 className='w-3.5 h-3.5 shrink-0' />
          ) : (
            <AlertTriangle className='w-3.5 h-3.5 shrink-0' />
          )}
          <span>{stageBStatus.message}</span>
        </div>
      )}

      {dryRunOpen && (
        <div className='rounded-lg bg-white border border-indigo-200 p-2.5 space-y-2'>
          <div className='flex gap-2'>
            <input
              type='url'
              value={sampleUrl}
              onChange={(e) => setSampleUrl(e.target.value)}
              placeholder='Paste sample student .pbix or Drive URL...'
              className='flex-1 rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs focus:outline-none'
            />
            <button
              type='button'
              disabled={runningDry || !sampleUrl.trim()}
              onClick={handleRunDry}
              className='px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer'
            >
              {runningDry ? 'Running...' : 'Run'}
            </button>
          </div>
          {dryResult && (
            <div className='text-[11px] bg-slate-50 border border-slate-200 rounded-lg p-2 space-y-1'>
              <div className='font-semibold text-slate-800'>
                Status: {dryResult.evaluation_status} · Score: {dryResult.marks ?? dryResult.score ?? '—'} · Pending: {dryResult.pending_marks ?? 0}
              </div>
              {dryResult.feedback?.summary && (
                <p className='text-slate-600'>{dryResult.feedback.summary}</p>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
