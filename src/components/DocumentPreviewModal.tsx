import React, { useEffect, useState } from 'react';
import { FileText, X } from 'lucide-react';
import { apiFetchBlob } from '../lib/api';
import { Button } from './ui';

interface DocumentPreviewModalProps {
  docId: number | null;
  title: string;
  subtitle?: string;
  onClose: () => void;
}

export function DocumentPreviewModal({
  docId,
  title,
  subtitle,
  onClose,
}: DocumentPreviewModalProps) {
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [contentType, setContentType] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (docId === null) {
      setObjectUrl(null);
      setContentType('');
      setError(null);
      return;
    }

    let cancelled = false;
    let createdUrl: string | null = null;
    setLoading(true);
    setError(null);
    setObjectUrl(null);

    apiFetchBlob(`/api/driver-documents/${docId}/file`)
      .then(({ blob, contentType: mime }) => {
        if (cancelled) return;
        createdUrl = URL.createObjectURL(blob);
        setContentType(mime);
        setObjectUrl(createdUrl);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(
          err instanceof Error ? err.message : 'Unable to load document scan.'
        );
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [docId]);

  useEffect(() => {
    if (docId === null) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [docId, onClose]);

  if (docId === null) return null;

  const isPdf = contentType.toLowerCase().includes('pdf');

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label={`Document Preview: ${title}`}
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
          <div className="flex items-center gap-2.5 min-w-0">
            <FileText className="h-4 w-4 shrink-0 text-[var(--color-primary)]" />
            <div className="min-w-0">
              <p className="truncate font-display text-sm font-semibold text-[#111315]">
                {title}
              </p>
              {subtitle ? (
                <p className="truncate font-mono text-xs text-slate-500">
                  {subtitle}
                </p>
              ) : null}
            </div>
          </div>
          <Button size="sm" variant="ghost" onClick={onClose} aria-label="Close preview">
            <X className="h-4 w-4" />
            <span>Close</span>
          </Button>
        </div>

        <div className="max-h-[75vh] overflow-auto bg-[#F5F6F8] p-4">
          {loading ? (
            <div className="flex h-72 items-center justify-center text-xs text-slate-500">
              Loading secure document scan...
            </div>
          ) : error ? (
            <div className="rounded-lg border border-red-200 bg-red-50 p-4 text-xs text-red-700">
              {error}
            </div>
          ) : objectUrl ? (
            isPdf ? (
              <iframe
                src={objectUrl}
                sandbox=""
                title={title}
                className="h-[65vh] w-full rounded-lg border border-slate-200 bg-white"
              />
            ) : (
              <img
                src={objectUrl}
                alt={title}
                className="mx-auto max-h-[65vh] rounded-lg border border-slate-200 object-contain bg-white"
              />
            )
          ) : null}
        </div>
      </div>
    </div>
  );
}
