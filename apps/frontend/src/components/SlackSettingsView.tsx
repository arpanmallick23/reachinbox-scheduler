import React, { useState } from 'react';
import { api } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { MessageSquare, CheckCircle2, Trash2, ExternalLink } from 'lucide-react';

export function SlackSettingsView() {
  const { user, refreshUser } = useAuth();
  const [channelId, setChannelId] = useState('');
  const [channelName, setChannelName] = useState('');
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  React.useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('slack_connected') === 'true') {
      refreshUser();
      setMessage('Slack workspace connected successfully!');
      window.history.replaceState({}, document.title, window.location.pathname);
    } else if (params.get('slack_error')) {
      setMessage(`Slack connection failed: ${params.get('slack_error')}`);
      window.history.replaceState({}, document.title, window.location.pathname);
    }
  }, []);

  const integration = user?.slackIntegrations?.[0];

  const handleConnectSlack = async () => {
    try {
      const res = await api.get('/slack/oauth/url');
      window.location.href = res.data.url;
    } catch {
      alert('Failed to initialize Slack OAuth url');
    }
  };

  const handleDisconnect = async () => {
    if (!integration) return;
    if (!confirm('Are you sure you want to disconnect Slack notifications?')) return;

    setLoading(true);
    try {
      await api.post('/slack/disconnect', { teamId: integration.teamId });
      await refreshUser();
      setMessage('Slack workspace disconnected successfully.');
    } catch {
      setMessage('Failed to disconnect Slack workspace.');
    } finally {
      setLoading(false);
    }
  };

  const handleUpdateChannel = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!integration || !channelId) return;

    setLoading(true);
    try {
      await api.post('/slack/channel', {
        teamId: integration.teamId,
        channelId,
        channelName: channelName || channelId,
      });
      await refreshUser();
      setMessage('Notification channel updated successfully.');
    } catch {
      setMessage('Failed to update channel.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="max-w-2xl bg-white rounded-xl border border-slate-200 p-6 shadow-sm">
      <div className="flex items-center gap-3 mb-4">
        <div className="w-10 h-10 rounded-xl bg-amber-500/10 text-amber-600 flex items-center justify-center">
          <MessageSquare className="w-5 h-5" />
        </div>
        <div>
          <h2 className="text-base font-bold text-slate-800">Slack Notifications</h2>
          <p className="text-xs text-slate-500">
            Receive automated real-time alerts when hourly email rate limits are triggered.
          </p>
        </div>
      </div>

      {message && (
        <div className="mb-4 p-3 bg-indigo-50 border border-indigo-200 rounded-lg text-xs text-indigo-700 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{message}</span>
        </div>
      )}

      {integration ? (
        <div className="space-y-4 pt-2">
          <div className="p-4 bg-slate-50 rounded-lg border border-slate-100 flex items-center justify-between">
            <div>
              <p className="text-xs font-semibold text-slate-700">Connected Workspace</p>
              <p className="text-sm font-bold text-slate-900">{integration.teamName || integration.teamId}</p>
              <p className="text-xs text-slate-500 mt-0.5">
                Current Channel: <span className="font-medium text-slate-800">{integration.channelName || integration.channelId || 'Not set'}</span>
              </p>
            </div>
            <button
              onClick={handleDisconnect}
              disabled={loading}
              className="px-3 py-1.5 text-xs font-semibold text-red-600 hover:text-red-700 bg-red-50 hover:bg-red-100 rounded-lg transition-colors flex items-center gap-1.5"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Disconnect</span>
            </button>
          </div>

          <form onSubmit={handleUpdateChannel} className="space-y-3 pt-2">
            <h4 className="text-xs font-semibold text-slate-800 uppercase tracking-wider">
              Change Notification Channel
            </h4>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs text-slate-600 mb-1">Channel ID (e.g. C01234567)</label>
                <input
                  type="text"
                  placeholder="C0123456789"
                  value={channelId}
                  onChange={(e) => setChannelId(e.target.value)}
                  className="w-full text-xs border border-slate-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-600 mb-1">Channel Name</label>
                <input
                  type="text"
                  placeholder="#email-alerts"
                  value={channelName}
                  onChange={(e) => setChannelName(e.target.value)}
                  className="w-full text-xs border border-slate-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
                />
              </div>
            </div>
            <button
              type="submit"
              disabled={loading || !channelId}
              className="px-4 py-2 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 rounded-lg transition-all"
            >
              Update Channel
            </button>
          </form>
        </div>
      ) : (
        <div className="pt-2 text-center py-6 bg-slate-50/50 rounded-lg border border-dashed border-slate-200">
          <p className="text-xs text-slate-600 mb-3">No Slack workspace currently linked to your account.</p>
          <button
            onClick={handleConnectSlack}
            className="px-4 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg shadow-sm transition-all inline-flex items-center gap-2"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            <span>Connect to Slack</span>
          </button>
        </div>
      )}
    </div>
  );
}
