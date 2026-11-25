import { Mail, Clock, Send, MessageSquare, Shield, LogOut } from 'lucide-react';
import { useAuth } from '../context/AuthContext';

interface SidebarProps {
  currentTab: 'scheduled' | 'sent' | 'slack' | 'search';
  onTabChange: (tab: 'scheduled' | 'sent' | 'slack' | 'search') => void;
  onOpenCompose: () => void;
}

export function Sidebar({ currentTab, onTabChange, onOpenCompose }: SidebarProps) {
  const { user, logout } = useAuth();

  return (
    <aside className="w-64 bg-white border-r border-slate-200 flex flex-col h-screen shrink-0">
      <div className="h-16 flex items-center gap-3 px-6 border-b border-slate-100">
        <div className="w-9 h-9 rounded-xl bg-indigo-600 flex items-center justify-center text-white shadow-sm shadow-indigo-200">
          <Mail className="w-5 h-5" />
        </div>
        <div>
          <h1 className="text-sm font-bold text-slate-800 leading-none">ReachInbox</h1>
          <span className="text-[11px] text-slate-400 font-medium">Job Scheduler</span>
        </div>
      </div>

      <div className="p-4">
        <button
          onClick={onOpenCompose}
          className="w-full flex items-center justify-center gap-2 px-4 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-semibold text-sm shadow-sm shadow-indigo-100 transition-all hover:shadow"
        >
          <Mail className="w-4 h-4" />
          <span>Compose Email</span>
        </button>
      </div>

      <nav className="flex-1 px-3 space-y-1">
        <button
          onClick={() => onTabChange('scheduled')}
          className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm font-medium transition-colors ${
            currentTab === 'scheduled'
              ? 'bg-indigo-50 text-indigo-700 font-semibold'
              : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
          }`}
        >
          <Clock className="w-4 h-4" />
          <span>Scheduled Emails</span>
        </button>

        <button
          onClick={() => onTabChange('sent')}
          className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm font-medium transition-colors ${
            currentTab === 'sent'
              ? 'bg-indigo-50 text-indigo-700 font-semibold'
              : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
          }`}
        >
          <Send className="w-4 h-4" />
          <span>Sent Emails</span>
        </button>

        <button
          onClick={() => onTabChange('slack')}
          className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm font-medium transition-colors ${
            currentTab === 'slack'
              ? 'bg-indigo-50 text-indigo-700 font-semibold'
              : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
          }`}
        >
          <MessageSquare className="w-4 h-4" />
          <span>Slack Integration</span>
        </button>
      </nav>

      <div className="p-4 border-t border-slate-100 space-y-3">
        <a
          href="/admin/queues"
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-medium text-slate-500 hover:bg-slate-50 hover:text-slate-800 transition-colors"
        >
          <Shield className="w-4 h-4 text-indigo-500" />
          <span>Bull Board Monitor</span>
        </a>

        <div className="pt-3 border-t border-slate-100 flex items-center justify-between">
          <div className="flex items-center gap-2.5 min-w-0">
            {user?.picture ? (
              <img
                src={user.picture}
                alt={user.name || 'User'}
                className="w-8 h-8 rounded-full object-cover shrink-0"
              />
            ) : (
              <div className="w-8 h-8 rounded-full bg-slate-200 flex items-center justify-center font-bold text-xs text-slate-600 shrink-0">
                {user?.name?.[0] || user?.email?.[0] || 'U'}
              </div>
            )}
            <div className="truncate">
              <p className="text-xs font-semibold text-slate-800 truncate">{user?.name || 'User'}</p>
              <p className="text-[11px] text-slate-400 truncate">{user?.email}</p>
            </div>
          </div>
          <button
            onClick={logout}
            title="Log Out"
            className="p-1.5 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 transition-colors"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </div>
    </aside>
  );
}
