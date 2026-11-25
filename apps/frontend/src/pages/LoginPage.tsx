import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { GoogleLogin } from '@react-oauth/google';
import { Mail, CheckCircle, Shield, Zap, AlertTriangle } from 'lucide-react';

interface LoginPageProps {
  isGoogleConfigured?: boolean;
}

export function LoginPage({ isGoogleConfigured = true }: LoginPageProps) {
  const { user, loginWithGoogle } = useAuth();
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (user) {
      navigate('/', { replace: true });
    }
  }, [user, navigate]);

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-50 via-indigo-50/20 to-slate-100 flex flex-col justify-center items-center p-6">
      <div className="w-full max-w-md bg-white rounded-2xl shadow-xl border border-slate-200/80 p-8 space-y-6">
        <div className="text-center space-y-2">
          <div className="w-12 h-12 bg-indigo-600 rounded-2xl mx-auto flex items-center justify-center text-white shadow-lg shadow-indigo-200">
            <Mail className="w-6 h-6" />
          </div>
          <h1 className="text-xl font-bold text-slate-800">ReachInbox Email Scheduler</h1>
          <p className="text-xs text-slate-500">
            High-throughput job dispatching, Redis rate-limiting & BullMQ workers.
          </p>
        </div>

        {!isGoogleConfigured && (
          <div className="p-3.5 bg-amber-50 border border-amber-200 rounded-xl space-y-1 text-xs text-amber-800">
            <div className="flex items-center gap-1.5 font-semibold text-amber-900">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
              <span>Google OAuth Not Yet Configured</span>
            </div>
            <p className="text-amber-700 leading-relaxed">
              The project is currently using placeholder credentials. To enable Google Sign-In, please set your real <code className="bg-amber-100 px-1 py-0.5 rounded font-mono text-[11px]">GOOGLE_CLIENT_ID</code> and <code className="bg-amber-100 px-1 py-0.5 rounded font-mono text-[11px]">GOOGLE_CLIENT_SECRET</code> in the root <code className="bg-amber-100 px-1 py-0.5 rounded font-mono text-[11px]">.env</code> file.
            </p>
          </div>
        )}

        {error && (
          <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-600">
            {error}
          </div>
        )}

        <div className="pt-2 flex flex-col items-center">
          {isGoogleConfigured ? (
            <GoogleLogin
              onSuccess={async (credentialResponse) => {
                if (credentialResponse.credential) {
                  try {
                    await loginWithGoogle(credentialResponse.credential);
                    navigate('/', { replace: true });
                  } catch (err: any) {
                    setError(err.response?.data?.error || 'Google login failed');
                  }
                }
              }}
              onError={() => {
                setError('Google login failed. Please check your credentials or try again.');
              }}
              useOneTap
              theme="filled_blue"
              shape="pill"
            />
          ) : (
            <div className="w-full text-center py-2 px-4 rounded-full border border-slate-300 bg-slate-50 text-slate-400 text-sm font-medium cursor-not-allowed">
              Google Sign-In (Pending Client ID)
            </div>
          )}
        </div>

        <div className="pt-4 border-t border-slate-100 space-y-2 text-xs text-slate-500">
          <div className="flex items-center gap-2">
            <CheckCircle className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
            <span>Transactional outbox persistence (zero job drops)</span>
          </div>
          <div className="flex items-center gap-2">
            <Shield className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
            <span>AES-256 encrypted OAuth credential vault</span>
          </div>
          <div className="flex items-center gap-2">
            <Zap className="w-3.5 h-3.5 text-amber-500 shrink-0" />
            <span>Sliding window Lua rate-limiting & Slack alerts</span>
          </div>
        </div>
      </div>
    </div>
  );
}
