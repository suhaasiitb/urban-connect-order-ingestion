import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AdminDashboardSection } from './components/AdminDashboardSection';
import { AnalyticsSection } from './components/AnalyticsSection';
import { LoginScreen } from './components/LoginScreen';
import { PlanningSection } from './components/PlanningSection';
import { S2POtpSection } from './components/S2POtpSection';
import { StoreLoginsModal } from './components/StoreLoginsModal';
import { ThemePreferenceModal } from './components/ThemePreferenceModal';
import { UploadWorkspace } from './components/UploadWorkspace';
import { isSupabaseConfigured, supabase } from './config/supabaseClient';
import type { StoreMaster } from './domain/types';
import {
  type UserProfile,
  canViewTodayDashboard,
  getCurrentUserProfile,
  getUserDisplayIdentity,
  getUserRoleBadgeLabel,
  isSingleStoreLockedUser,
  signOutUser,
} from './services/authService';
import { fetchActiveStores } from './services/storeService';
import {
  type ThemeMode,
  getStoredTheme,
  hasUserSavedThemePreference,
  saveThemePreference,
} from './services/themeService';

export const App: React.FC = () => {
  const [initializing, setInitializing] = useState(true);
  const [currentUser, setCurrentUser] = useState<UserProfile | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);

  const [stores, setStores] = useState<StoreMaster[]>([]);
  const [selectedStoreId, setSelectedStoreId] = useState<string>('');
  const [storesError, setStoresError] = useState<string | null>(null);

  const [activeView, setActiveView] = useState<'dashboard' | 'upload' | 'analytics' | 's2p_otp' | 'planning'>('dashboard');

  // Sub-section states synchronized with the auto-retractable side panel
  const [planningSubView, setPlanningSubView] = useState<'FORWARD_PLAN' | 'PLAN_VS_ACTUAL_AUDIT'>('FORWARD_PLAN');
  const [analyticsSubView, setAnalyticsSubView] = useState<'performance' | 'management' | 'new-riders'>('performance');
  const [uploadSubView, setUploadSubView] = useState<'dnr' | 'snop'>('dnr');

  // Auto-retractable Side Navigation Panel pin state (false = auto-expand on hover, true = pinned open)
  const [isSidebarPinned, setIsSidebarPinned] = useState<boolean>(false);

  // Mobile drawer open state for mobile browsers
  const [isMobileNavOpen, setIsMobileNavOpen] = useState<boolean>(false);

  // Basedash Midnight Dark / Light Theme State (Autopicks saved preference, defaults to Midnight)
  const [theme, setTheme] = useState<ThemeMode>(() => getStoredTheme());
  const [showThemePrompt, setShowThemePrompt] = useState<boolean>(false);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  const toggleTheme = () => {
    setTheme((prev) => {
      const next = prev === 'dark' ? 'light' : 'dark';
      saveThemePreference(next, currentUser?.user_id);
      return next;
    });
  };

  // Store logins administration modal (Superadmin only)
  const [isStoreLoginsModalOpen, setIsStoreLoginsModalOpen] = useState(false);

  const currentUserRef = useRef<UserProfile | null>(null);
  currentUserRef.current = currentUser;

  const loadStoresForUser = useCallback(async (user: UserProfile) => {
    setStoresError(null);
    const res = await fetchActiveStores();
    if (res.error) {
      setStoresError(res.error);
    } else {
      let userStores = res.stores;
      // Scope stores by role (RLS also enforces this at the database layer)
      if (user.role === 'sfm') {
        const allowed = new Set(user.assigned_store_ids);
        userStores = userStores.filter((s) => allowed.has(s.id));
      } else if (isSingleStoreLockedUser(user) && user.store_id) {
        userStores = userStores.filter((s) => s.id === user.store_id);
      }
      setStores(userStores);
      if (isSingleStoreLockedUser(user) && user.store_id) {
        setSelectedStoreId(user.store_id);
      } else if (userStores.length > 0) {
        setSelectedStoreId((prev) =>
          userStores.some((s) => s.id === prev) ? prev : userStores[0].id
        );
      }
    }
  }, []);

  useEffect(() => {
    let mounted = true;
    let isVerifying = false;
    let lastVerifiedAt = 0;
    let pendingTimerId: number | null = null;

    const clearPendingTimer = () => {
      if (pendingTimerId !== null) {
        window.clearTimeout(pendingTimerId);
        pendingTimerId = null;
      }
    };

    const runBackgroundReverify = async (knownUser?: {
      id: string;
      email?: string | null;
      phone?: string | null;
    }) => {
      if (!mounted || isVerifying) return;
      isVerifying = true;
      try {
        const res = await getCurrentUserProfile(knownUser ? { knownUser } : undefined);
        if (!mounted) return;
        lastVerifiedAt = Date.now();
        // Never log out an active session on transient network/database timeouts.
        if (res.transientError) return;
        if (!res.user) {
          if (res.error) setAuthError(res.error);
          setCurrentUser(null);
          setStores([]);
          setSelectedStoreId('');
        }
      } finally {
        isVerifying = false;
      }
    };

    const scheduleBackgroundReverify = (
      delayMs: number,
      knownUser?: { id: string; email?: string | null; phone?: string | null }
    ) => {
      clearPendingTimer();
      pendingTimerId = window.setTimeout(() => {
        pendingTimerId = null;
        void runBackgroundReverify(knownUser);
      }, delayMs);
    };

    const initSession = async () => {
      try {
        const res = await getCurrentUserProfile();
        if (!mounted) return;
        lastVerifiedAt = Date.now();
        if (res.error) {
          setAuthError(res.error);
        }
        setCurrentUser(res.user);
        if (res.user) {
          setActiveView(canViewTodayDashboard(res.user) ? 'dashboard' : 'analytics');
          await loadStoresForUser(res.user);
          if (!hasUserSavedThemePreference(res.user.user_id)) {
            setShowThemePrompt(true);
          }
        }
      } finally {
        if (mounted) {
          setInitializing(false);
        }
      }
    };

    void initSession();

    if (isSupabaseConfigured) {
      // IMPORTANT: Never call supabase.auth.* or supabase.from(...) synchronously inside
      // onAuthStateChange — doing so deadlocks @supabase/gotrue-js navigator.locks and
      // freezes all subsequent queries in the tab. Always defer with setTimeout(..., 0).
      const { data: sub } = supabase.auth.onAuthStateChange((event, session) => {
        if (event === 'SIGNED_OUT') {
          clearPendingTimer();
          setCurrentUser(null);
          setStores([]);
          setSelectedStoreId('');
        } else if (event === 'TOKEN_REFRESHED' || event === 'USER_UPDATED') {
          scheduleBackgroundReverify(0, session?.user);
        }
      });

      const handleVisibilityChange = () => {
        if (
          document.visibilityState === 'visible' &&
          currentUserRef.current &&
          Date.now() - lastVerifiedAt >= 5 * 60 * 1000
        ) {
          // Defer slightly so GoTrue's internal visibility token refresh finishes first.
          scheduleBackgroundReverify(600);
        }
      };

      document.addEventListener('visibilitychange', handleVisibilityChange);

      return () => {
        mounted = false;
        clearPendingTimer();
        sub.subscription.unsubscribe();
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      };
    }

    return () => {
      mounted = false;
      clearPendingTimer();
    };
  }, [loadStoresForUser]);

  const handleLoginSuccess = async (loggedInUser: UserProfile) => {
    setAuthError(null);
    setCurrentUser(loggedInUser);
    setActiveView(canViewTodayDashboard(loggedInUser) ? 'dashboard' : 'analytics');
    await loadStoresForUser(loggedInUser);

    // If the user has not selected their theme preference yet, gently prompt them
    if (!hasUserSavedThemePreference(loggedInUser.user_id)) {
      setShowThemePrompt(true);
    }
  };

  const handleSignOut = async () => {
    await signOutUser();
    setCurrentUser(null);
    setStores([]);
    setSelectedStoreId('');
  };

  if (initializing) {
    return (
      <div className="login-layout">
        <div className="login-card">
          <div className="spinner" aria-hidden="true" />
          <p className="subtitle mt-sm">Verifying session credentials...</p>
        </div>
      </div>
    );
  }

  if (!currentUser) {
    return (
      <LoginScreen
        initialError={authError}
        onLoginSuccess={(profile) => void handleLoginSuccess(profile)}
      />
    );
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-left-cluster">
          <button
            type="button"
            className="topbar-mobile-menu-btn"
            onClick={() => setIsMobileNavOpen((prev) => !prev)}
            aria-label={isMobileNavOpen ? 'Close navigation drawer' : 'Open navigation drawer'}
            aria-expanded={isMobileNavOpen}
          >
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              {isMobileNavOpen ? (
                <>
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </>
              ) : (
                <>
                  <line x1="3" y1="12" x2="21" y2="12" />
                  <line x1="3" y1="6" x2="21" y2="6" />
                  <line x1="3" y1="18" x2="21" y2="18" />
                </>
              )}
            </svg>
          </button>

          <div className="topbar-brand">
            <span className="badge badge-primary basedash-brand-pill" title="Urban Connect">
              <span className="uc-logo-crest" aria-hidden="true">U</span>
              <span className="uc-logo-text">UC</span>
              <span className="basedash-live-dot" aria-hidden="true" />
            </span>
            <strong className="topbar-editorial-title">Amazon Now - Ops,Planning &amp; Analysis</strong>
          </div>
        </div>

        <div className="topbar-user">
          <button
            type="button"
            className={`btn-theme-toggle btn-theme-bulb ${theme === 'light' ? 'bulb-illuminated' : 'bulb-off'}`}
            onClick={toggleTheme}
            title={
              theme === 'dark'
                ? 'Illuminate Light Theme'
                : 'Turn off light (Midnight Theme)'
            }
            aria-label="Toggle Dark and Light Theme"
            aria-pressed={theme === 'light'}
          >
            <svg
              className="theme-bulb-svg"
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.9"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <g className="bulb-rays">
                <line x1="12" y1="1" x2="12" y2="2.6" />
                <line x1="4.22" y1="4.22" x2="5.35" y2="5.35" />
                <line x1="1" y1="11" x2="2.6" y2="11" />
                <line x1="21.4" y1="11" x2="23" y2="11" />
                <line x1="18.65" y1="5.35" x2="19.78" y2="4.22" />
              </g>
              <path
                className="bulb-glass"
                d="M9 18h6M10 22h4M15.09 14c.18-.98.65-1.74 1.41-2.5A4.65 4.65 0 0 0 18 8 6 6 0 0 0 6 8c0 1 .23 2.23 1.5 3.5A4.61 4.61 0 0 1 8.91 14"
              />
              <path className="bulb-filament" d="M10 14v-2.5a2 2 0 1 1 4 0V14" />
            </svg>
          </button>
        </div>
      </header>

      <div className="app-body-layout">
        {/* Auto-Retractable Side Navigation Rail */}
        <aside
          className={`app-side-panel ${isSidebarPinned ? 'sidebar-pinned' : ''} ${
            isMobileNavOpen ? 'mobile-open' : ''
          }`}
          aria-label="Section & Sub-Section Navigation"
        >
          <div className="side-panel-header">
            <span className="side-panel-heading-text">Navigation</span>
            <button
              type="button"
              className="side-panel-close-mobile-btn"
              onClick={() => setIsMobileNavOpen(false)}
              aria-label="Close navigation drawer"
            >
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
            <button
              type="button"
              className={`side-panel-pin-btn ${isSidebarPinned ? 'active' : ''}`}
              onClick={() => setIsSidebarPinned((v) => !v)}
              title={isSidebarPinned ? 'Unpin sidebar (auto-retract)' : 'Pin sidebar open'}
              aria-label={isSidebarPinned ? 'Unpin sidebar' : 'Pin sidebar'}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <rect x="3" y="3" width="18" height="18" rx="2" />
                <line x1="9" y1="3" x2="9" y2="21" />
              </svg>
            </button>
          </div>

          <div className="side-panel-scroll">
            {/* Admin & SFM Group 0: Main Dashboard */}
            {canViewTodayDashboard(currentUser) && (
              <div className={`side-nav-group ${activeView === 'dashboard' ? 'group-active' : ''}`}>
                <button
                  type="button"
                  className={`side-nav-item ${activeView === 'dashboard' ? 'active' : ''}`}
                  onClick={() => {
                    setActiveView('dashboard');
                    setIsMobileNavOpen(false);
                  }}
                  title={
                    currentUser.role === 'sfm'
                      ? 'Assigned Stores Today Dashboard'
                      : 'All Stores Today Dashboard'
                  }
                >
                  <span className="side-nav-icon" aria-hidden="true">
                    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <rect x="3" y="3" width="7" height="7" rx="1" />
                      <rect x="14" y="3" width="7" height="7" rx="1" />
                      <rect x="14" y="14" width="7" height="7" rx="1" />
                      <rect x="3" y="14" width="7" height="7" rx="1" />
                    </svg>
                  </span>
                  <span className="side-nav-label">Dashboard</span>
                </button>

                <div className="side-subnav-list">
                  <button
                    type="button"
                    className={`side-subnav-item ${activeView === 'dashboard' ? 'active' : ''}`}
                    onClick={() => {
                      setActiveView('dashboard');
                      setIsMobileNavOpen(false);
                    }}
                  >
                    <span className="subnav-dot" />
                    <span className="side-subnav-label">
                      {currentUser.role === 'sfm' ? 'My Stores (Today)' : 'All Stores (Today)'}
                    </span>
                  </button>
                </div>
              </div>
            )}

            {/* Group 1: S2P & OTP */}
            <div className={`side-nav-group ${activeView === 's2p_otp' ? 'group-active' : ''}`}>
              <button
                type="button"
                className={`side-nav-item ${activeView === 's2p_otp' ? 'active' : ''}`}
                onClick={() => {
                  setActiveView('s2p_otp');
                  setIsMobileNavOpen(false);
                }}
                title="S2P, OTP, DPH & DSR Summary"
              >
                <span className="side-nav-icon" aria-hidden="true">
                  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
                  </svg>
                </span>
                <span className="side-nav-label">S2P &amp; OTP</span>
              </button>

              <div className="side-subnav-list">
                <button
                  type="button"
                  className={`side-subnav-item ${activeView === 's2p_otp' ? 'active' : ''}`}
                  onClick={() => {
                    setActiveView('s2p_otp');
                    setIsMobileNavOpen(false);
                  }}
                >
                  <span className="subnav-dot" />
                  <span className="side-subnav-label">Daily S2P, OTP &amp; DPH</span>
                </button>
              </div>
            </div>

            {/* Group 2: Planning */}
            <div className={`side-nav-group ${activeView === 'planning' ? 'group-active' : ''}`}>
              <button
                type="button"
                className={`side-nav-item ${activeView === 'planning' ? 'active' : ''}`}
                onClick={() => {
                  setActiveView('planning');
                  setIsMobileNavOpen(false);
                }}
                title="Planning & Workforce Sizing"
              >
                <span className="side-nav-icon" aria-hidden="true">
                  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
                    <line x1="16" y1="2" x2="16" y2="6" />
                    <line x1="8" y1="2" x2="8" y2="6" />
                    <line x1="3" y1="10" x2="21" y2="10" />
                  </svg>
                </span>
                <span className="side-nav-label">Planning</span>
              </button>

              <div className="side-subnav-list">
                <button
                  type="button"
                  className={`side-subnav-item ${
                    activeView === 'planning' && planningSubView === 'FORWARD_PLAN' ? 'active' : ''
                  }`}
                  onClick={() => {
                    setActiveView('planning');
                    setPlanningSubView('FORWARD_PLAN');
                    setIsMobileNavOpen(false);
                  }}
                >
                  <span className="subnav-dot" />
                  <span className="side-subnav-label">Forward Slot Plan</span>
                </button>
                <button
                  type="button"
                  className={`side-subnav-item ${
                    activeView === 'planning' && planningSubView === 'PLAN_VS_ACTUAL_AUDIT' ? 'active' : ''
                  }`}
                  onClick={() => {
                    setActiveView('planning');
                    setPlanningSubView('PLAN_VS_ACTUAL_AUDIT');
                    setIsMobileNavOpen(false);
                  }}
                >
                  <span className="subnav-dot" />
                  <span className="side-subnav-label">Plan vs Actual Audit</span>
                  <span className="side-subnav-tag">Audit</span>
                </button>
              </div>
            </div>

            {/* Group 3: Rider Analytics */}
            <div className={`side-nav-group ${activeView === 'analytics' ? 'group-active' : ''}`}>
              <button
                type="button"
                className={`side-nav-item ${activeView === 'analytics' ? 'active' : ''}`}
                onClick={() => {
                  setActiveView('analytics');
                  setIsMobileNavOpen(false);
                }}
                title="Rider Analytics & Management"
              >
                <span className="side-nav-icon" aria-hidden="true">
                  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
                    <circle cx="9" cy="7" r="4" />
                    <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
                    <path d="M16 3.13a4 4 0 0 1 0 7.75" />
                  </svg>
                </span>
                <span className="side-nav-label">Rider Analytics</span>
              </button>

              <div className="side-subnav-list">
                <button
                  type="button"
                  className={`side-subnav-item ${
                    activeView === 'analytics' && analyticsSubView === 'performance' ? 'active' : ''
                  }`}
                  onClick={() => {
                    setActiveView('analytics');
                    setAnalyticsSubView('performance');
                    setIsMobileNavOpen(false);
                  }}
                >
                  <span className="subnav-dot" />
                  <span className="side-subnav-label">Rider Performance</span>
                </button>
                <button
                  type="button"
                  className={`side-subnav-item ${
                    activeView === 'analytics' && analyticsSubView === 'management' ? 'active' : ''
                  }`}
                  onClick={() => {
                    setActiveView('analytics');
                    setAnalyticsSubView('management');
                    setIsMobileNavOpen(false);
                  }}
                >
                  <span className="subnav-dot" />
                  <span className="side-subnav-label">Rider Management</span>
                </button>
                <button
                  type="button"
                  className={`side-subnav-item ${
                    activeView === 'analytics' && analyticsSubView === 'new-riders' ? 'active' : ''
                  }`}
                  onClick={() => {
                    setActiveView('analytics');
                    setAnalyticsSubView('new-riders');
                    setIsMobileNavOpen(false);
                  }}
                >
                  <span className="subnav-dot" />
                  <span className="side-subnav-label">New Rider Onboarding</span>
                  <span className="side-subnav-tag">7D</span>
                </button>
              </div>
            </div>

            {/* Group 4: Data Ingestion */}
            <div className={`side-nav-group ${activeView === 'upload' ? 'group-active' : ''}`}>
              <button
                type="button"
                className={`side-nav-item ${activeView === 'upload' ? 'active' : ''}`}
                onClick={() => {
                  setActiveView('upload');
                  setIsMobileNavOpen(false);
                }}
                title="Data Ingestion & Uploads"
              >
                <span className="side-nav-icon" aria-hidden="true">
                  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                    <polyline points="17 8 12 3 7 8" />
                    <line x1="12" y1="3" x2="12" y2="15" />
                  </svg>
                </span>
                <span className="side-nav-label">Data Ingestion</span>
              </button>

              <div className="side-subnav-list">
                <button
                  type="button"
                  className={`side-subnav-item ${
                    activeView === 'upload' && uploadSubView === 'dnr' ? 'active' : ''
                  }`}
                  onClick={() => {
                    setActiveView('upload');
                    setUploadSubView('dnr');
                    setIsMobileNavOpen(false);
                  }}
                >
                  <span className="subnav-dot" />
                  <span className="side-subnav-label">DNR Reports</span>
                </button>
                <button
                  type="button"
                  className={`side-subnav-item ${
                    activeView === 'upload' && uploadSubView === 'snop' ? 'active' : ''
                  }`}
                  onClick={() => {
                    setActiveView('upload');
                    setUploadSubView('snop');
                    setIsMobileNavOpen(false);
                  }}
                >
                  <span className="subnav-dot" />
                  <span className="side-subnav-label">SNOP Forecast</span>
                </button>
              </div>
            </div>
          </div>

          {/* Dedicated Side Panel Footer: User Access, User Info & Sign Out */}
          <div className="side-panel-footer">
            {currentUser.role === 'admin' && (
              <button
                type="button"
                className="side-store-logins-btn"
                onClick={() => {
                  setIsMobileNavOpen(false);
                  setIsStoreLoginsModalOpen(true);
                }}
                title="Manage mobile OTP user access, roles, and store assignments"
                aria-label="Manage Users"
              >
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
                  <circle cx="9" cy="7" r="4" />
                  <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
                  <path d="M16 3.13a4 4 0 0 1 0 7.75" />
                </svg>
                <span className="side-store-logins-text">Manage Users</span>
              </button>
            )}

            <div className="side-user-card" title={`${getUserDisplayIdentity(currentUser)} (${currentUser.email})`}>
              <div className="side-user-avatar" aria-hidden="true">
                {getUserDisplayIdentity(currentUser)
                  .replace(/^\+91\s*/, '')
                  .slice(0, 1)
                  .toUpperCase()}
              </div>
              <div className="side-user-details">
                <span
                  className={`side-user-role-badge ${
                    currentUser.role === 'admin'
                      ? 'role-admin'
                      : currentUser.role === 'sfm'
                        ? 'role-sfm'
                        : 'role-store'
                  }`}
                >
                  {getUserRoleBadgeLabel(currentUser)}
                </span>
                <span className="side-user-email" title={currentUser.email}>
                  {getUserDisplayIdentity(currentUser)}
                </span>
              </div>
            </div>

            <button
              type="button"
              className="side-signout-btn"
              onClick={() => {
                setIsMobileNavOpen(false);
                void handleSignOut();
              }}
              title={`Sign out (${currentUser.email})`}
              aria-label="Sign out"
            >
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                <polyline points="16 17 21 12 16 7" />
                <line x1="21" y1="12" x2="9" y2="12" />
              </svg>
              <span className="side-signout-text">Sign Out</span>
            </button>
          </div>
        </aside>

        {/* Mobile Navigation Drawer Backdrop Overlay */}
        {isMobileNavOpen && (
          <div
            className="mobile-sidebar-backdrop"
            onClick={() => setIsMobileNavOpen(false)}
            aria-hidden="true"
          />
        )}

        <main className="main-container">
          {storesError && (
            <div className="alert alert-error mb-md" role="alert">
              <strong>Store Master Error:</strong> {storesError}
            </div>
          )}

          {activeView === 'dashboard' && canViewTodayDashboard(currentUser) && (
            <AdminDashboardSection
              stores={stores}
              isSfmView={currentUser.role === 'sfm'}
              onOpenStoreS2POtp={(storeId) => {
                setSelectedStoreId(storeId);
                setActiveView('s2p_otp');
              }}
            />
          )}

          {activeView === 's2p_otp' && (
            <S2POtpSection
              stores={stores}
              selectedStoreId={selectedStoreId}
              onSelectStoreId={setSelectedStoreId}
              currentUser={currentUser}
            />
          )}

          {activeView === 'planning' && (
            <PlanningSection
              stores={stores}
              selectedStoreId={selectedStoreId}
              onSelectStoreId={setSelectedStoreId}
              currentUser={currentUser}
              planningMode={planningSubView}
              onChangePlanningMode={setPlanningSubView}
              onNavigateToUploadSnop={() => {
                setActiveView('upload');
                setUploadSubView('snop');
              }}
            />
          )}

          {activeView === 'analytics' && (
            <AnalyticsSection
              stores={stores}
              selectedStoreId={selectedStoreId}
              onSelectStoreId={setSelectedStoreId}
              currentUser={currentUser}
              activeTab={analyticsSubView}
              onChangeTab={setAnalyticsSubView}
            />
          )}

          {activeView === 'upload' && (
            <UploadWorkspace
              stores={stores}
              selectedStoreId={selectedStoreId}
              onSelectStoreId={setSelectedStoreId}
              currentUser={currentUser}
              uploadType={uploadSubView}
              onChangeUploadType={setUploadSubView}
              onNavigateToPlanning={() => {
                setActiveView('planning');
                setPlanningSubView('FORWARD_PLAN');
              }}
            />
          )}

          {/* Admin User Access Management Modal */}
          {currentUser.role === 'admin' && (
            <StoreLoginsModal
              stores={stores}
              currentUserId={currentUser.user_id}
              isOpen={isStoreLoginsModalOpen}
              onClose={() => setIsStoreLoginsModalOpen(false)}
            />
          )}

          {/* Gentle Theme Preference Setup Prompt for First-Time Users */}
          {showThemePrompt && (
            <ThemePreferenceModal
              currentTheme={theme}
              onSelectTheme={(t) => {
                setTheme(t);
                document.documentElement.setAttribute('data-theme', t);
              }}
              onConfirm={(t) => {
                setTheme(t);
                document.documentElement.setAttribute('data-theme', t);
                saveThemePreference(t, currentUser?.user_id);
                setShowThemePrompt(false);
              }}
              onDismiss={() => {
                // Keep current selection / midnight and save so user is not re-prompted
                saveThemePreference(theme, currentUser?.user_id);
                setShowThemePrompt(false);
              }}
            />
          )}
        </main>
      </div>
    </div>
  );
};

export default App;
