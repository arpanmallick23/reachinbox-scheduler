import { useState, useEffect } from 'react';
import { api } from '../api/client';
import { ExternalLink, RefreshCw, AlertCircle, Clock, CheckCircle2, XCircle } from 'lucide-react';

interface Recipient {
  id?: string;
  email: string;
}

interface DeliveryAttempt {
  id?: string;
  status?: string;
  etherealMessageId?: string | null;
  previewUrl?: string | null;
  errorDetails?: string | null;
}

interface EmailItem {
  id: string;
  subject: string;
  body?: string;
  status: 'SCHEDULED' | 'PROCESSING' | 'SENT' | 'FAILED';
  scheduledAt: string;
  sentAt?: string | null;
  recipientEmails?: string[];
  recipients?: Recipient[];
  previewUrl?: string | null;
  deliveryAttempts?: DeliveryAttempt[];
}

interface EmailTableProps {
  type: 'scheduled' | 'sent';
  searchQuery: string;
}

export function EmailTable({ type, searchQuery }: EmailTableProps) {
  const [emails, setEmails] = useState<EmailItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [total, setTotal] = useState(0);
  const [dataSource, setDataSource] = useState<string>('database');
  const [debouncedQuery, setDebouncedQuery] = useState(searchQuery);

  useEffect(() => {
    const handler = setTimeout(() => {
      setDebouncedQuery(searchQuery);
      setPage(1);
    }, 350);
    return () => clearTimeout(handler);
  }, [searchQuery]);

  const fetchEmails = async () => {
    setLoading(true);
    setError(null);
    try {
      if (debouncedQuery.trim().length > 0) {
        const statusFilter = type === 'scheduled' ? undefined : undefined;
        const res = await api.get('/emails/search', {
          params: {
            q: debouncedQuery.trim(),
            status: statusFilter,
            page,
            limit: 10,
          },
        });

        const searchResults: EmailItem[] = res.data.data || [];
        const relevantResults = searchResults.filter((item) =>
          type === 'scheduled'
            ? item.status === 'SCHEDULED' || item.status === 'PROCESSING'
            : item.status === 'SENT' || item.status === 'FAILED'
        );

        setEmails(relevantResults);
        setTotal(relevantResults.length);
        setTotalPages(Math.ceil(relevantResults.length / 10) || 1);
        setDataSource(res.data.source || 'elasticsearch');
      } else {
        const endpoint = type === 'scheduled' ? '/emails/scheduled' : '/emails/sent';
        const res = await api.get(endpoint, {
          params: { page, limit: 10 },
        });

        setEmails(res.data.data);
        setTotalPages(res.data.totalPages || 1);
        setTotal(res.data.total || 0);
        setDataSource('database');
      }
    } catch (err: any) {
      setError(err.response?.data?.error || 'Failed to load emails');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchEmails();
  }, [type, page, debouncedQuery]);

  const getStatusBadge = (status: EmailItem['status']) => {
    switch (status) {
      case 'SCHEDULED':
        return (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-amber-50 text-amber-700 border border-amber-200/50">
            <Clock className="w-3 h-3" /> Scheduled
          </span>
        );
      case 'PROCESSING':
        return (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-blue-50 text-blue-700 border border-blue-200/50 animate-pulse">
            <RefreshCw className="w-3 h-3 animate-spin" /> Processing
          </span>
        );
      case 'SENT':
        return (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-emerald-50 text-emerald-700 border border-emerald-200/50">
            <CheckCircle2 className="w-3 h-3" /> Sent
          </span>
        );
      case 'FAILED':
        return (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-red-50 text-red-700 border border-red-200/50">
            <XCircle className="w-3 h-3" /> Failed
          </span>
        );
    }
  };

  const getRecipientDisplay = (item: EmailItem) => {
    if (item.recipientEmails && item.recipientEmails.length > 0) {
      return item.recipientEmails.join(', ');
    }
    if (item.recipients && item.recipients.length > 0) {
      return item.recipients.map((r) => r.email).join(', ');
    }
    return '—';
  };

  const getPreviewUrl = (item: EmailItem) => {
    return item.previewUrl || item.deliveryAttempts?.[0]?.previewUrl || null;
  };

  return (
    <div className="bg-white rounded-xl border border-slate-200 overflow-hidden shadow-sm">
      <div className="p-4 border-b border-slate-100 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-bold text-slate-800 capitalize">
            {type} Emails ({total})
          </h3>
          {debouncedQuery.trim() && (
            <span className="text-[11px] px-2 py-0.5 rounded-full bg-slate-100 text-slate-500 font-mono">
              source: {dataSource}
            </span>
          )}
        </div>
        <button
          onClick={fetchEmails}
          disabled={loading}
          className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-50 transition-colors"
          title="Refresh table"
        >
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {error && (
        <div className="m-4 p-3 bg-red-50 border border-red-200 rounded-lg flex items-center gap-2 text-xs text-red-600">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {loading ? (
        <div className="p-12 text-center text-sm text-slate-400">Loading {type} emails...</div>
      ) : emails.length === 0 ? (
        <div className="p-12 text-center">
          <p className="text-sm font-semibold text-slate-700">No {type} emails found</p>
          <p className="text-xs text-slate-400 mt-1">
            {debouncedQuery.trim()
              ? `No records matching "${debouncedQuery}".`
              : type === 'scheduled'
              ? 'Use the Compose button above to schedule your first batch.'
              : 'Emails will appear here once they are dispatched.'}
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="bg-slate-50/70 border-b border-slate-100 text-slate-500 uppercase tracking-wider font-semibold">
                <th className="py-3 px-4">Recipient(s)</th>
                <th className="py-3 px-4">Subject</th>
                <th className="py-3 px-4">Time</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4 text-right">Preview</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-slate-700">
              {emails.map((item) => {
                const previewUrl = getPreviewUrl(item);
                const dateStr = item.sentAt || item.scheduledAt;

                return (
                  <tr key={item.id} className="hover:bg-slate-50/50 transition-colors">
                    <td className="py-3.5 px-4 font-medium text-slate-900 max-w-xs truncate">
                      {getRecipientDisplay(item)}
                    </td>
                    <td className="py-3.5 px-4 max-w-xs truncate">{item.subject}</td>
                    <td className="py-3.5 px-4 text-slate-500 whitespace-nowrap">
                      {new Date(dateStr).toLocaleString()}
                    </td>
                    <td className="py-3.5 px-4 whitespace-nowrap">{getStatusBadge(item.status)}</td>
                    <td className="py-3.5 px-4 text-right whitespace-nowrap">
                      {previewUrl ? (
                        <a
                          href={previewUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-xs text-indigo-600 hover:text-indigo-800 font-medium hover:underline"
                        >
                          <span>Ethereal</span>
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      ) : (
                        <span className="text-slate-300">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {totalPages > 1 && (
        <div className="px-4 py-3 border-t border-slate-100 flex items-center justify-between text-xs text-slate-500">
          <span>
            Page {page} of {totalPages}
          </span>
          <div className="flex gap-2">
            <button
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={page <= 1}
              className="px-2.5 py-1 rounded border border-slate-200 disabled:opacity-40 disabled:cursor-not-allowed hover:bg-slate-50"
            >
              Previous
            </button>
            <button
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              disabled={page >= totalPages}
              className="px-2.5 py-1 rounded border border-slate-200 disabled:opacity-40 disabled:cursor-not-allowed hover:bg-slate-50"
            >
              Next
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
