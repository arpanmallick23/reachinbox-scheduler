import { useState, useEffect } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { GoogleOAuthProvider } from '@react-oauth/google';
import { AuthProvider, useAuth } from './context/AuthContext';
import { LoginPage } from './pages/LoginPage';
import { DashboardPage } from './pages/DashboardPage';
import { api } from './api/client';

function ProtectedRoute({ children }: { children: JSX.Element }) {
  const { user, loading } = useAuth();

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center text-sm text-slate-500 font-medium">
        Loading ReachInbox Scheduler...
      </div>
    );
  }

  if (!user) {
    return <Navigate to="/login" replace />;
  }

  return children;
}

export function App() {
  const [googleClientId, setGoogleClientId] = useState<string>(
    (import.meta as any).env.VITE_GOOGLE_CLIENT_ID || ''
  );
  const [isConfigured, setIsConfigured] = useState<boolean>(false);
  const [loadingConfig, setLoadingConfig] = useState<boolean>(true);

  useEffect(() => {
    if (googleClientId && !googleClientId.includes('your-google-client-id')) {
      setIsConfigured(true);
      setLoadingConfig(false);
      return;
    }

    api.get('/auth/google/config')
      .then((res: any) => {
        if (res.data?.isConfigured && res.data?.clientId) {
          setGoogleClientId(res.data.clientId);
          setIsConfigured(true);
        } else {
          setIsConfigured(false);
        }
      })
      .catch(() => {
        setIsConfigured(false);
      })
      .finally(() => {
        setLoadingConfig(false);
      });
  }, []);

  if (loadingConfig) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 text-slate-500 font-medium text-sm">
        Initializing ReachInbox Scheduler...
      </div>
    );
  }

  const activeClientId = googleClientId && !googleClientId.includes('your-google-client-id')
    ? googleClientId
    : '';

  return (
    <GoogleOAuthProvider key={activeClientId || 'unconfigured'} clientId={activeClientId || 'placeholder-client-id'}>
      <AuthProvider>
        <BrowserRouter>
          <Routes>
            <Route path="/login" element={<LoginPage isGoogleConfigured={isConfigured} />} />
            <Route
              path="/*"
              element={
                <ProtectedRoute>
                  <DashboardPage />
                </ProtectedRoute>
              }
            />
          </Routes>
        </BrowserRouter>
      </AuthProvider>
    </GoogleOAuthProvider>
  );
}

export default App;
