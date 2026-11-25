import { useState } from 'react';
import { Sidebar } from '../components/Sidebar';
import { EmailTable } from '../components/EmailTable';
import { ComposeEmailModal } from '../components/ComposeEmailModal';
import { SlackSettingsView } from '../components/SlackSettingsView';
import { Search, Plus } from 'lucide-react';

export function DashboardPage() {
  const [currentTab, setCurrentTab] = useState<'scheduled' | 'sent' | 'slack' | 'search'>('scheduled');
  const [isComposeOpen, setIsComposeOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [refreshKey, setRefreshKey] = useState(0);

  return (
    <div className="flex h-screen bg-slate-50 text-slate-900 overflow-hidden">
      <Sidebar
        currentTab={currentTab}
        onTabChange={(tab) => setCurrentTab(tab)}
        onOpenCompose={() => setIsComposeOpen(true)}
      />

      <main className="flex-1 flex flex-col overflow-hidden">
        <header className="h-16 bg-white border-b border-slate-200 px-8 flex items-center justify-between shrink-0">
          <div>
            <h2 className="text-base font-bold text-slate-800 capitalize">
              {currentTab === 'slack' ? 'Slack Settings' : `${currentTab} Outbox`}
            </h2>
            <p className="text-xs text-slate-400">Manage cold outreach and email delivery schedules</p>
          </div>

          <div className="flex items-center gap-4">
            {currentTab !== 'slack' && (
              <div className="relative w-72">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  placeholder="Search by subject or recipient..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="w-full text-xs pl-9 pr-3 py-2 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-all"
                />
              </div>
            )}
            <button
              onClick={() => setIsComposeOpen(true)}
              className="flex items-center gap-1.5 px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-semibold shadow-sm transition-all"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Compose</span>
            </button>
          </div>
        </header>

        <div className="flex-1 p-8 overflow-y-auto">
          {currentTab === 'scheduled' && (
            <EmailTable key={`scheduled-${refreshKey}`} type="scheduled" searchQuery={searchQuery} />
          )}

          {currentTab === 'sent' && (
            <EmailTable key={`sent-${refreshKey}`} type="sent" searchQuery={searchQuery} />
          )}

          {currentTab === 'slack' && <SlackSettingsView />}
        </div>
      </main>

      <ComposeEmailModal
        isOpen={isComposeOpen}
        onClose={() => setIsComposeOpen(false)}
        onSuccess={() => setRefreshKey((k) => k + 1)}
      />
    </div>
  );
}
