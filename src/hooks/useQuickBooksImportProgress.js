import { useEffect, useRef, useState } from 'react';
import { apiUrl, safeFetch } from '../utils/safeFetch.js';
import { moduleSessionIdentity } from '../services/modules/moduleSessionCache.js';

export default function useQuickBooksImportProgress({ businessId, enabled, onComplete }) {
  const scope = `${moduleSessionIdentity()}:${businessId || ''}:${enabled}`;
  const [snapshot, setSnapshot] = useState(null);
  const [retry, setRetry] = useState(0);
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;
  useEffect(() => {
    if (!enabled || !businessId) return undefined;
    let disposed = false, timer, controller, timeout;
    let previous = null;
    const poll = async () => {
      controller = new AbortController();
      timeout = setTimeout(() => controller.abort(), 15_000);
      try {
        const response = await safeFetch(apiUrl(`/api/jobs/job-costing/history/status?business_id=${encodeURIComponent(businessId)}`), { signal: controller.signal });
        if (disposed) return;
        const progress = response?.progress;
        if (!progress || typeof progress.active !== 'boolean') throw Error('Invalid import status');
        setSnapshot({ scope, progress });
        if (!progress.active && progress.status === 'complete' && (previous?.active || progress.revision !== previous?.revision)) {
          void Promise.resolve(onCompleteRef.current?.()).catch(() => {});
        }
        previous = progress;
        timer = setTimeout(poll, progress.active ? 4_000 : 30_000);
      } catch {
        if (disposed) return;
        setSnapshot({ scope, progress: { active: false, status: 'unavailable' } });
        timer = setTimeout(poll, 10_000);
      } finally { clearTimeout(timeout); }
    };
    void poll();
    return () => { disposed = true; clearTimeout(timer); clearTimeout(timeout); controller?.abort(); };
  }, [businessId, enabled, scope, retry]);
  return { progress: snapshot?.scope === scope ? snapshot.progress : null, checkAgain: () => setRetry(value => value + 1) };
}
