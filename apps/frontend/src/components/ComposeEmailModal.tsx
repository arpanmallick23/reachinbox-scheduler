import React, { useState, useEffect } from 'react';
import { api } from '../api/client';
import { X, Upload, Calendar, Clock, AlertCircle, CheckCircle2 } from 'lucide-react';

interface Sender {
  id: string;
  email: string;
  name: string | null;
  hourlyLimit: number;
  minIntervalMs: number;
}

interface ComposeEmailModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
}

export function ComposeEmailModal({ isOpen, onClose, onSuccess }: ComposeEmailModalProps) {
  const [senders, setSenders] = useState<Sender[]>([]);
  const [selectedSenderId, setSelectedSenderId] = useState<string>('');
  const [recipientsInput, setRecipientsInput] = useState<string>('');
  const [validRecipients, setValidRecipients] = useState<string[]>([]);
  const [subject, setSubject] = useState<string>('');
  const [body, setBody] = useState<string>('');
  const [scheduledAtDate, setScheduledAtDate] = useState<string>('');
  const [scheduledAtTime, setScheduledAtTime] = useState<string>('');
  const [hourlyLimit, setHourlyLimit] = useState<number>(100);
  const [minIntervalSeconds, setMinIntervalSeconds] = useState<number>(2);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      api.get('/senders').then((res) => {
        setSenders(res.data.senders);
        if (res.data.senders.length > 0) {
          const s = res.data.senders[0];
          setSelectedSenderId(s.id);
          setHourlyLimit(s.hourlyLimit);
          setMinIntervalSeconds(Math.round(s.minIntervalMs / 1000));
        }
      });

      const now = new Date(Date.now() + 5 * 60 * 1000);
      setScheduledAtDate(now.toISOString().split('T')[0]);
      setScheduledAtTime(now.toTimeString().split(':').slice(0, 2).join(':'));
    }
  }, [isOpen]);

  useEffect(() => {
    const emailMatches = recipientsInput.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
    const valid = Array.from(new Set(emailMatches.map((e) => e.toLowerCase())));
    setValidRecipients(valid);
  }, [recipientsInput]);

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!file.name.endsWith('.csv') && !file.name.endsWith('.txt')) {
      setError('Unsupported file type. Please upload a .csv or .txt file.');
      return;
    }

    if (file.size === 0) {
      setError('Uploaded file is empty.');
      return;
    }

    const reader = new FileReader();
    reader.onload = (event) => {
      const content = event.target?.result as string;
      setRecipientsInput((prev) => (prev ? `${prev}\n${content}` : content));
      setError(null);
    };
    reader.readAsText(file);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedSenderId) return setError('Please select a sender');
    if (validRecipients.length === 0) return setError('At least one valid recipient email is required');
    if (!subject.trim()) return setError('Subject cannot be empty');
    if (!body.trim()) return setError('Body cannot be empty');

    const scheduledDateObj = new Date(`${scheduledAtDate}T${scheduledAtTime}:00`);
    if (isNaN(scheduledDateObj.getTime())) {
      return setError('Invalid date or time');
    }

    if (scheduledDateObj.getTime() < Date.now() - 60000) {
      return setError('Scheduled time cannot be in the past. Please choose a future time.');
    }

    setLoading(true);
    setError(null);

    try {
      await api.post('/emails/schedule', {
        senderId: selectedSenderId,
        recipientEmails: validRecipients,
        subject: subject.trim(),
        body: body.trim(),
        scheduledAt: scheduledDateObj.toISOString(),
        hourlyLimit: Number(hourlyLimit),
        minIntervalMs: Number(minIntervalSeconds) * 1000,
      });

      onSuccess();
      onClose();
    } catch (err: any) {
      setError(err.response?.data?.error || 'Failed to schedule email');
    } finally {
      setLoading(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-sm p-4">
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-2xl overflow-hidden border border-slate-200 animate-in fade-in zoom-in-95 duration-150">
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100 bg-slate-50/50">
          <div>
            <h2 className="text-lg font-bold text-slate-800">Compose New Email</h2>
            <p className="text-xs text-slate-500">Configure recipient list, throttling limits, and delivery schedule</p>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {error && (
          <div className="mx-6 mt-4 p-3 bg-red-50 border border-red-200 rounded-lg flex items-center gap-2 text-xs text-red-600">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="p-6 space-y-4 max-h-[80vh] overflow-y-auto">
          <div>
            <label className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-1.5">
              From Sender
            </label>
            <select
              value={selectedSenderId}
              onChange={(e) => setSelectedSenderId(e.target.value)}
              className="w-full text-sm border border-slate-200 rounded-lg px-3 py-2 bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-all"
            >
              {senders.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name ? `${s.name} <${s.email}>` : s.email}
                </option>
              ))}
            </select>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="block text-xs font-semibold text-slate-700 uppercase tracking-wider">
                Recipients ({validRecipients.length} valid detected)
              </label>
              <label className="flex items-center gap-1.5 text-xs text-indigo-600 hover:text-indigo-700 cursor-pointer font-medium">
                <Upload className="w-3.5 h-3.5" />
                <span>Upload CSV / TXT</span>
                <input type="file" accept=".csv,.txt" onChange={handleFileUpload} className="hidden" />
              </label>
            </div>
            <textarea
              rows={3}
              placeholder="Paste comma or newline separated email addresses..."
              value={recipientsInput}
              onChange={(e) => setRecipientsInput(e.target.value)}
              className="w-full text-sm border border-slate-200 rounded-lg p-3 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-all font-mono"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-1.5">
              Subject Line
            </label>
            <input
              type="text"
              placeholder="e.g. Catch up over coffee / Product updates"
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              className="w-full text-sm border border-slate-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-all"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-1.5">
              Message Body
            </label>
            <textarea
              rows={5}
              placeholder="Write your email content here..."
              value={body}
              onChange={(e) => setBody(e.target.value)}
              className="w-full text-sm border border-slate-200 rounded-lg p-3 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-all"
            />
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-1.5 flex items-center gap-1.5">
                <Calendar className="w-3.5 h-3.5" /> Start Date
              </label>
              <input
                type="date"
                value={scheduledAtDate}
                onChange={(e) => setScheduledAtDate(e.target.value)}
                className="w-full text-sm border border-slate-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-all"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-1.5 flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5" /> Start Time
              </label>
              <input
                type="time"
                value={scheduledAtTime}
                onChange={(e) => setScheduledAtTime(e.target.value)}
                className="w-full text-sm border border-slate-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-all"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-4 pt-2 border-t border-slate-100">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Hourly Limit (emails/hr)
              </label>
              <input
                type="number"
                min={1}
                max={5000}
                value={hourlyLimit}
                onChange={(e) => setHourlyLimit(Number(e.target.value))}
                className="w-full text-sm border border-slate-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-all"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Minimum Delay (seconds)
              </label>
              <input
                type="number"
                min={0}
                max={300}
                value={minIntervalSeconds}
                onChange={(e) => setMinIntervalSeconds(Number(e.target.value))}
                className="w-full text-sm border border-slate-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-all"
              />
            </div>
          </div>

          <div className="flex items-center justify-end gap-3 pt-4 border-t border-slate-100">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-sm font-medium text-slate-600 hover:text-slate-800 transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={loading || validRecipients.length === 0}
              className="px-5 py-2 text-sm font-semibold text-white bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed rounded-lg shadow-sm hover:shadow transition-all flex items-center gap-1.5"
            >
              <CheckCircle2 className="w-4 h-4" />
              <span>{loading ? 'Scheduling...' : 'Schedule Email'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
